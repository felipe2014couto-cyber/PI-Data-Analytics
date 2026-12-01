from datetime import UTC, datetime, timedelta

import pytest

from app.core.exceptions import ConflictError, ValidationError
from app.models.equipment import Equipment
from app.models.section import Section
from app.models.variable_type import VariableType
from app.models.pi_tag import PiTag, PiTagDataType
from app.models.postgres import PiBackfillJob, PiIngestionCoverage, PiSample
from app.services.historical_reload_service import HistoricalReloadService
from app.schemas.historical_reload import HistoricalReloadRequest


def _tag(db_session) -> PiTag:
    equipment = Equipment(code="RELOAD-EQ", name="Reload")
    variable_type = VariableType(code="RELOAD-VT", name="Numeric")
    db_session.add_all([equipment, variable_type]); db_session.flush()
    section = Section(equipment_id=equipment.id, code="RELOAD-S", name="Reload")
    db_session.add(section); db_session.flush()
    tag = PiTag(
        equipment_id=equipment.id, section_id=section.id, variable_type_id=variable_type.id,
        pi_server="PI", pi_tag_name="RELOAD.TAG", display_name="Reload",
        data_type=PiTagDataType.NUMERIC, active=True,
    )
    db_session.add(tag); db_session.commit(); db_session.refresh(tag)
    return tag


def test_reload_creates_idempotent_missing_job_and_cancel(db_session):
    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(hours=1)
    payload = HistoricalReloadRequest(start_time=start, end_time=end, tag_id=tag.id)
    service = HistoricalReloadService(db_session)
    first = service.create(payload)
    second = service.create(payload)
    assert len(first) == len(second) == 1
    assert len(db_session.query(PiBackfillJob).all()) == 1
    cancelled = service.cancel(first[0].id)
    assert cancelled.status == "CANCELLED"


def test_reload_rejects_more_than_one_calendar_year(db_session):
    tag = _tag(db_session)
    start = datetime(2024, 1, 1, tzinfo=UTC)
    with pytest.raises(ValidationError):
        HistoricalReloadService(db_session).create(HistoricalReloadRequest(
            start_time=start, end_time=start + timedelta(days=367), tag_id=tag.id,
        ))


def test_reload_rejects_future_dates(db_session):
    tag = _tag(db_session)
    now = datetime.now(UTC)
    with pytest.raises(ValueError, match="no futuro"):
        HistoricalReloadRequest(
            start_time=now + timedelta(days=1),
            end_time=now + timedelta(days=2),
            tag_id=tag.id,
        )
    with pytest.raises(ValueError, match="no futuro"):
        HistoricalReloadRequest(
            start_time=now - timedelta(days=1),
            end_time=now + timedelta(days=1),
            tag_id=tag.id,
        )


def test_reload_requires_explicit_timezone():
    with pytest.raises(ValueError):
        HistoricalReloadRequest(
            start_time=datetime(2026, 1, 1),
            end_time=datetime(2026, 1, 2),
            tag_id=1,
        )


def test_reload_unifies_fragmented_coverage_gaps(db_session):
    tag = _tag(db_session)
    from app.models.postgres import PiIngestionCoverage
    t0 = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    # Minute 1 covered, minute 3 covered -> multiple gaps between 10:00 and 10:05
    c1 = PiIngestionCoverage(tag_id=tag.id, range_start=t0, range_end=t0 + timedelta(minutes=1), mode="RECORDED", status="COMPLETE")
    c2 = PiIngestionCoverage(tag_id=tag.id, range_start=t0 + timedelta(minutes=2), range_end=t0 + timedelta(minutes=3), mode="RECORDED", status="COMPLETE")
    db_session.add_all([c1, c2])
    db_session.commit()

    service = HistoricalReloadService(db_session)
    jobs = service.create(HistoricalReloadRequest(
        start_time=t0,
        end_time=t0 + timedelta(minutes=5),
        tag_id=tag.id,
    ))
    # Must produce exactly 1 continuous job per tag, not fragmented micro-jobs
    assert len(jobs) == 1
    job_start = jobs[0].target_start if jobs[0].target_start.tzinfo is not None else jobs[0].target_start.replace(tzinfo=UTC)
    job_end = jobs[0].target_end if jobs[0].target_end.tzinfo is not None else jobs[0].target_end.replace(tzinfo=UTC)
    assert job_start <= t0 + timedelta(minutes=1)
    assert job_end >= t0 + timedelta(minutes=5)


