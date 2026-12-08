import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from app.models.postgres import PiBackfillJob
from app.workers import backfill_worker
from tests.conftest import TestingSessionLocal


def _job(db_session, **overrides) -> PiBackfillJob:
    now = datetime.now(UTC)
    values = {
        "tag_id": 1,
        "mode": "RECORDED",
        "target_start": now - timedelta(days=2),
        "target_end": now - timedelta(days=1),
        "next_start": now - timedelta(days=2),
        "checkpoint_start": now - timedelta(days=2) + timedelta(hours=3),
        "t0": now,
        "round_name": "R1",
        "stage": "RUNNING",
        "status": "RUNNING",
        "attempts": 1,
    }
    values.update(overrides)
    item = PiBackfillJob(**values)
    db_session.add(item)
    db_session.commit()
    db_session.refresh(item)
    return item


def test_job_cursor_prefers_committed_checkpoint(db_session) -> None:
    item = _job(db_session)
    assert backfill_worker._job_cursor(item) == item.checkpoint_start.replace(tzinfo=UTC)
    db_session.delete(item)
    db_session.commit()


def test_expired_lease_recovery_ignores_legacy_running_rows(db_session, monkeypatch) -> None:
    monkeypatch.setattr(backfill_worker, "SessionLocal", TestingSessionLocal)
    expired = _job(
        db_session,
        lease_owner="dead-worker",
        lease_expires_at=datetime.now(UTC) - timedelta(minutes=1),
    )
    legacy = _job(db_session, lease_owner=None, lease_expires_at=None)

    recovered = backfill_worker._recover_expired_leases()

    db_session.expire_all()
    assert expired.id in recovered
    assert db_session.get(PiBackfillJob, expired.id).status == "PENDING"
    assert db_session.get(PiBackfillJob, expired.id).stage == "RETRY_WAIT"
    assert db_session.get(PiBackfillJob, legacy.id).status == "RUNNING"
    db_session.delete(db_session.get(PiBackfillJob, expired.id))
    db_session.delete(db_session.get(PiBackfillJob, legacy.id))
    db_session.commit()


def test_explicit_claim_can_adopt_reviewed_legacy_job(db_session, monkeypatch) -> None:
    monkeypatch.setattr(backfill_worker, "SessionLocal", TestingSessionLocal)
    legacy = _job(db_session, lease_owner=None, lease_expires_at=None)

    assert backfill_worker._claim_job(legacy.id) is False
    assert backfill_worker._claim_job(legacy.id, allow_legacy_running=True) is True

    db_session.expire_all()
    claimed = db_session.get(PiBackfillJob, legacy.id)
    assert claimed.status == "RUNNING"
    assert claimed.lease_owner == backfill_worker.LEASE_OWNER
    assert claimed.heartbeat_at is not None
    assert claimed.lease_expires_at is not None
    db_session.delete(claimed)
    db_session.commit()


def test_legacy_interpolated_backfill_job_is_ignored_without_mutation(db_session, monkeypatch) -> None:
    monkeypatch.setattr(backfill_worker, "SessionLocal", TestingSessionLocal)
    legacy = _job(
        db_session,
        mode="INTERPOLATED_10S",
        interval_seconds=10,
        status="PENDING",
        stage="PENDING",
        round_name=None,
        checkpoint_start=datetime.now(UTC) - timedelta(days=1),
    )

    assert legacy.id not in backfill_worker._active_job_ids(rounds=False)
    assert asyncio.run(backfill_worker._resume_job_by_id(
        legacy.id, asyncio.Semaphore(1), explicit=True,
    )) is False

    db_session.expire_all()
    unchanged = db_session.get(PiBackfillJob, legacy.id)
    assert unchanged is not None
    assert unchanged.mode == "INTERPOLATED_10S"
    assert unchanged.status == "PENDING"
    assert unchanged.attempts == 1
    db_session.delete(unchanged)
    db_session.commit()


def test_backfill_recorded_record_preserves_quality_and_legacy_mode_cannot_be_stamped() -> None:
    point = SimpleNamespace(
        timestamp=datetime(2026, 9, 21, tzinfo=UTC), value=-3.5,
        good=False, questionable=True, substituted=True,
    )
    row = backfill_worker._record(20, point, "RECORDED")
    assert row["source_mode"] == "RECORDED"
    assert row["value_double"] == -3.5
    assert (row["good"], row["questionable"], row["substituted"]) == (False, True, True)
    with pytest.raises(ValueError, match="somente RECORDED"):
        backfill_worker._record(20, point, "INTERPOLATED_300S")


