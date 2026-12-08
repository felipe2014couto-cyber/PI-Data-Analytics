"""Durable, range-scoped refresh of Plot continuous aggregates."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, text, update

from app.database.session import SessionLocal, engine
from app.models.postgres import PiBackfillJob, PiCaggRefreshJob
from app.services.database_time_series_service import invalidate_time_series_cache

logger = logging.getLogger("workers.cagg_refresh")

_CAGGS = (
    (10, "pi_recorded_plot_10s"),
    (60, "pi_recorded_plot_1m"),
    (300, "pi_recorded_plot_5m"),
    (3600, "pi_recorded_plot_hourly"),
    (86400, "pi_recorded_plot_daily"),
    (86400, "pi_recorded_stats_daily"),
)
_CAGG_RETENTION_DAYS: dict[str, int] = {
    "pi_recorded_plot_10s": 30,
    "pi_recorded_plot_1m": 45,
}
_LOCK_KEY = 2147483004
_BATCH_LIMIT = 50
_STALE_RUNNING_MINUTES = 30


def cagg_refresh_schema_available() -> bool:
    with engine.connect() as conn:
        return conn.execute(text("SELECT to_regclass('public.pi_cagg_refresh_jobs') IS NOT NULL")).scalar_one()


def enqueue_cagg_refresh(backfill_job_id: int, tag_id: int, start: datetime, end: datetime) -> None:
    """Enqueue only after raw persistence has committed."""
    invalidate_time_series_cache([tag_id], start, end)
    if not cagg_refresh_schema_available():
        logger.error("cagg_refresh_not_enqueued schema_not_available backfill_job_id=%s", backfill_job_id)
        return
    with SessionLocal.begin() as db:
        existing = db.scalar(select(PiCaggRefreshJob).where(PiCaggRefreshJob.backfill_job_id == backfill_job_id))
        if existing is None:
            db.add(PiCaggRefreshJob(
                backfill_job_id=backfill_job_id, tag_id=tag_id,
                range_start=start, range_end=end, status="PENDING",
            ))
        db.execute(text("""
            UPDATE pi_backfill_jobs
            SET materialization_status = 'PENDING', materialization_error = NULL
            WHERE id = :job_id
        """), {"job_id": backfill_job_id})


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _align(value: datetime, seconds: int, *, ceil: bool) -> datetime:
    stamp = _as_utc(value).timestamp()
    aligned = ((int(stamp) + seconds - 1) // seconds if ceil else int(stamp) // seconds) * seconds
    return datetime.fromtimestamp(aligned, timezone.utc)


def _merge_intervals(intervals: list[tuple[datetime, datetime]]) -> list[tuple[datetime, datetime]]:
    """Merge overlapping or contiguous UTC intervals."""
    normalized = sorted(
        ((_as_utc(start), _as_utc(end)) for start, end in intervals if _as_utc(start) < _as_utc(end)),
        key=lambda item: (item[0], item[1]),
    )
    if not normalized:
        return []
    merged: list[tuple[datetime, datetime]] = [normalized[0]]
    for start, end in normalized[1:]:
        cur_start, cur_end = merged[-1]
        if start <= cur_end:
            merged[-1] = (cur_start, max(cur_end, end))
        else:
            merged.append((start, end))
    return merged


def recover_stale_cagg_refreshes(stale_minutes: int = _STALE_RUNNING_MINUTES) -> int:
    """Requeue CAGG refresh jobs stranded in RUNNING after a worker restart."""
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(minutes=stale_minutes)
    with SessionLocal.begin() as db:
        stale_jobs = list(db.scalars(
            select(PiCaggRefreshJob)
            .where(
                PiCaggRefreshJob.status == "RUNNING",
                PiCaggRefreshJob.updated_at < cutoff,
            )
            .with_for_update(skip_locked=True)
        ).all())
        if not stale_jobs:
            return 0
        backfill_ids = [job.backfill_job_id for job in stale_jobs if job.backfill_job_id is not None]
        for job in stale_jobs:
            job.status = "PENDING"
            job.next_attempt_at = None
            job.error_message = "Recuperado automaticamente após reinício/interrupção."
            job.updated_at = now
        if backfill_ids:
            db.execute(
                update(PiBackfillJob)
                .where(PiBackfillJob.id.in_(backfill_ids))
                .values(materialization_status="PENDING", materialization_error=None)
            )
        logger.warning("cagg_refresh_recovered_stale count=%d", len(stale_jobs))
        return len(stale_jobs)


def process_one_cagg_refresh() -> bool:
    """Claim and process a coalesced batch of retryable refresh jobs."""
    now = datetime.now(timezone.utc)
    with SessionLocal.begin() as db:
        jobs = list(db.scalars(
            select(PiCaggRefreshJob)
            .where(
                PiCaggRefreshJob.status.in_(("PENDING", "FAILED")),
                (PiCaggRefreshJob.next_attempt_at.is_(None) | (PiCaggRefreshJob.next_attempt_at <= now)),
            )
            .order_by(PiCaggRefreshJob.id)
            .with_for_update(skip_locked=True)
            .limit(_BATCH_LIMIT)
        ).all())
        if not jobs:
            return False
        claimed: list[tuple[int, int, int, datetime, datetime]] = []
        backfill_ids: list[int] = []
        for job in jobs:
            job.status = "RUNNING"
            job.attempts += 1
            job.error_message = None
            job.updated_at = now
            claimed.append((job.id, job.backfill_job_id, job.tag_id, job.range_start, job.range_end))
            if job.backfill_job_id is not None:
                backfill_ids.append(job.backfill_job_id)
        if backfill_ids:
            db.execute(
                update(PiBackfillJob)
                .where(PiBackfillJob.id.in_(backfill_ids))
                .values(materialization_status="RUNNING")
            )

    job_ids = [item[0] for item in claimed]
    unique_tag_ids = sorted({item[2] for item in claimed if item[2] is not None})
    merged_ranges = _merge_intervals([(item[3], item[4]) for item in claimed])

    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            locked = bool(conn.execute(text("SELECT pg_try_advisory_lock(:key)"), {"key": _LOCK_KEY}).scalar_one())
            if not locked:
                raise RuntimeError("cagg refresh advisory lock is busy")
            try:
                refresh_now = datetime.now(timezone.utc)
                for seconds, name in _CAGGS:
                    retention_days = _CAGG_RETENTION_DAYS.get(name)
                    cutoff = refresh_now - timedelta(days=retention_days) if retention_days is not None else None
                    aligned_windows: list[tuple[datetime, datetime]] = []
                    for u_start, u_end in merged_ranges:
                        effective_start = u_start
                        if cutoff is not None:
                            if u_end <= cutoff:
                                logger.info(
                                    "cagg_refresh_skipped_beyond_retention jobs=%d aggregate=%s range_end=%s cutoff=%s",
                                    len(job_ids),
                                    name,
                                    u_end,
                                    cutoff,
                                )
                                continue
                            effective_start = max(effective_start, cutoff)
                        start = _align(effective_start, seconds, ceil=False)
                        end = _align(u_end, seconds, ceil=True)
                        if start < end:
                            aligned_windows.append((start, end))
                    for start, end in _merge_intervals(aligned_windows):
                        logger.info(
                            "cagg_refresh_started jobs=%d aggregate=%s start=%s end=%s",
                            len(job_ids),
                            name,
                            start,
                            end,
                        )
                        conn.execute(
                            text("CALL refresh_continuous_aggregate(:name, :start, :end)"),
                            {"name": name, "start": start, "end": end},
                        )
                        logger.info(
                            "cagg_refresh_completed jobs=%d aggregate=%s start=%s end=%s",
                            len(job_ids),
                            name,
                            start,
                            end,
                        )
            finally:
                conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": _LOCK_KEY})
        for m_start, m_end in merged_ranges:
            invalidate_time_series_cache(unique_tag_ids, m_start, m_end)
        done_now = datetime.now(timezone.utc)
        with SessionLocal.begin() as db:
            rows = list(db.scalars(select(PiCaggRefreshJob).where(PiCaggRefreshJob.id.in_(job_ids))).all())
            for row in rows:
                row.status = "COMPLETED"
                row.error_message = None
                row.next_attempt_at = None
                row.updated_at = done_now
            if backfill_ids:
                db.execute(
                    update(PiBackfillJob)
                    .where(PiBackfillJob.id.in_(backfill_ids))
                    .values(materialization_status="COMPLETED", materialization_error=None)
                )
        return True
    except Exception as exc:
        message = str(exc)[:1000]
        fail_now = datetime.now(timezone.utc)
        with SessionLocal.begin() as db:
            rows = list(db.scalars(select(PiCaggRefreshJob).where(PiCaggRefreshJob.id.in_(job_ids))).all())
            for row in rows:
                row.status = "FAILED"
                row.error_message = message
                row.next_attempt_at = fail_now + timedelta(seconds=min(300, 2 ** min(row.attempts, 8)))
                row.updated_at = fail_now
            if backfill_ids:
                db.execute(
                    update(PiBackfillJob)
                    .where(PiBackfillJob.id.in_(backfill_ids))
                    .values(materialization_status="FAILED", materialization_error=message)
                )
        logger.exception("cagg_refresh_failed job_ids=%s", job_ids)
        return True


async def run_cagg_refresh_loop() -> None:
    """Refresh coalesced aggregate job batches without occupying a backfill slot."""
    recovered_on_boot = False
    while True:
        processed = False
        if await asyncio.to_thread(cagg_refresh_schema_available):
            if not recovered_on_boot:
                await asyncio.to_thread(recover_stale_cagg_refreshes)
                recovered_on_boot = True
            processed = await asyncio.to_thread(process_one_cagg_refresh)
            if not processed:
                await asyncio.to_thread(recover_stale_cagg_refreshes)
        await asyncio.sleep(1 if processed else 10)