def test_reload_by_equipment_and_section(db_session):
    tag = _tag(db_session)
    t0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
    service = HistoricalReloadService(db_session)

    # Reload by Equipment
    eq_jobs = service.create(HistoricalReloadRequest(
        start_time=t0,
        end_time=t0 + timedelta(hours=2),
        equipment_id=tag.equipment_id,
    ))
    assert len(eq_jobs) == 1
    assert eq_jobs[0].tag_id == tag.id

    # Reload by Section / Zona
    sec_jobs = service.create(HistoricalReloadRequest(
        start_time=t0 + timedelta(hours=3),
        end_time=t0 + timedelta(hours=5),
        section_id=tag.section_id,
    ))
    assert len(sec_jobs) == 1
    assert sec_jobs[0].tag_id == tag.id


def test_delete_one_failed_reload_preserves_samples_and_coverage(client, db_session):
    tag = _tag(db_session)
    start = datetime(2026, 9, 1, tzinfo=UTC)
    end = start + timedelta(days=1)
    job = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start, target_end=end,
        status="FAILED", stage="FAILED", error_message="Tag sem pi_web_id.",
    )
    db_session.add_all([
        job,
        PiSample(
            tag_id=tag.id, ts=start, source_mode="RECORDED", value_type="double",
            value_double=1.25, good=True,
        ),
        PiIngestionCoverage(
            tag_id=tag.id, range_start=start, range_end=end, mode="RECORDED",
            status="PARTIAL",
        ),
    ])
    db_session.commit()
    job_id = job.id

    response = client.delete(f"/api/admin/historical-reloads/{job_id}")

    assert response.status_code == 204, response.text
    assert db_session.query(PiBackfillJob).filter_by(id=job_id).count() == 0
    assert db_session.query(PiSample).filter_by(tag_id=tag.id).count() == 1
    assert db_session.query(PiIngestionCoverage).filter_by(tag_id=tag.id).count() == 1


def test_delete_active_reload_is_rejected(client, db_session):
    tag = _tag(db_session)
    start = datetime(2026, 9, 1, tzinfo=UTC)
    job = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start,
        target_end=start + timedelta(days=1), status="RUNNING", stage="FETCHING",
    )
    db_session.add(job)
    db_session.commit()

    response = client.delete(f"/api/admin/historical-reloads/{job.id}")

    assert response.status_code == 409
    assert db_session.get(PiBackfillJob, job.id) is not None


def test_reload_controls_preserve_checkpoint(db_session):
    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    service = HistoricalReloadService(db_session)
    job = service.create(HistoricalReloadRequest(start_time=start, end_time=start + timedelta(hours=2), tag_id=tag.id))[0]
    job.status = "RUNNING"
    job.lease_owner = "worker"
    job.checkpoint_start = start + timedelta(hours=1)
    db_session.commit()
    checkpoint = job.checkpoint_start
    assert service.control([job.id], "pause")[0].status == "PAUSED"
    assert job.lease_owner is None
    assert service.control([job.id], "resume")[0].status == "PENDING"
    assert service.control([job.id], "prioritize")[0].stage == "PRIORITY"
    assert job.checkpoint_start == checkpoint

    assert service.control([job.id], "pause")[0].status == "PAUSED"
    immediate = service.control([job.id], "run-now")[0]
    assert (immediate.status, immediate.stage, immediate.checkpoint_start) == ("PENDING", "RUN_NOW", checkpoint)