@pytest.mark.asyncio
async def test_admin_queue_recovers_expired_lease_while_busy(db_session, monkeypatch):
    worker = backfill_worker
    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(worker, "LEASE_SWEEP_SECONDS", 0.01)
    monkeypatch.setattr(worker.settings, "backfill_admin_concurrency", 1)
    pending = _job(db_session, round_name=None, status="PENDING", stage="PRIORITY")
    orphan = _job(
        db_session, round_name=None, stage="PRIORITY", lease_owner="old-worker",
        lease_expires_at=datetime.now(UTC) - timedelta(seconds=1),
    )
    pending_id, orphan_id = pending.id, orphan.id
    recovered = asyncio.Event()
    actual_sweep = worker._recover_expired_leases

    def sweep():
        ids = actual_sweep()
        if orphan_id in ids:
            recovered.set()
        return ids

    completed = []

    async def finish(job_id, semaphore, **kwargs):
        if job_id == pending_id:
            await recovered.wait()
        with TestingSessionLocal.begin() as db:
            job = db.get(PiBackfillJob, job_id)
            assert job.status == "PENDING"
            job.status = "COMPLETED"
        completed.append(job_id)
        return True

    monkeypatch.setattr(worker, "_recover_expired_leases", sweep)
    monkeypatch.setattr(worker, "_resume_job_to_completion", finish)
    assert await asyncio.wait_for(worker._run_admin_jobs(), timeout=2)
    assert completed == [pending_id, orphan_id]
    db_session.query(PiBackfillJob).filter(PiBackfillJob.id.in_([pending_id, orphan_id])).delete()
    db_session.commit()


@pytest.mark.asyncio
async def test_focused_job_retries_from_saved_checkpoint_until_complete(db_session, monkeypatch):
    worker = backfill_worker
    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    job = _job(db_session, round_name=None, status="PENDING", stage="FOCUS")
    job_id = job.id
    attempts = []

    async def resume(job_id, semaphore, **kwargs):
        with TestingSessionLocal.begin() as db:
            current = db.get(PiBackfillJob, job_id)
            attempts.append(worker._job_cursor(current))
            if len(attempts) == 1:
                current.checkpoint_start = attempts[0] + timedelta(minutes=15)
                current.next_attempt_at = datetime.now(UTC) + timedelta(milliseconds=60)
                return False
            assert worker._as_utc(current.next_attempt_at) <= datetime.now(UTC)
            current.status = "COMPLETED"
            current.stage = "READY"
            current.next_attempt_at = None
            return True

    monkeypatch.setattr(worker, "_resume_job_by_id", resume)
    assert await asyncio.wait_for(
        worker._resume_job_to_completion(job_id, asyncio.Semaphore(1), focused=True), timeout=2,
    )
    assert attempts == [attempts[0], attempts[0] + timedelta(minutes=15)]
    db_session.query(PiBackfillJob).filter_by(id=job_id).delete()
    db_session.commit()


@pytest.mark.asyncio
async def test_admin_queue_retries_job_without_waiting_for_other_jobs_to_finish(db_session, monkeypatch):
    worker = backfill_worker
    monkeypatch.setattr(worker, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(worker.settings, "backfill_admin_concurrency", 2)
    monkeypatch.setattr(worker.settings, "pi_query_concurrency", 2)
    first = _job(db_session, round_name=None, status="PENDING", stage="PRIORITY")
    second = _job(db_session, round_name=None, status="PENDING", stage="PRIORITY")
    first_id, second_id = first.id, second.id
    retried = asyncio.Event()
    first_attempts = 0

    async def resume(job_id, semaphore, **kwargs):
        nonlocal first_attempts
        if job_id == first_id:
            first_attempts += 1
            if first_attempts == 1:
                return False
        else:
            await retried.wait()
        with TestingSessionLocal.begin() as db:
            db.get(PiBackfillJob, job_id).status = "COMPLETED"
        if job_id == first_id:
            retried.set()
        return True

    monkeypatch.setattr(worker, "_resume_job_to_completion", resume)
    try:
        assert await asyncio.wait_for(worker._run_admin_jobs(), timeout=13)
        assert first_attempts == 2
    finally:
        db_session.query(PiBackfillJob).filter(PiBackfillJob.id.in_([first_id, second_id])).delete()
        db_session.commit()
