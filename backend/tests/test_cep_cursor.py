import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from app.models.pi_tag import PiTag, PiTagDataType
from app.models.postgres import PiSample
from app.models.variable_type import VariableType
from app.schemas.cep_analysis import CepAnalysisRequest, CepAnalysisResult, CepAnalysisSummary, CepAnalysisMetadata, CepVariableSeries, CepVariableSeriesPoint
from app.services.cep_cursor_service import cursor_um_state
from app.services.cep_plot_service import CepPlotCache
from tests.test_cep_api import _setup_db, _make_client

START = datetime(2026, 11, 1, tzinfo=UTC)


def _configure_um(db):
    eq, section, _, _, variable = _setup_db(db)
    kind = VariableType(code='UM', name='Unidade Material', active=True)
    db.add(kind)
    db.flush()
    tag = PiTag(equipment_id=eq.id, section_id=section.id, variable_type_id=kind.id,
        pi_server='PI', pi_tag_name='UM.SAMPLE', display_name='UM', data_type=PiTagDataType.NON_NUMERIC, active=True)
    db.add(tag)
    db.flush()
    section.um_tag_id = tag.id
    for seconds, value, good in [(-60, '000123', True), (10, 'bad', False), (20, '000456', True), (30, 'future', True)]:
        db.add(PiSample(tag_id=tag.id, ts=START + timedelta(seconds=seconds), source_mode='RECORDED',
            value_type='string', value_text=value, good=good, questionable=False, substituted=False))
    db.commit()
    return variable


def test_um_uses_latest_state_without_future_values_or_skipping_bad_events(db_session):
    variable = _configure_um(db_session)
    assert cursor_um_state(db_session, variable.id, START)['um'] == '000123'
    invalid = cursor_um_state(db_session, variable.id, START + timedelta(seconds=15))
    assert invalid['um'] is None and invalid['um_status'] == 'invalid'
    assert cursor_um_state(db_session, variable.id, START + timedelta(seconds=25))['um'] == '000456'
    assert cursor_um_state(db_session, variable.id, START - timedelta(seconds=61))['um_status'] == 'no_history'


def test_cursor_looks_up_original_events_omitted_from_plot():
    series = CepVariableSeries(variable_id=1, variable_name='PV', analysis_tag='PV', points=[
        CepVariableSeriesPoint(timestamp=START + timedelta(seconds=index), value=10, lower_limit=5, upper_limit=15)
        for index in range(12000)])
    cache = CepPlotCache()
    plot = cache.build(series, START, START + timedelta(seconds=12000), 200)
    point = series.points[6001]
    assert point not in plot.points
    assert cache.nearest(series, point.timestamp) is point
    assert cache.nearest(series, point.timestamp + timedelta(milliseconds=100)) is point
    assert cache.nearest(series.model_copy(update={'points': []}), START) is None


def test_cursor_api_returns_simultaneous_value_limits_and_material_unit(db_session, fake_provider):
    variable = _configure_um(db_session)
    client, store = _make_client(db_session, fake_provider)
    qid = str(uuid4())
    request = CepAnalysisRequest(start_time=START, end_time=START + timedelta(minutes=1))
    result = CepAnalysisResult(query_id=qid, query_status='completed', variables=[], metadata=CepAnalysisMetadata(),
        summary=CepAnalysisSummary(analysis_status='completed', total_variables=1, period_start=request.start_time, period_end=request.end_time))
    series = CepVariableSeries(variable_id=variable.id, variable_name='PV', analysis_tag='PV', points=[
        CepVariableSeriesPoint(timestamp=START + timedelta(seconds=second), value=value, lower_limit=5, upper_limit=15)
        for second, value in [(0, 10), (10, None), (20, 12)]])
    asyncio.run(store.register(qid, request))
    asyncio.run(store.set_result(qid, result, 'completed', {variable.id: series}))
    path = f'/api/cep/analyze/{qid}/variables/{variable.id}/cursor'
    response = client.get(path, params={'timestamp': (START + timedelta(seconds=21)).isoformat()})
    assert response.status_code == 200
    data = response.json()
    assert data['value'] == 12 and data['lower_limit'] == 5 and data['upper_limit'] == 15
    assert data['um'] == '000456'
    assert datetime.fromisoformat(data['timestamp']) == START + timedelta(seconds=20)
    invalid = client.get(path, params={'timestamp': (START + timedelta(seconds=11)).isoformat()}).json()
    assert invalid['value'] is None and invalid['um'] is None and invalid['um_status'] == 'invalid'
    assert client.get(path, params={'timestamp': START.replace(tzinfo=None).isoformat()}).status_code == 422
    assert client.get(path, params={'timestamp': request.end_time.isoformat()}).status_code == 400
    assert client.get(path.replace(f'/variables/{variable.id}/', '/variables/999/'), params={'timestamp': START.isoformat()}).status_code == 404


def test_unconfigured_um_does_not_block_cursor(db_session):
    *_, variable = _setup_db(db_session)
    result = cursor_um_state(db_session, variable.id, START)
    assert result['um_status'] == 'not_configured'