def test_worker_reloads_covered_period(db_session, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    from app.workers import backfill_worker
    from tests.conftest import TestingSessionLocal

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(hours=4)
    service = HistoricalReloadService(db_session)
    request = HistoricalReloadRequest(start_time=start, end_time=end, tag_id=tag.id)
    job_id = service.create(request)[0].id
    for offset in (0, 2):
        left = start + timedelta(hours=offset)
        db_session.add(PiIngestionCoverage(
            tag_id=tag.id, range_start=left, range_end=left + timedelta(hours=1),
            mode="RECORDED", status="COMPLETE",
        ))
    db_session.commit()
    fetch = AsyncMock(return_value=True)
    monkeypatch.setattr(backfill_worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(backfill_worker, "backfill_tag_interval", fetch)

    async def run():
        await backfill_worker._resume_job_by_id(job_id, asyncio.Semaphore(1))

    asyncio.run(run())
    assert fetch.await_args.args[:3] == (tag.id, start, end)
    db_session.expire_all()
    assert backfill_worker._job_cursor(db_session.get(PiBackfillJob, job_id)) == start


def test_reconciliation_deletes_only_missing_recorded_events_in_window(db_session):
    from app.workers.backfill_worker import _delete_missing_samples

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    middle = start + timedelta(minutes=1)
    end = start + timedelta(minutes=2)
    db_session.add_all([
        PiSample(tag_id=tag.id, ts=ts, source_mode=mode, value_type="double", value_double=1)
        for ts, mode in ((start, "RECORDED"), (middle, "RECORDED"), (end, "RECORDED"), (middle, "INTERPOLATED"))
    ])
    db_session.flush()
    _delete_missing_samples(db_session, tag.id, start, end, [start])
    remaining = {(row.ts.replace(tzinfo=UTC), row.source_mode) for row in db_session.query(PiSample).all()}
    assert remaining == {(start, "RECORDED"), (end, "RECORDED"), (middle, "INTERPOLATED")}
    _delete_missing_samples(db_session, tag.id, start, end, [])
    assert db_session.query(PiSample).count() == 2


def test_admin_finishes_each_job_and_refills_free_slot(db_session, monkeypatch):
    import asyncio

    from app.workers import backfill_worker as worker
    from tests.conftest import TestingSessionLocal

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    jobs = [
        PiBackfillJob(tag_id=tag.id, mode="RECORDED", status="PENDING", stage="PENDING",
                      target_start=start + timedelta(hours=i), target_end=start + timedelta(hours=i + 1))
        for i in range(3)
    ]
    db_session.add_all(jobs)
    db_session.commit()
    first, second, third = [job.id for job in jobs]
    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(worker.settings, "backfill_admin_concurrency", 2)
    monkeypatch.setattr(worker.settings, "pi_query_concurrency", 2)

    async def run():
        third_started = asyncio.Event()
        completed = []
        second_windows = 0

        async def process(job_id, semaphore, *, explicit=False):
            nonlocal second_windows
            if job_id == second:
                second_windows += 1
                if second_windows == 1:
                    return True
            if job_id == first:
                await third_started.wait()
            if job_id == third:
                assert completed == [second]
                third_started.set()
            with TestingSessionLocal.begin() as db:
                db.get(PiBackfillJob, job_id).status = "COMPLETED"
            completed.append(job_id)
            return True

        monkeypatch.setattr(worker, "_resume_job_by_id", process)
        assert await asyncio.wait_for(worker._run_admin_jobs(), timeout=5)
        assert completed == [second, third, first]
        assert second_windows == 2

    asyncio.run(run())


def test_retry_failed_reload_preserves_checkpoint_and_clears_failure(client, db_session):
    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    checkpoint = start + timedelta(hours=1)
    job = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start, target_end=start + timedelta(hours=2),
        next_start=checkpoint, checkpoint_start=checkpoint, status="FAILED", stage="FAILED",
        error_message="Falha no PI", consecutive_failures=2,
    )
    db_session.add(job)
    db_session.commit()
    response = client.post("/api/admin/historical-reloads/control/retry", json={"job_ids": [job.id]})
    assert response.status_code == 200, response.text
    result = response.json()[0]
    assert result["id"] == job.id and result["status"] == "PENDING"
    assert result["error_message"] is None and result["progress_percent"] == 50
    db_session.expire_all()
    assert job.checkpoint_start.replace(tzinfo=UTC) == checkpoint
    assert job.consecutive_failures == 0


def test_backfill_window_grows_only_after_sustained_sparse_reads(monkeypatch):
    from app.workers import backfill_worker as worker

    monkeypatch.setattr(worker, "_recorded_window_hints", {})
    worker._learn_recorded_window(1, timedelta(minutes=90), 5400, 10000)
    dense_window, _ = worker._recorded_window_hints[1]
    for _ in range(2):
        worker._learn_recorded_window(1, dense_window, 0, 10000)
        assert worker._recorded_window_hints[1][0] == dense_window
    worker._learn_recorded_window(1, dense_window, 0, 10000)
    assert worker._recorded_window_hints[1][0] == dense_window * 1.25


@pytest.mark.asyncio
async def test_ingestion_restart_queues_only_missing_history(db_session, monkeypatch):
    import asyncio

    from app.models.postgres import PiIngestionState
    from app.services.coverage_service import CoverageService
    from app.workers import ingestion_worker

    tag = _tag(db_session)
    tag_id = tag.id
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    start = now - timedelta(hours=1)
    recent_start = now - timedelta(minutes=3)
    covered_until = start + timedelta(minutes=10)
    db_session.add(PiIngestionState(tag_id=tag_id, source_mode="RECORDED", watermark_ts=start))
    CoverageService.record_coverage(db_session, tag_id, start, covered_until, "RECORDED", None, status="COMPLETE")
    db_session.commit()

    monkeypatch.setattr(ingestion_worker.settings, "ingestion_reconciliation_minutes", 3)
    stop = asyncio.Event()
    calls = []

    async def reconcile(tag_ids, cycle_started, **kwargs):
        assert tag_id in tag_ids
        calls.append("recent")
        return 0

    async def ingest(tag_id, cycle_started):
        jobs = HistoricalReloadService(db_session).list()
        assert len(jobs) == 1
        assert jobs[0].target_start.replace(tzinfo=UTC) == covered_until
        assert jobs[0].target_end.replace(tzinfo=UTC) == recent_start
        state = db_session.get(PiIngestionState, (tag_id, "RECORDED"))
        db_session.refresh(state)
        assert state.watermark_ts.replace(tzinfo=UTC) == recent_start
        calls.append("live")
        return 0, 0

    monkeypatch.setattr(ingestion_worker, "_reconcile_recent", reconcile)
    monkeypatch.setattr(ingestion_worker, "_ingest_tag", ingest)
    for _ in range(2):
        stop.clear()
        await asyncio.wait_for(ingestion_worker.run_ingestion_loop(
            stop_event=stop, on_cycle_completed=stop.set,
        ), timeout=5)

    assert calls == ["recent", "live", "recent", "live"]
    assert len(HistoricalReloadService(db_session).list()) == 1


def test_automatic_recovery_schedules_one_uncovered_gap_per_tag(db_session):
    from app.services.coverage_service import CoverageService

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    hour = timedelta(hours=1)
    CoverageService.record_coverage(db_session, tag.id, start + hour, start + 2 * hour)
    db_session.commit()

    requests = [(tag.id, start, start + 3 * hour), (tag.id, start, start + hour)]
    service = HistoricalReloadService(db_session)
    first = service.queue_windows(requests, missing_only=True, one_gap_per_tag=True)
    assert [(job.target_start, job.target_end) for job in first] == [(start, start + hour)]
    db_session.commit()
    assert service.queue_windows(requests, missing_only=True, one_gap_per_tag=True) == []

    CoverageService.record_coverage(db_session, tag.id, start, start + hour)
    first[0].status = "COMPLETED"
    db_session.commit()
    second = service.queue_windows(requests, missing_only=True, one_gap_per_tag=True)
    assert [(job.target_start, job.target_end) for job in second] == [(start + 2 * hour, start + 3 * hour)]
    db_session.commit()
    assert service.queue_windows(requests, missing_only=True, one_gap_per_tag=True) == []


def test_backfill_skips_delete_on_uncovered_window_and_reconciles_when_covered(db_session, monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from app.services.coverage_service import CoverageService
    from app.workers import backfill_worker as worker
    from tests.conftest import TestingSessionLocal

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    middle = start + timedelta(minutes=15)
    end = start + timedelta(hours=1)
    # Stray row present even without coverage
    db_session.add(PiSample(tag_id=tag.id, ts=middle, source_mode="RECORDED", value_type="double", value_double=99.0))
    job_uncovered = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start, target_end=end,
        next_start=start, checkpoint_start=start, stage="PENDING", status="PENDING",
    )
    db_session.add(job_uncovered)
    db_session.commit()

    async def fake_fetch(provider, web_id, s, e, **kwargs):
        return ([SimpleNamespace(timestamp=s, value=10.0, good=True, questionable=False, substituted=False)], 1)

    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(worker, "get_pi_data_provider", lambda: object())
    monkeypatch.setattr(worker, "_fetch_recorded_direct", fake_fetch)
    monkeypatch.setattr(worker, "_heartbeat_job", lambda *a, **kw: asyncio.sleep(0))
    from app.services import cagg_refresh_service
    monkeypatch.setattr(cagg_refresh_service, "enqueue_cagg_refresh", lambda *a, **kw: None)

    tag.pi_web_id = "WEBID-1"
    db_session.commit()

    # 1. No prior coverage -> _delete_missing_samples skipped, stray middle sample preserved
    asyncio.run(worker.backfill_tag_interval(
        tag.id, start, end, start, "ADMIN", asyncio.Semaphore(1),
        job_id=job_uncovered.id, max_count=1000,
    ))
    db_session.expire_all()
    assert db_session.query(PiSample).filter(PiSample.tag_id == tag.id, PiSample.ts == middle).count() == 1

    # 2. Re-reload with existing coverage -> _delete_missing_samples runs and removes missing middle sample
    CoverageService.record_coverage(db_session, tag.id, start, end, "RECORDED", None, status="COMPLETE")
    job_covered = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start, target_end=end,
        next_start=start, checkpoint_start=start, stage="PENDING", status="PENDING",
    )
    db_session.add(job_covered)
    db_session.commit()

    asyncio.run(worker.backfill_tag_interval(
        tag.id, start, end, start, "ADMIN", asyncio.Semaphore(1),
        job_id=job_covered.id, max_count=1000,
    ))
    db_session.expire_all()
    assert db_session.query(PiSample).filter(PiSample.tag_id == tag.id, PiSample.ts == middle).count() == 0


