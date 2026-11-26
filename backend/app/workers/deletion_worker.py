"""Durable asynchronous deletion of samples from the canonical hypertable."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from sqlalchemy import select, text

from app.database.session import SessionLocal
from app.models.pi_tag import PiTag
from app.models.postgres import PiTagDeletionJob
from app.services.pi_tag_deletion import assert_deletable, clear_assignments

logger = logging.getLogger("workers.deletion")


def deletion_cycle() -> None:
    with SessionLocal() as db:
        jobs = db.execute(select(PiTagDeletionJob).where(
            PiTagDeletionJob.status.in_(["PENDING", "RUNNING"])
        ).order_by(PiTagDeletionJob.id).limit(10)).scalars().all()
        job_ids = [job.id for job in jobs]
    for job_id in job_ids:
        with SessionLocal() as db:
            # API and external workers can run together; hold the claim until commit.
            job = db.execute(select(PiTagDeletionJob).where(
                PiTagDeletionJob.id == job_id,
                PiTagDeletionJob.status.in_(["PENDING", "RUNNING"]),
            ).with_for_update(skip_locked=True)).scalars().first()
            if job is None:
                continue
            try:
                assert_deletable(db, job.tag_id)
                job.status = "RUNNING"
                job.attempts = (job.attempts or 0) + 1
                # Concrete time bounds let Timescale prune compressed chunks and
                # row groups. An IN(subquery LIMIT) scans/decompresses all history.
                timestamps = db.execute(text(
                    "SELECT ts FROM pi_samples_timescale WHERE tag_id = :tag_id ORDER BY ts LIMIT 5000"
                ), {"tag_id": job.tag_id}).scalars().all()
                deleted = 0
                if timestamps:
                    deleted = db.execute(text("""
                        DELETE FROM pi_samples_timescale
                        WHERE tag_id = :tag_id AND ts >= :start AND ts <= :end
                    """), {"tag_id": job.tag_id, "start": timestamps[0], "end": timestamps[-1]}).rowcount
                if deleted:
                    job.progress = min(0.99, (job.progress or 0.0) + 0.1)
                    job.updated_at = datetime.now(timezone.utc)
                    job.last_error = None
                else:
                    tag = db.get(PiTag, job.tag_id)
                    if tag is not None:
                        clear_assignments(db, tag.id)
                    # The job FK cascades on tag deletion. Remove it explicitly so
                    # the ORM never tries to update a row already removed by PG.
                    db.delete(job)
                    db.flush()
                    if tag is not None:
                        db.delete(tag)
                    logger.info("deletion_completed job_id=%s", job_id)
                db.commit()
            except Exception as exc:
                db.rollback()
                job = db.get(PiTagDeletionJob, job_id)
                if job:
                    job.status = "FAILED"
                    job.last_error = str(exc)[:2000]
                    job.updated_at = datetime.now(timezone.utc)
                    db.commit()
                logger.exception("deletion_job_failed job_id=%s", job_id)


async def run_deletion_loop(*, once: bool = False) -> None:
    while True:
        try:
            await asyncio.to_thread(deletion_cycle)
        except Exception:
            if once:
                raise
            logger.exception("deletion_cycle_failed")
        if once:
            return
        await asyncio.sleep(10)
