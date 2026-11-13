"""Regression coverage for historical limits and stale catalog associations."""
import asyncio
from datetime import UTC, datetime, timedelta

import pytest

from app.api.cep import _load_and_materialize
from app.models.cep_variable_tag_dependency import CepVariableTagDependency
from app.models.pi_tag import PiTag
from app.models.postgres import PiSample
from app.schemas.cep_analysis import CepAnalysisRequest
from app.schemas.historical_reload import HistoricalReloadRequest
from app.schemas.pi_tag import PiTagUpdate
from app.services.cep_analysis_service import CepAnalysisService
from app.services.cep_limit_history import needs_limit_seed
from app.services.historical_reload_service import HistoricalReloadService
from app.services.pi_tag_service import PiTagService
from app.services.timescale_cep_provider import TimescaleCepProvider
from app.workers import backfill_worker as bw, ingestion_worker as iw
from tests.pi_fakes import FakePiDataProvider, make_value
from tests.test_cep_api import _setup_db


@pytest.mark.parametrize('worker', ['backfill', 'ingestion'])
def test_fixed_limits_before_window_are_persisted_and_used_by_cep(db_session, worker):
    _, _, _, tags, cv = _setup_db(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(minutes=1)
    provider = FakePiDataProvider()
    for tag, value in zip(tags[1:], [10, 20]):
        assert needs_limit_seed(db_session, tag)  # explicit CEP FK, PRIMARY tag
        provider._recorded[tag.pi_web_id] = [
            make_value('2025-12-01T00:00:00Z', value),
            make_value('2026-01-02T00:00:00Z', 999),  # future must not leak
        ]
        if worker == 'backfill':
            points, _ = asyncio.run(bw._fetch_recorded_direct(
                provider, tag.pi_web_id, start, end, max_count=100, include_seed=True,
            ))
        else:
            points = asyncio.run(iw._fetch_complete_interval(
                provider, tag.pi_web_id, start, end, max_count=100,
                stats=iw.FetchStats(), page_budget=10, include_seed=True,
            ))
        assert len(points) == 1
        assert points[0].timestamp < start
        iw._persist_points(db_session, tag.id, points, 'RECORDED')
    for index, value in enumerate([9, 10, 15, 20, 21]):
        db_session.add(PiSample(tag_id=tags[0].id, ts=start + timedelta(seconds=index),
                               value_type='double', value_double=value,
                               source_mode='RECORDED', good=True))
    db_session.commit()
    materialized = _load_and_materialize(db_session, CepAnalysisRequest(start_time=start, end_time=end))
    local = TimescaleCepProvider(db_session, materialized.unique_tags)
    service = CepAnalysisService(local)

    async def calculate():
        web_ids, diagnostics = await service._resolve_web_ids(materialized.unique_tags)
        data, errors = await service._fetch_recorded_for_analysis(
            web_ids, start, end, limit_tag_ids={tags[1].id, tags[2].id},
        )
        assert diagnostics == errors == []
        return service._calculate_variable_compliance(cv, data, {}, start_time=start)

    result, _, points = asyncio.run(calculate())
    assert result.conformity_pct == 60
    assert result.evaluated_points == 5
    assert result.conformant == 3
    assert result.non_conformant == 2
    assert result.lower_seed_found and result.upper_seed_found
    assert [(p.lower_effective, p.upper_effective) for p in points] == [(10, 20)] * 5


def test_current_limit_names_override_stale_dependencies_and_ids(db_session):
    _, _, _, tags, cv = _setup_db(db_session)
    reading, old_lower, upper = tags
    current = PiTag(equipment_id=reading.equipment_id, section_id=reading.section_id,
                    variable_type_id=reading.variable_type_id, pi_server=reading.pi_server,
                    pi_tag_name='CURRENT.LOW', display_name='Current lower', active=True)
    db_session.add(current)
    db_session.flush()
    reading.lower_limit_tag = ' CURRENT.LOW '
    reading.lower_limit_tag_id = old_lower.id
    db_session.add(CepVariableTagDependency(variable_id=cv.id, dependency_type='LOWER_LIMIT',
        tag_id=old_lower.id, source_reference=old_lower.pi_tag_name, status='RESOLVED'))
    db_session.commit()
    materialized = _load_and_materialize(db_session, CepAnalysisRequest(
        start_time=datetime(2026, 1, 1, tzinfo=UTC), end_time=datetime(2026, 1, 2, tzinfo=UTC)))
    assert materialized.variables[0].lower_limit_tag_id == current.id
    assert old_lower.id not in {tag.id for tag in materialized.unique_tags}
    assert needs_limit_seed(db_session, current)


def test_reload_pv_includes_limits_named_without_ids(db_session):
    _, _, _, tags, _ = _setup_db(db_session)
    tags[0].lower_limit_tag = f' {tags[1].pi_tag_name} '
    tags[0].upper_limit_tag = tags[2].pi_tag_name
    db_session.commit()
    jobs = HistoricalReloadService(db_session).create(HistoricalReloadRequest(
        tag_id=tags[0].id, start_time=datetime(2026, 1, 1, tzinfo=UTC),
        end_time=datetime(2026, 1, 2, tzinfo=UTC)))
    assert {job.tag_id for job in jobs} == {tag.id for tag in tags}


def test_unresolved_new_limit_does_not_keep_old_id(db_session):
    _, _, _, tags, _ = _setup_db(db_session)
    tags[0].lower_limit_tag = tags[1].pi_tag_name
    tags[0].lower_limit_tag_id = tags[1].id
    db_session.commit()
    result = PiTagService(db_session).update(tags[0].id, PiTagUpdate(lower_limit_tag='NEW.UNRESOLVED'))
    assert result.lower_limit_tag_id is None


def test_boundary_keeps_latest_bad_limit_and_never_uses_future_value():
    from app.services.cep_limit_history import retain_boundary_seed
    start = datetime(2026, 1, 1, tzinfo=UTC)
    points = [
        make_value('2025-12-01T00:00:00Z', 10),
        make_value('2025-12-31T23:59:00Z', -999),
        make_value('2026-01-02T00:00:00Z', 20),
    ]
    kept = retain_boundary_seed(points, start, start + timedelta(hours=1))
    assert [point.value for point in kept] == [-999]