def test_backfill_window_grows_up_to_168h_on_sparse_reads(monkeypatch):
    from app.workers import backfill_worker as worker

    monkeypatch.setattr(worker, "_recorded_window_hints", {})
    monkeypatch.setattr(worker.settings, "backfill_recorded_window_hours", 12.0)
    monkeypatch.setattr(worker.settings, "backfill_recorded_max_window_hours", 168.0)

    current = timedelta(hours=12)
    worker._recorded_window_hints[42] = (current, 0)
    for _ in range(15):
        current = worker._recorded_window_hints[42][0]
        for _ in range(3):
            worker._learn_recorded_window(42, current, 0, 25000)

    final_window, _ = worker._recorded_window_hints[42]
    assert final_window == timedelta(hours=168)


def test_resume_job_to_completion_yields_after_max_span_unless_focused(db_session, monkeypatch):
    import asyncio
    from app.workers import backfill_worker as worker
    from tests.conftest import TestingSessionLocal

    tag = _tag(db_session)
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = start + timedelta(days=20)
    job = PiBackfillJob(
        tag_id=tag.id, mode="RECORDED", target_start=start, target_end=end,
        next_start=start, checkpoint_start=start, stage="PENDING", status="PENDING",
    )
    db_session.add(job)
    db_session.commit()

    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)

    async def fake_step(job_id, semaphore, *, explicit=False):
        with TestingSessionLocal.begin() as db:
            row = db.get(PiBackfillJob, job_id)
            next_cursor = worker._job_cursor(row) + timedelta(days=3)
            row.checkpoint_start = next_cursor
            row.next_start = next_cursor
            if next_cursor >= worker._as_utc(row.target_end):
                row.status = "COMPLETED"
        return True

    monkeypatch.setattr(worker, "_resume_job_by_id", fake_step)

    # Normal turn yields after advancing >= 7 days (3 + 3 + 3 = 9 days)
    resumed = asyncio.run(
        worker._resume_job_to_completion(job.id, asyncio.Semaphore(1), max_span=timedelta(days=7))
    )
    assert resumed is True
    db_session.expire_all()
    assert worker._job_cursor(db_session.get(PiBackfillJob, job.id)) == start + timedelta(days=9)
    assert db_session.get(PiBackfillJob, job.id).status == "PENDING"

    # Focused ignores max_span and drains to COMPLETED
    db_session.get(PiBackfillJob, job.id).stage = "FOCUS"
    db_session.commit()
    resumed_focus = asyncio.run(
        worker._resume_job_to_completion(job.id, asyncio.Semaphore(1), focused=True, max_span=timedelta(days=7))
    )
    assert resumed_focus is True
    db_session.expire_all()
    assert db_session.get(PiBackfillJob, job.id).status == "COMPLETED"


