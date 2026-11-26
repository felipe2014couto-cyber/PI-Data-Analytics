import base64
import binascii
import zlib
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from app.models.cep_query_operation import CepQueryOperation
from app.schemas.cep_analysis import CepVariableSeries, CepVariableSeriesPoint, CepNonConformingPoint
from app.services.cep_series_codec import encode_series, decode_series
from app.services.cep_query_store import CepQueryStore, CepPersistenceError
from tests.conftest import TestingSessionLocal
from tests.test_cep_query_store import _make_request, _make_result


def _series():
    start = datetime(2026, 11, 1, tzinfo=UTC)
    points = [CepVariableSeriesPoint(timestamp=start + timedelta(seconds=index),
        value=None if index % 7 == 0 else -999 if index % 11 == 0 else index / 3,
        lower_limit=None if index % 13 == 0 else 5, upper_limit=20)
        for index in range(2000)]
    return CepVariableSeries(variable_id=1, variable_name="Zona ação", analysis_tag="PV",
        points=points, non_conforming_points=[CepNonConformingPoint(
            timestamp=start + timedelta(seconds=2), value=25, lower_limit=5, upper_limit=20)])


def test_series_compression_is_lossless_including_gaps_sentinels_and_occurrences():
    series = _series()
    encoded = encode_series(series)
    assert encoded['format'] == 'cep-series-zlib-v1'
    assert len(encoded['data']) < len(series.model_dump_json()) / 3
    assert decode_series(encoded) == series
    assert decode_series(series.model_dump(mode='json')) == series  # legacy records


@pytest.mark.parametrize('payload', [
    {'format': 'unknown', 'data': ''},
    {'format': 'cep-series-zlib-v1', 'data': 'invalid!!!'},
    {'format': 'cep-series-zlib-v1', 'data': base64.b64encode(b'not zlib').decode()},
])
def test_invalid_compressed_series_fails_explicitly(payload):
    with pytest.raises((ValueError, binascii.Error, zlib.error)):
        decode_series(payload)


@pytest.mark.asyncio
async def test_compressed_series_survives_restart_and_independent_variable_lookup(db_session):
    query_id = str(uuid4())
    series = _series()
    writer = CepQueryStore(TestingSessionLocal)
    await writer.register(query_id, _make_request(), total_variables=1)
    assert await writer.set_result(query_id, _make_result(query_id), 'completed', {1: series})
    row = db_session.get(CepQueryOperation, query_id)
    assert row.variable_series_payload['1']['format'] == 'cep-series-zlib-v1'
    # The writer reuses the calculation's objects instead of decoding everything again.
    assert (await writer.get_variable_series(query_id, 1))[1] is series
    assert (await CepQueryStore(TestingSessionLocal).get_variable_series(query_id, 1))[1] == series
    assert (await CepQueryStore(TestingSessionLocal).get(query_id)).variable_series[1] == series
    row.variable_series_payload = {'1': {'format': 'cep-series-zlib-v1', 'data': 'broken'}}
    db_session.commit()
    with pytest.raises(CepPersistenceError):
        await CepQueryStore(TestingSessionLocal).get_variable_series(query_id, 1)


def test_failure_diagnostic_hides_sql_and_preserves_requested_period():
    from app.services.cep_analysis_service import CepAnalysisService
    request = _make_request()
    service = CepAnalysisService(None)
    result = service._build_error_result('query', RuntimeError('SQL UPDATE secrets VALUES private-data'),
        96, 24, 24, request)
    assert result.summary.period_start == request.start_time
    assert result.summary.period_end == request.end_time
    assert result.summary.total_variables == result.summary.failed_variables == 24
    assert 'SQL' not in result.diagnostics[0].message
    assert 'private-data' not in result.model_dump_json()
