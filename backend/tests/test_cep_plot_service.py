from datetime import UTC, datetime, timedelta

from app.schemas.cep_analysis import CepVariableSeries, CepVariableSeriesPoint
from app.services.cep_plot_service import build_cep_plot

START = datetime(2026, 11, 1, tzinfo=UTC)


def _series(count=12000):
    return CepVariableSeries(variable_id=1, variable_name="Zona", analysis_tag="PV", points=[
        CepVariableSeriesPoint(timestamp=START + timedelta(seconds=index), value=10, lower_limit=5, upper_limit=15)
        for index in range(count)
    ])


def test_plot_preserves_extrema_gaps_and_original_timestamps_without_mutating_analysis():
    series = _series()
    series.points[421].value = 100
    series.points[422].value = -20
    series.points[2000].value = None
    series.points[3000].lower_limit = -999
    series.points[4000].upper_limit = None
    series.points[5500].upper_limit = 200
    plot = build_cep_plot(series, START, START + timedelta(seconds=12000), 200)
    assert plot.aggregated
    assert plot.source_point_count == 12000
    assert plot.source_evaluated_point_count == 11997
    assert len(plot.points) < 250
    timestamps = {point.timestamp for point in plot.points}
    for index in (0, 11999, 421, 422, 1999, 2000, 2001, 2999, 3000, 3001, 3999, 4000, 4001, 5500):
        assert series.points[index].timestamp in timestamps
    assert len(series.points) == 12000
    assert series.source_point_count is None
    assert plot.points == sorted(plot.points, key=lambda point: point.timestamp)


def test_zoom_returns_full_raw_detail_in_requested_window():
    series = _series()
    plot = build_cep_plot(series, START + timedelta(seconds=100), START + timedelta(seconds=200), 100)
    assert not plot.aggregated
    assert plot.points == series.points[100:200]
    assert plot.source_point_count == plot.source_evaluated_point_count == 100


def test_empty_zoom_and_invalid_limits_remain_unevaluated():
    series = _series(3)
    series.points[0].value = -999
    series.points[1].lower_limit = 20
    series.points[2].upper_limit = None
    plot = build_cep_plot(series, START, START + timedelta(seconds=3), 100)
    assert plot.source_evaluated_point_count == 0
    assert [p.value for p in plot.points] == [-999, 10, 10]
    empty = build_cep_plot(series, START + timedelta(seconds=10), START + timedelta(seconds=20), 100)
    assert empty.points == []
    assert empty.source_point_count == 0


def test_plot_api_validates_zoom_and_preserves_unabridged_endpoint(db_session, fake_provider):
    import asyncio
    from uuid import uuid4
    from app.schemas.cep_analysis import CepAnalysisRequest, CepAnalysisResult, CepAnalysisMetadata, CepAnalysisSummary
    from tests.test_cep_api import _make_client, _setup_db

    _setup_db(db_session)
    client, store = _make_client(db_session, fake_provider)
    query_id = str(uuid4())
    end = START + timedelta(seconds=12000)
    request = CepAnalysisRequest(start_time=START, end_time=end)
    asyncio.run(store.register(query_id, request))
    result = CepAnalysisResult(query_id=query_id, query_status="completed", variables=[],
        summary=CepAnalysisSummary(analysis_status="completed", total_variables=1, period_start=START, period_end=end),
        metadata=CepAnalysisMetadata())
    asyncio.run(store.set_result(query_id, result, "completed", {1: _series()}))
    path = f"/api/cep/analyze/{query_id}/variables/1/series"
    plot = client.get(path, params={"target_points": 200})
    assert plot.status_code == 200
    assert plot.json()["source_point_count"] == 12000
    assert len(plot.json()["points"]) < 201
    raw = client.get(path)
    assert len(raw.json()["points"]) == 12000
    params = {"target_points": 200, "start_time": (START + timedelta(seconds=100)).isoformat(), "end_time": (START + timedelta(seconds=200)).isoformat()}
    zoom = client.get(path, params=params)
    assert zoom.status_code == 200
    assert len(zoom.json()["points"]) == 100
    assert not zoom.json()["aggregated"]
    params["start_time"] = (START - timedelta(seconds=1)).isoformat()
    assert client.get(path, params=params).status_code == 400
    params["start_time"] = "2026-11-01T00:00:00"
    assert client.get(path, params=params).status_code == 422
    assert client.get(path, params={"target_points": 10001}).status_code == 422
    assert client.get(path.replace('/1/series', '/999/series'), params={"target_points": 200}).status_code == 404