def test_coverage_service_merges_mixed_statuses_in_place_and_keeps_pure_empty(db_session):
    from app.services.coverage_service import CoverageService

    tag = _tag(db_session)
    t0 = datetime(2026, 2, 1, 0, 0, tzinfo=UTC)

    # Pure EMPTY_CONFIRMED remains EMPTY_CONFIRMED across adjacent writes
    CoverageService.record_coverage(db_session, tag.id, t0, t0 + timedelta(minutes=1), status="EMPTY_CONFIRMED")
    CoverageService.record_coverage(db_session, tag.id, t0 + timedelta(minutes=1), t0 + timedelta(minutes=2), status="EMPTY_CONFIRMED")
    db_session.commit()
    rows = db_session.query(PiIngestionCoverage).filter_by(tag_id=tag.id).all()
    assert len(rows) == 1
    assert rows[0].status == "EMPTY_CONFIRMED"
    original_id = rows[0].id

    # Adjacent COMPLETE merges into the existing row in-place and upgrades status to COMPLETE
    CoverageService.record_coverage(db_session, tag.id, t0 + timedelta(minutes=2), t0 + timedelta(minutes=3), status="COMPLETE")
    db_session.commit()
    rows = db_session.query(PiIngestionCoverage).filter_by(tag_id=tag.id).all()
    assert len(rows) == 1
    assert rows[0].id == original_id
    assert rows[0].status == "COMPLETE"
    assert rows[0].range_end.replace(tzinfo=UTC) == t0 + timedelta(minutes=3)

    # Writing EMPTY_CONFIRMED inside an already-covered COMPLETE interval does not create a duplicate row
    CoverageService.record_coverage(db_session, tag.id, t0 + timedelta(minutes=1), t0 + timedelta(minutes=2), status="EMPTY_CONFIRMED")
    db_session.commit()
    rows = db_session.query(PiIngestionCoverage).filter_by(tag_id=tag.id).all()
    assert len(rows) == 1
    assert rows[0].id == original_id
    assert rows[0].status == "COMPLETE"