def test_index_reuses_windows_and_zoom_preserves_counts_and_gap_edges():
    from app.services.cep_plot_service import CepPlotCache
    series = _series()
    series.points[150].value = None
    cache = CepPlotCache()
    full = cache.build(series, START, START + timedelta(seconds=12000), 200)
    assert cache.build(series, START, START + timedelta(seconds=12000), 200) is full
    start, end = START + timedelta(seconds=100), START + timedelta(seconds=200)
    zoom = cache.build(series, start, end, 200)
    assert zoom.points == series.points[100:200]
    assert zoom.source_evaluated_point_count == 99
    assert cache.build(series, start, end, 200) is zoom


def test_persisted_series_loads_only_requested_variable_and_checks_expiry(db_session):
    import asyncio
    from uuid import uuid4
    from app.models.cep_query_operation import CepQueryOperation
    from app.schemas.cep_analysis import CepAnalysisRequest, CepAnalysisResult, CepAnalysisMetadata, CepAnalysisSummary
    from app.services.cep_query_store import CepQueryStore
    from tests.conftest import TestingSessionLocal

    async def run():
        query_id = str(uuid4())
        writer = CepQueryStore(TestingSessionLocal)
        request = CepAnalysisRequest(start_time=START, end_time=START + timedelta(days=15))
        await writer.register(query_id, request)
        result = CepAnalysisResult(query_id=query_id, query_status="completed", variables=[],
            summary=CepAnalysisSummary(analysis_status="completed", total_variables=1, period_start=request.start_time, period_end=request.end_time),
            metadata=CepAnalysisMetadata())
        await writer.set_result(query_id, result, "completed", {1: _series(20)})
        # An unrelated variable must never be loaded or validated on the graph path.
        row = db_session.get(CepQueryOperation, query_id)
        row.variable_series_payload = {**row.variable_series_payload, "999": {"invalid": "unrelated variable"}}
        db_session.commit()
        reader = CepQueryStore(TestingSessionLocal)
        loaded = await reader.get_variable_series(query_id, 1)
        assert loaded is not None
        assert loaded[0] == request
        assert len(loaded[1].points) == 20
        assert (await reader.get_variable_series(query_id, 1))[1] is loaded[1]
        assert await reader.get_variable_series(query_id, 2) is None
        row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db_session.commit()
        assert await reader.get_variable_series(query_id, 1) is None
        db_session.delete(row)
        db_session.commit()
        assert await reader.get_variable_series(query_id, 1) is None
    asyncio.run(run())


def test_zoom_between_events_preserves_plot_context_without_counting_it():
    series = _series(2)
    start = START + timedelta(milliseconds=250)
    end = START + timedelta(milliseconds=750)
    plot = build_cep_plot(series, start, end, 100)
    assert (plot.period_start, plot.period_end) == (start, end)
    assert plot.points == []
    assert plot.source_point_count == plot.source_evaluated_point_count == 0
    assert plot.plot_context_points == series.points


def test_cursor_keeps_zero_until_next_recorded_event():
    from app.services.cep_plot_service import CepPlotCache

    series = _series(2)
    series.points[0].value = 0
    cache = CepPlotCache()
    assert cache.at_or_before(series, START + timedelta(milliseconds=900)).value == 0
    assert cache.at_or_before(series, START + timedelta(seconds=1)).value == 10
    assert cache.at_or_before(series, START - timedelta(seconds=1)) is None