def test_reload_coverage_endpoint_counts_and_section_limit_tags(client, db_session):
    from app.services.coverage_service import CoverageService

    pv = _tag(db_session)
    # Create linked limit tag outside the PV's section (section_id=None)
    limit_tag = PiTag(
        equipment_id=pv.equipment_id,
        section_id=None,
        variable_type_id=pv.variable_type_id,
        pi_server="PI",
        pi_tag_name="RELOAD.LIMIT",
        display_name="Limit",
        data_type=PiTagDataType.NUMERIC,
        active=True,
    )
    db_session.add(limit_tag)
    db_session.flush()
    pv.upper_limit_tag_id = limit_tag.id
    start = datetime(2026, 2, 1, 0, 0, tzinfo=UTC)
    end = start + timedelta(hours=2)
    CoverageService.record_coverage(db_session, pv.id, start, start + timedelta(hours=1), status="COMPLETE")
    db_session.add(PiBackfillJob(tag_id=pv.id, mode="RECORDED", target_start=start, target_end=end, status="PAUSED", stage="PAUSED"))
    db_session.commit()

    # 1. Coverage endpoint (previously raised TypeError 500)
    cov_resp = client.get(
        f"/api/admin/historical-reloads/coverage/{pv.id}",
        params={"start_time": start.isoformat(), "end_time": end.isoformat()},
    )
    assert cov_resp.status_code == 200
    assert cov_resp.json()["complete"] is False
    assert len(cov_resp.json()["covered"]) == 1
    assert len(cov_resp.json()["missing"]) == 1

    # 2. Counts endpoint & status filter + clear paused
    counts_resp = client.get("/api/admin/historical-reloads/counts")
    assert counts_resp.status_code == 200
    assert counts_resp.json()["paused"] == 1
    paused_list = client.get("/api/admin/historical-reloads", params={"status_filter": "paused"})
    assert paused_list.status_code == 200
    assert len(paused_list.json()) == 1

    cleared = client.delete("/api/admin/historical-reloads/terminal", params={"include_paused": True})
    assert cleared.status_code == 200
    assert cleared.json()["deleted"] == 1

    # 3. Section reload includes linked limit tag even with section_id=None
    section_jobs = HistoricalReloadService(db_session).create(
        HistoricalReloadRequest(start_time=start, end_time=end, section_id=pv.section_id)
    )
    assert {job.tag_id for job in section_jobs} == {pv.id, limit_tag.id}


def test_list_reloads_enriches_inactive_tag_metadata(client, db_session):
    inactive_tag = _tag(db_session)
    inactive_tag.active = False
    inactive_tag.pi_tag_name = "LFI_RB3_PRE_FORN3"
    inactive_tag.display_name = "PRESSÃO DO FORNO 3 - RB3"
    start = datetime(2026, 2, 1, 0, 0, tzinfo=UTC)
    end = start + timedelta(hours=2)
    job = PiBackfillJob(
        tag_id=inactive_tag.id,
        mode="RECORDED",
        target_start=start,
        target_end=end,
        status="PARTIAL",
        stage="READY",
    )
    db_session.add(job)
    db_session.commit()

    resp = client.get("/api/admin/historical-reloads")
    assert resp.status_code == 200
    payload = next(item for item in resp.json() if item["id"] == job.id)
    assert payload["tag_name"] == "LFI_RB3_PRE_FORN3"
    assert payload["tag_display_name"] == "PRESSÃO DO FORNO 3 - RB3"
    assert payload["tag_active"] is False
    assert payload["equipment_name"] == "Reload"
    assert payload["section_name"] == "Reload"


def test_backfill_null_value_error_splits_before_skipping(db_session, monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from app.integrations.pi.errors import PiInvalidResponseError
    from app.workers import backfill_worker as worker
    from tests.conftest import TestingSessionLocal

    tag = _tag(db_session)
    tag.pi_web_id = "WEBID-NULL-SPLIT"
    start = datetime(2026, 3, 27, 0, 0, tzinfo=UTC)
    end = start + timedelta(minutes=30)
    job = PiBackfillJob(
        tag_id=tag.id,
        mode="RECORDED",
        target_start=start,
        target_end=end,
        next_start=start,
        checkpoint_start=start,
        stage="PENDING",
        status="PENDING",
    )
    db_session.add(job)
    db_session.commit()

    midpoint = start + timedelta(minutes=15)

    async def fake_fetch(provider, web_id, s, e, **kwargs):
        if e - s > timedelta(minutes=15):
            raise PiInvalidResponseError(
                "Null value in archive",
                details={"null_value_error": True},
            )
        if s == start:
            return ([SimpleNamespace(timestamp=s, value=42.0, good=True, questionable=False, substituted=False)], 1)
        raise PiInvalidResponseError(
            "Null value in archive",
            details={"null_value_error": True},
        )

    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(worker, "get_pi_data_provider", lambda: object())
    monkeypatch.setattr(worker, "_fetch_recorded_direct", fake_fetch)
    monkeypatch.setattr(worker, "_heartbeat_job", lambda *a, **kw: asyncio.sleep(0))
    from app.services import cagg_refresh_service
    monkeypatch.setattr(cagg_refresh_service, "enqueue_cagg_refresh", lambda *a, **kw: None)

    ok = asyncio.run(
        worker.backfill_tag_interval(
            tag.id,
            start,
            end,
            start,
            "ADMIN",
            asyncio.Semaphore(1),
            job_id=job.id,
            max_count=1000,
        )
    )
    assert ok is True
    db_session.expire_all()
    saved_job = db_session.get(PiBackfillJob, job.id)
    assert saved_job.status == "PARTIAL"
    # First 15-minute half succeeded and persisted sample; only second 15-minute half was skipped.
    assert midpoint.isoformat() in (saved_job.error_message or "")
    assert start.isoformat() not in (saved_job.error_message or "")
    assert db_session.query(PiSample).filter(PiSample.tag_id == tag.id).count() == 1
