"""Durable, restart-safe round-robin backfill worker.

Fixes for stuck jobs:
  - Expired leases are recovered automatically.
  - Legacy RUNNING jobs without a lease are adopted when they are stale
    (no heartbeat for ``backfill_legacy_stale_seconds``).
  - A single RUNNING invalid job never blocks PENDING jobs.
  - Round-robin across tags prevents monopolization.

Session/HTTP phase separation:
  - Phase A: short session to read tag/WebId, close before HTTP.
  - Phase B: HTTP call directly to provider, NO open DB session.
  - Phase C: short transaction for upsert + coverage + checkpoint.
"""
from __future__ import annotations

import asyncio
import logging
import os
import random
import socket
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from time import perf_counter
from typing import Any, Iterable
from uuid import uuid4

from sqlalchemy import and_, bindparam, case, func, literal, or_, select, text, update
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.core.config import settings
from app.database.session import SessionLocal
from app.integrations.pi.errors import PiIntegrationError
from app.services.recorded_sample_reconciliation import delete_missing_recorded_samples
from app.services.pi_service import PiService
from app.integrations.pi.manager import get_pi_data_provider
from app.models.pi_tag import PiTag
from app.models.postgres import BACKFILL_GAP_PREFIX, PiBackfillJob, PiSample
from app.services.coverage_service import CoverageService
from app.services.cep_limit_history import needs_limit_seed, retain_boundary_seed

logger = logging.getLogger("workers.backfill")
BACKFILL_ROUNDS = (("R1", 7, 0), ("R2", 30, 7), ("R3", 90, 30), ("R4", 365, 90))
ROUND_NAMES = tuple(item[0] for item in BACKFILL_ROUNDS)
TRANSIENT_PI_CODES = frozenset({"PI_RATE_LIMITED", "PI_UNAVAILABLE", "PI_TIMEOUT"})
LOCK_KEY = 2147483002
LEASE_SWEEP_SECONDS = 60
LEASE_OWNER = f"{socket.gethostname()}:{os.getpid()}:{uuid4().hex[:12]}"
# Per-tag hints are rebuilt from successful reads after a restart.
_recorded_window_hints: dict[int, tuple[timedelta, int]] = {}


def _recorded_window_limits() -> tuple[timedelta, timedelta]:
    ceiling = timedelta(hours=settings.backfill_recorded_max_window_hours)
    initial = timedelta(hours=settings.backfill_recorded_window_hours)
    return min(initial, ceiling), ceiling


def _learn_recorded_window(tag_id: int, duration: timedelta, raw_count: int, max_count: int) -> None:
    minimum = timedelta(minutes=15)
    initial, ceiling = _recorded_window_limits()
    if duration < minimum:
        return

    current, sparse_streak = _recorded_window_hints.get(tag_id, (duration, 0))
    if raw_count >= max_count * 0.5:
        # Dense windows give a useful estimate even when produced by a split.
        estimate = duration * (0.8 * max_count / raw_count)
        _recorded_window_hints[tag_id] = (min(ceiling, max(minimum, estimate)), 0)
    elif raw_count <= max_count * 0.1 and duration >= current * 0.95:
        # A short empty tail or one idle spell cannot widen a dense tag's window.
        sparse_streak += 1
        if sparse_streak >= 3:
            growth = 2 if current >= initial else 1.25
            _recorded_window_hints[tag_id] = (min(ceiling, current * growth), 0)
        else:
            _recorded_window_hints[tag_id] = (current, sparse_streak)
    else:
        _recorded_window_hints[tag_id] = (current, 0)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _job_cursor(job: PiBackfillJob) -> datetime:
    return _as_utc(job.checkpoint_start or job.next_start or job.target_start)


def _record(tag_id: int, point: Any, mode: str = "RECORDED") -> dict[str, Any]:
    if mode != "RECORDED":
        raise ValueError(f"Backfill histórico aceita somente RECORDED, recebido: {mode}")
    value_type = "boolean" if isinstance(point.value, bool) else "double" if isinstance(point.value, (int, float)) else "string"
    return {
        "tag_id": tag_id,
        "ts": point.timestamp.astimezone(timezone.utc),
        "value_type": value_type,
        "value_double": float(point.value) if value_type == "double" else None,
        "value_boolean": bool(point.value) if value_type == "boolean" else None,
        "value_text": str(point.value) if value_type == "string" and point.value is not None else None,
        "good": point.good,
        "questionable": point.questionable,
        "substituted": point.substituted,
        "source_mode": "RECORDED",
    }


def _retry_delay(consecutive_failures: int, retry_after: Any = None) -> float:
    try:
        external_delay = float(retry_after)
    except (TypeError, ValueError):
        external_delay = 0.0
    exponential = min(
        settings.backfill_retry_base_seconds * (2 ** max(0, consecutive_failures - 1)),
        settings.backfill_retry_max_seconds,
    )
    return min(
        settings.backfill_retry_max_seconds,
        max(exponential, external_delay) + random.uniform(0, min(1.0, exponential * 0.1)),
    )


def _recover_expired_leases() -> list[int]:
    """Recover leased jobs whose lease has expired."""
    now = _now()
    with SessionLocal() as db:
        ids = list(db.scalars(update(PiBackfillJob).where(
            PiBackfillJob.status == "RUNNING",
            PiBackfillJob.mode == "RECORDED",
            PiBackfillJob.lease_expires_at < now,
        ).values(
            status="PENDING",
            stage=case((PiBackfillJob.stage.in_(("PRIORITY", "RUN_NOW", "FOCUS")), PiBackfillJob.stage), else_="RETRY_WAIT"),
            lease_owner=None,
            lease_expires_at=None,
            heartbeat_at=None,
            next_attempt_at=now,
            error_message=case((_GAP_EXISTS, PiBackfillJob.error_message), else_="Lease expirado; job liberado para retomada."),
            updated_at=now,
        ).returning(PiBackfillJob.id)).all())
        if not ids:
            return []
        db.commit()
    logger.warning("backfill_expired_leases_recovered job_ids=%s", ids)
    return ids


def _recover_legacy_running_jobs() -> list[int]:
    """Adopt legacy RUNNING jobs that have no lease and are stale.

    A legacy job is one with status=RUNNING, lease_expires_at IS NULL,
    and either no heartbeat_at or heartbeat older than the configured
    stale threshold.
    """
    now = _now()
    stale_limit = now - timedelta(seconds=settings.backfill_legacy_stale_seconds)
    with SessionLocal() as db:
        # Find legacy RUNNING without lease, stale by updated_at/heartbeat.
        ids = list(db.scalars(select(PiBackfillJob.id).where(
            PiBackfillJob.status == "RUNNING",
            PiBackfillJob.mode == "RECORDED",
            PiBackfillJob.lease_expires_at.is_(None),
            or_(
                PiBackfillJob.heartbeat_at.is_(None),
                PiBackfillJob.heartbeat_at < stale_limit,
            ),
            or_(
                PiBackfillJob.updated_at.is_(None),
                PiBackfillJob.updated_at < stale_limit,
            ),
        )).all())
        if not ids:
            return []
        db.execute(update(PiBackfillJob).where(PiBackfillJob.id.in_(ids)).values(
            status="PENDING",
            stage=case((PiBackfillJob.stage.in_(("PRIORITY", "RUN_NOW", "FOCUS")), PiBackfillJob.stage), else_="RETRY_WAIT"),
            lease_owner=None,
            lease_expires_at=None,
            heartbeat_at=None,
            next_attempt_at=now,
            error_message=case((_GAP_EXISTS, PiBackfillJob.error_message), else_="Job legado RUNNING sem lease; adotado apos verificacao de obsolescencia."),
            updated_at=now,
        ))
        db.commit()
    logger.warning("backfill_legacy_running_recovered job_ids=%s", ids)
    return ids


def _claim_job(job_id: int, *, allow_legacy_running: bool = False) -> bool:
    now = _now()
    eligible = and_(
        PiBackfillJob.status == "PENDING",
        or_(PiBackfillJob.next_attempt_at.is_(None), PiBackfillJob.next_attempt_at <= now),
    )
    if allow_legacy_running:
        eligible = or_(eligible, and_(
            PiBackfillJob.status == "RUNNING",
            PiBackfillJob.lease_expires_at.is_(None),
        ))
    with SessionLocal() as db:
        result = db.execute(update(PiBackfillJob).where(
            PiBackfillJob.id == job_id,
            PiBackfillJob.mode == "RECORDED",
            eligible,
        ).values(
            status="RUNNING",
            stage=case((PiBackfillJob.stage.in_(("PRIORITY", "RUN_NOW", "FOCUS")), PiBackfillJob.stage), else_="RUNNING"),
            attempts=PiBackfillJob.attempts + 1,
            lease_owner=LEASE_OWNER,
            lease_expires_at=now + timedelta(seconds=settings.backfill_lease_seconds),
            heartbeat_at=now,
            next_attempt_at=None,
            updated_at=now,
        ))
        db.commit()
        return bool(result.rowcount)


async def _heartbeat_job(job_id: int, stop: asyncio.Event) -> None:
    while True:
        try:
            await asyncio.wait_for(stop.wait(), timeout=settings.backfill_heartbeat_seconds)
            return
        except asyncio.TimeoutError:
            now = _now()
            try:
                with SessionLocal() as db:
                    result = db.execute(update(PiBackfillJob).where(
                        PiBackfillJob.id == job_id,
                        PiBackfillJob.status == "RUNNING",
                        PiBackfillJob.lease_owner == LEASE_OWNER,
                    ).values(
                        heartbeat_at=now,
                        lease_expires_at=now + timedelta(seconds=settings.backfill_lease_seconds),
                        updated_at=now,
                    ))
                    db.commit()
                    if not result.rowcount:
                        return
            except Exception:
                logger.exception("backfill_heartbeat_failed job_id=%s", job_id)


def _defer_job(job_id: int, code: str, message: str, retry_after: Any = None) -> None:
    now = _now()
    with SessionLocal() as db:
        job = db.get(PiBackfillJob, job_id, with_for_update=True)
        if job is None or job.lease_owner != LEASE_OWNER:
            return
        new_failures = (job.consecutive_failures or 0) + 1
        delay = _retry_delay(new_failures, retry_after)
        job.consecutive_failures = new_failures
        job.status = "PENDING"
        if job.stage not in ("PRIORITY", "RUN_NOW", "FOCUS"):
            job.stage = "RETRY_WAIT"
        job.next_attempt_at = now + timedelta(seconds=delay)
        job.last_error_at = now
        if not (job.error_message or "").startswith(BACKFILL_GAP_PREFIX):
            job.error_message = f"{code}: {message}"[:2000]
        job.lease_owner = None
        job.lease_expires_at = None
        job.heartbeat_at = None
        db.commit()
    logger.warning(
        "backfill_transient_deferred job_id=%s code=%s delay_seconds=%.2f consecutive_failures=%d",
        job_id, code, delay, new_failures,
    )


def _fail_job(job_id: int, message: str, *, require_lease: bool = True) -> None:
    with SessionLocal() as db:
        job = db.get(PiBackfillJob, job_id, with_for_update=True)
        if job is None or (require_lease and job.lease_owner != LEASE_OWNER):
            return
        job.stage = "FAILED"
        job.status = "FAILED"
        if not (job.error_message or "").startswith(BACKFILL_GAP_PREFIX):
            job.error_message = message[:2000]
        job.last_error_at = _now()
        job.lease_owner = None
        job.lease_expires_at = None
        job.heartbeat_at = None
        db.commit()


def _release_job_lease(job_id: int) -> None:
    with SessionLocal() as db:
        job = db.get(PiBackfillJob, job_id, with_for_update=True)
        if job is None or job.lease_owner != LEASE_OWNER:
            return
        job.status = "PENDING"
        if job.stage not in ("PRIORITY", "RUN_NOW", "FOCUS"):
            job.stage = "PENDING"
        job.lease_owner = None
        job.lease_expires_at = None
        job.heartbeat_at = None
        job.next_attempt_at = None
        db.commit()


async def _fetch_recorded_direct(
    provider: Any,
    web_id: str,
    start: datetime,
    end: datetime,
    *,
    max_count: int | None = None,
    include_seed: bool = False,
) -> tuple[list[Any], int]:
    """Fetch RecordedValues directly from the provider with NO open DB session.

    Returns (filtered_points_in_half_open, raw_count).
    Saturation is decided on the RAW count before semi-open filtering.
    """
    if include_seed:
        response = await provider.get_recorded_values_boundary(
            web_id, start, end, boundary_type="Outside", max_count=max_count,
        )
    else:
        response = await provider.get_recorded_values(web_id, start, end, max_count=max_count)
    raw_points = list(response.values)
    raw_count = len(raw_points)
    filtered = [
        point for point in raw_points
        if start <= point.timestamp.astimezone(timezone.utc) < end
    ]
    return (retain_boundary_seed(raw_points, start, end) if include_seed else filtered), raw_count


_GAP_EXISTS = PiBackfillJob.error_message.startswith(BACKFILL_GAP_PREFIX)


def _skip_archive_error(job, start: datetime, end: datetime) -> None:
    previous = job.error_message if (job.error_message or "").startswith(BACKFILL_GAP_PREFIX) else BACKFILL_GAP_PREFIX
    job.error_message = f"{previous}\n{start.isoformat()} até {end.isoformat()}"
    job.next_start = end
    job.checkpoint_start = end
    job.status = "PARTIAL" if end >= _as_utc(job.target_end) else "PENDING"
    job.stage = "FOCUS" if job.status == "PENDING" and job.stage == "FOCUS" else "PRIORITY" if job.status == "PENDING" and job.stage in ("RUN_NOW", "PRIORITY") else "READY"
    job.lease_owner = None
    job.lease_expires_at = None
    job.heartbeat_at = None
    job.updated_at = _now()


_SAMPLE_FIELDS = (
    "value_type", "value_double", "value_boolean", "value_text",
    "good", "questionable", "substituted",
)


def _upsert_backfill_samples(db, tag_id: int, mode: str, points: list[Any]) -> None:
    records = [_record(tag_id, point, mode) for point in points if point.value is not None]
    if not records:
        return

    table = PiSample.__table__
    if db.bind is not None and db.bind.dialect.name == "postgresql":
        # Typed arrays keep the SQL and its bind count fixed even for dense windows.
        fields = ("ts", *_SAMPLE_FIELDS)
        arrays = [
            bindparam(field, [record[field] for record in records], type_=ARRAY(table.c[field].type))
            for field in fields
        ]
        rows = func.unnest(*arrays).table_valued(*fields).render_derived(name="archive_events")
        source = select(literal(tag_id), literal(mode), *(rows.c[field] for field in fields))
        statements = (pg_insert(table).from_select(("tag_id", "source_mode", *fields), source),)
    else:
        statements = (
            sqlite_insert(table).values(records[offset:offset + 500])
            for offset in range(0, len(records), 500)
        )
    for stmt in statements:
        db.execute(stmt.on_conflict_do_update(
            index_elements=["tag_id", "ts", "source_mode"],
            set_={field: stmt.excluded[field] for field in _SAMPLE_FIELDS},
            where=or_(*(table.c[field].is_distinct_from(stmt.excluded[field]) for field in _SAMPLE_FIELDS)),
        ))


async def backfill_tag_interval(
    tag_id: int,
    start: datetime,
    end: datetime,
    t0: datetime,
    round_name: str,
    semaphore: asyncio.Semaphore,
    *,
    mode: str = "RECORDED",
    interval_seconds: int | None = None,
    job_id: int | None = None,
    max_count: int | None = None,
    allow_legacy_running: bool = False,
    _split_depth: int = 0,
) -> bool:
    if mode != "RECORDED" or interval_seconds is not None:
        logger.warning(
            "backfill_unsupported_legacy_mode_ignored job_id=%s tag_id=%s mode=%s interval_seconds=%s",
            job_id, tag_id, mode, interval_seconds,
        )
        return False
    now = _now()
    if start >= now:
        logger.warning("backfill_reject_future_start job_id=%s start=%s now=%s", job_id, start, now)
        if job_id:
            _fail_job(job_id, "Data inicial no futuro não permitida.", require_lease=False)
        return False
    if end > now:
        end = now
        if start >= end:
            if job_id:
                _fail_job(job_id, "Data no futuro não permitida.", require_lease=False)
            return False

    if job_id is None:
        with SessionLocal() as db:
            job = db.scalar(select(PiBackfillJob).where(
                PiBackfillJob.tag_id == tag_id,
                PiBackfillJob.round_name == round_name,
                PiBackfillJob.t0 == t0,
                PiBackfillJob.target_start == start,
                PiBackfillJob.target_end == end,
            ))
            if job is None:
                job = PiBackfillJob(
                    tag_id=tag_id, mode=mode, interval_seconds=interval_seconds,
                    target_start=start, target_end=end, next_start=start,
                    checkpoint_start=start, t0=t0, round_name=round_name,
                    stage="PENDING", status="PENDING",
                )
                db.add(job)
                db.commit()
                db.refresh(job)
            job_id = job.id

    split_window: tuple[datetime, datetime] | None = None
    minimum_window = timedelta(minutes=15)
    async with semaphore:
        if not _claim_job(job_id, allow_legacy_running=allow_legacy_running):
            return False

        stop_heartbeat = asyncio.Event()
        heartbeat_task = asyncio.create_task(_heartbeat_job(job_id, stop_heartbeat))
        try:
            # Phase A: read tag in short session, close before HTTP.
            with SessionLocal() as db:
                tag = db.get(PiTag, tag_id)
                if tag is None or not tag.active:
                    _fail_job(job_id, "Tag inexistente ou inativa.")
                    return False
                include_seed = needs_limit_seed(db, tag)
                tag_web_id = tag.pi_web_id
                if not tag_web_id:
                    tag_path = PiService._path_for(tag)
            # Session is now closed.

            # Phase B: HTTP call with NO open session.
            provider = get_pi_data_provider()
            if provider is None:
                _defer_job(job_id, "PI_NOT_CONFIGURED", "Provider indisponivel")
                return False

            if not tag_web_id:
                try:
                    point = await provider.resolve_point(tag_path)
                except PiIntegrationError as exc:
                    if exc.code in TRANSIENT_PI_CODES:
                        retry_after = exc.details.get("retry_after") if isinstance(exc.details, dict) else None
                        _defer_job(job_id, exc.code, exc.safe_message, retry_after)
                    else:
                        _fail_job(job_id, f"{exc.code}: {exc.safe_message}")
                    return False
                tag_web_id = point.web_id
                with SessionLocal() as db:
                    current_tag = db.get(PiTag, tag_id)
                    if current_tag is None or not current_tag.active or PiService._path_for(current_tag) != tag_path:
                        _fail_job(job_id, "A tag foi alterada ou desativada durante a recarga.")
                        return False
                    if not current_tag.pi_web_id:
                        current_tag.pi_web_id = tag_web_id
                        db.commit()

            fetch_started = perf_counter()
            try:
                points, raw_count = await _fetch_recorded_direct(
                    provider, tag_web_id, start, end, max_count=max_count, include_seed=include_seed,
                )
            except PiIntegrationError as exc:
                paginated = isinstance(exc.details, dict) and exc.details.get("has_next_page") is True
                if (exc.code == "PI_TIMEOUT" or paginated) and end - start > minimum_window:
                    split_window = (start, start + (end - start) / 2)
                elif (
                    round_name == "ADMIN"
                    and exc.code == "PI_INVALID_RESPONSE"
                    and isinstance(exc.details, dict)
                    and exc.details.get("null_value_error") is True
                ):
                    if end - start > minimum_window:
                        split_window = (start, start + (end - start) / 2)
                    else:
                        with SessionLocal() as db:
                            job = db.get(PiBackfillJob, job_id, with_for_update=True)
                            if (
                                job is None or job.status != "RUNNING" or job.lease_owner != LEASE_OWNER
                                or job.lease_expires_at is None or _as_utc(job.lease_expires_at) < _now()
                                or _job_cursor(job) != start
                            ):
                                return False
                            _skip_archive_error(job, start, end)
                            db.commit()
                            if job.status == "PARTIAL":
                                from app.services.cagg_refresh_service import enqueue_cagg_refresh
                                enqueue_cagg_refresh(job_id, tag_id, _as_utc(job.target_start), end)
                        logger.warning("backfill_window_skipped job_id=%s start=%s end=%s", job_id, start, end)
                        return True
                elif exc.code in TRANSIENT_PI_CODES:
                    retry_after = exc.details.get("retry_after") if isinstance(exc.details, dict) else None
                    _defer_job(job_id, exc.code, exc.safe_message, retry_after)
                    return False
                else:
                    _fail_job(job_id, f"{exc.code}: {exc.safe_message}")
                    logger.exception("backfill_window_failed job_id=%s", job_id)
                    return False
            except Exception as exc:
                _fail_job(job_id, str(exc)[:2000])
                logger.exception("backfill_window_failed job_id=%s", job_id)
                return False

            pi_ms = (perf_counter() - fetch_started) * 1000

            if split_window is None:
                # Check saturation on RAW count (before semi-open filtering).
                if max_count is not None and raw_count >= max_count:
                    if end - start > minimum_window:
                        split_window = (start, start + (end - start) / 2)
                    else:
                        _fail_job(job_id, "Resposta PI atingiu maxCount na janela minima.")
                        return False

            if split_window is None:
                db_started = perf_counter()
                # Phase C: short transaction: atomic conditional checkpoint validation, upsert + coverage.
                points = list({point.timestamp.astimezone(timezone.utc): point for point in points}.values())
                with SessionLocal() as db:
                    now = _now()
                    # 1. Validate ownership, lease validity and checkpoint BEFORE persisting.
                    # Conditional update requires exact match on lease_owner, active lease, and expected checkpoint_start.
                    target_job = db.get(PiBackfillJob, job_id)
                    if target_job is None:
                        return False
                    target_end = target_job.target_end
                    is_final = _as_utc(end) >= _as_utc(target_end)

                    claim_stmt = update(PiBackfillJob).where(
                        PiBackfillJob.id == job_id,
                        PiBackfillJob.status == "RUNNING",
                        PiBackfillJob.lease_owner == LEASE_OWNER,
                        or_(PiBackfillJob.lease_expires_at.is_(None), PiBackfillJob.lease_expires_at >= now),
                        or_(PiBackfillJob.checkpoint_start == start, PiBackfillJob.checkpoint_start.is_(None)),
                    ).values(
                        next_start=end,
                        checkpoint_start=end,
                        stage="READY" if is_final else case((PiBackfillJob.stage == "FOCUS", "FOCUS"), (PiBackfillJob.stage.in_(("PRIORITY", "RUN_NOW")), "PRIORITY"), else_="READY"),
                        status=case((_GAP_EXISTS, "PARTIAL"), else_="COMPLETED") if is_final else "PENDING",
                        consecutive_failures=0,
                        error_message=case((_GAP_EXISTS, PiBackfillJob.error_message), else_=None),
                        last_error_at=None,
                        next_attempt_at=None,
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                        updated_at=now,
                    ).execution_options(synchronize_session=False)
                    res = db.execute(claim_stmt)
                    if res.rowcount == 0:
                        db.rollback()
                        logger.warning(
                            "backfill_lease_lost_discarding_result job_id=%s start=%s end=%s",
                            job_id, start, end,
                        )
                        return False

                    # 2. Only persist points and coverage if lease and checkpoint validation succeeded
                    had_prior_coverage = bool(
                        CoverageService.get_coverage(db, tag_id, start, end, mode, interval_seconds)
                    )
                    _upsert_backfill_samples(db, tag_id, mode, points)
                    archived_timestamps = [
                        point.timestamp.astimezone(timezone.utc)
                        for point in points
                        if start <= point.timestamp.astimezone(timezone.utc) < end
                    ]
                    if (
                        target_job.round_name is None
                        and round_name == "ADMIN"
                        and max_count is not None
                        and had_prior_coverage
                    ):
                        delete_missing_recorded_samples(db, tag_id, start, end, archived_timestamps)
                    CoverageService.record_coverage(
                        db, tag_id, start, end, mode, interval_seconds,
                        status="COMPLETE" if archived_timestamps else "EMPTY_CONFIRMED",
                        pi_web_id=tag_web_id,
                    )
                    db.commit()
                    db_ms = (perf_counter() - db_started) * 1000
                    if max_count is not None:
                        _learn_recorded_window(tag_id, end - start, raw_count, max_count)
                    if is_final:
                        # Raw data is durable before a separate retryable task
                        # is created; no PI HTTP or refresh runs in this tx.
                        from app.services.cagg_refresh_service import enqueue_cagg_refresh
                        enqueue_cagg_refresh(job_id, tag_id, _as_utc(target_job.target_start), _as_utc(target_job.target_end))
                    logger.info(
                        "backfill_window_completed job_id=%s tag_id=%s round=%s start=%s end=%s points=%d final=%s pi_ms=%.1f db_ms=%.1f",
                        job_id, tag_id, round_name, start, end, len(points), is_final, pi_ms, db_ms,
                    )
                    return True
        except asyncio.CancelledError:
            try:
                _release_job_lease(job_id)
            except Exception:
                logger.exception("backfill_cancel_release_failed job_id=%s", job_id)
            raise
        except PiIntegrationError as exc:
            if exc.code == "PI_TIMEOUT" and end - start > minimum_window:
                split_window = (start, start + (end - start) / 2)
            elif exc.code in TRANSIENT_PI_CODES:
                retry_after = exc.details.get("retry_after") if isinstance(exc.details, dict) else None
                _defer_job(job_id, exc.code, exc.safe_message, retry_after)
                return False
            else:
                _fail_job(job_id, f"{exc.code}: {exc.safe_message}")
                logger.exception("backfill_window_failed job_id=%s", job_id)
                return False
        except Exception as exc:
            _fail_job(job_id, str(exc)[:2000])
            logger.exception("backfill_window_failed job_id=%s", job_id)
            return False
        finally:
            stop_heartbeat.set()
            heartbeat_task.cancel()
            with suppress(asyncio.CancelledError):
                await heartbeat_task

    if split_window is None:
        return False
    _release_job_lease(job_id)
    split_start, midpoint = split_window
    smaller_window = max(timedelta(minutes=15), midpoint - split_start)
    hint, _ = _recorded_window_hints.get(tag_id, (smaller_window, 0))
    _recorded_window_hints[tag_id] = (min(hint, smaller_window), 0)
    logger.info("backfill_window_split job_id=%s tag_id=%s start=%s end=%s depth=%s", job_id, tag_id, start, end, _split_depth)
    left = await backfill_tag_interval(
        tag_id, split_start, midpoint, t0, round_name, semaphore,
        mode=mode, interval_seconds=interval_seconds, job_id=job_id,
        max_count=max_count, _split_depth=_split_depth + 1,
    )
    if not left:
        return False
    return await backfill_tag_interval(
        tag_id, midpoint, end, t0, round_name, semaphore,
        mode=mode, interval_seconds=interval_seconds, job_id=job_id,
        max_count=max_count, _split_depth=_split_depth + 1,
    )


def _window_for_job(job: PiBackfillJob) -> timedelta:
    if job.mode != "RECORDED":
        raise ValueError(f"Modo de backfill legado não suportado: {job.mode}")
    initial, ceiling = _recorded_window_limits()
    hint, _ = _recorded_window_hints.get(job.tag_id, (initial, 0))
    return min(ceiling, hint)


def _active_job_ids(*, rounds: bool) -> list[int]:
    with SessionLocal() as db:
        round_filter = PiBackfillJob.round_name.in_(ROUND_NAMES) if rounds else PiBackfillJob.round_name.is_(None)
        return list(db.scalars(select(PiBackfillJob.id).where(
            round_filter,
            PiBackfillJob.mode == "RECORDED",
            PiBackfillJob.status.in_(("PENDING", "RUNNING")),
        ).order_by(PiBackfillJob.id)).all())


async def _resume_job_by_id(job_id: int, semaphore: asyncio.Semaphore, *, explicit: bool = False) -> bool:
    with SessionLocal() as db:
        job = db.get(PiBackfillJob, job_id, with_for_update=True)
        if job is None:
            logger.warning("backfill_resume_missing job_id=%s", job_id)
            return False
        if job.mode != "RECORDED" or job.interval_seconds is not None:
            logger.info("backfill_legacy_mode_ignored job_id=%s mode=%s interval_seconds=%s", job_id, job.mode, job.interval_seconds)
            return False
        if job.status in ("COMPLETED", "PARTIAL", "FAILED", "CANCELLED"):
            return True
        if job.status == "PAUSED" or (job.next_attempt_at is not None and _as_utc(job.next_attempt_at) > _now()):
            return False
        cursor = _job_cursor(job)
        target_end = _as_utc(job.target_end)
        if cursor >= target_end:
            job.status = "COMPLETED"
            job.stage = "READY"
            job.lease_owner = None
            job.lease_expires_at = None
            job.heartbeat_at = None
            db.commit()
            return True
        end = min(cursor + _window_for_job(job), target_end)
        snapshot = (
            job.tag_id,
            _as_utc(job.t0 or job.created_at) if (job.t0 or job.created_at) else _now(),
            job.round_name or "ADMIN",
            job.mode or "RECORDED",
            job.interval_seconds,
        )
    tag_id, t0, round_name, mode, interval_seconds = snapshot
    return await backfill_tag_interval(
        tag_id, cursor, end, t0, round_name, semaphore,
        mode=mode, interval_seconds=interval_seconds, job_id=job_id,
        max_count=settings.backfill_recorded_max_points,
        allow_legacy_running=explicit,
    )


async def _resume_job_to_completion(
    job_id: int,
    semaphore: asyncio.Semaphore,
    *,
    explicit: bool = False,
    focused: bool = False,
    max_span: timedelta | None = None,
) -> bool:
    """Process a single job across its windows until it finishes, defers, or reaches max_span."""
    advanced_any = False
    turn_start: datetime | None = None
    while True:
        retry_delay = 0.0
        with SessionLocal() as db:
            job = db.get(PiBackfillJob, job_id)
            if job is None or job.status not in ("PENDING", "RUNNING"):
                return advanced_any
            if focused and job.stage != "FOCUS":
                return advanced_any
            if job.next_attempt_at is not None:
                retry_delay = (_as_utc(job.next_attempt_at) - _now()).total_seconds()
            if turn_start is None:
                turn_start = _job_cursor(job)
        if retry_delay > 0:
            if not focused:
                return advanced_any
            await asyncio.sleep(min(retry_delay, 10))
            continue
        ok = await _resume_job_by_id(job_id, semaphore, explicit=explicit)
        if not ok:
            if focused:
                with SessionLocal() as db:
                    job = db.get(PiBackfillJob, job_id)
                    if (
                        job is not None and job.status == "PENDING" and job.stage == "FOCUS"
                        and job.next_attempt_at is not None
                        and _as_utc(job.next_attempt_at) > _now()
                    ):
                        continue
            break
        advanced_any = True
        with SessionLocal() as db:
            job = db.get(PiBackfillJob, job_id)
            if job is None or job.status in ("COMPLETED", "PARTIAL", "FAILED", "CANCELLED"):
                break
            if (
                not focused
                and max_span is not None
                and turn_start is not None
                and _job_cursor(job) - turn_start >= max_span
            ):
                break
    return advanced_any


async def _resume_jobs(job_ids: Iterable[int], *, explicit: bool = False) -> bool:
    ids = list(dict.fromkeys(job_ids))
    if not ids:
        return False
    semaphore = asyncio.Semaphore(max(1, settings.pi_query_concurrency))
    concurrency = max(1, min(settings.backfill_admin_concurrency, settings.pi_query_concurrency))
    processed = False
    while True:
        with SessionLocal() as db:
            active_ids = list(db.scalars(select(PiBackfillJob.id).where(
                PiBackfillJob.id.in_(ids),
                PiBackfillJob.mode == "RECORDED",
                PiBackfillJob.status.in_(("PENDING", "RUNNING")),
                or_(PiBackfillJob.next_attempt_at.is_(None), PiBackfillJob.next_attempt_at <= _now()),
            ).order_by(PiBackfillJob.id)).all())
        if not active_ids:
            return processed
        advanced = False
        for offset in range(0, len(active_ids), concurrency):
            results = await asyncio.gather(*(
                _resume_job_to_completion(item, semaphore, explicit=explicit)
                for item in active_ids[offset:offset + concurrency]
            ), return_exceptions=True)
            for r in results:
                if r is True:
                    advanced = True
            processed = True
        if not advanced:
            return processed


async def _resume_round_jobs() -> bool:
    """Resume persisted R1-R4 jobs independently of this process' T0."""
    with SessionLocal() as db:
        ids = list(db.scalars(select(PiBackfillJob.id).where(
            PiBackfillJob.round_name.in_(ROUND_NAMES),
            PiBackfillJob.mode == "RECORDED",
            PiBackfillJob.status == "PENDING",
            or_(PiBackfillJob.next_attempt_at.is_(None), PiBackfillJob.next_attempt_at <= _now()),
        ).order_by(PiBackfillJob.updated_at, PiBackfillJob.id)).all())
    return await _resume_jobs(ids)


async def run_immediate_backfill_loop() -> None:
    """Reserve one slot for starting manually requested recargas."""
    semaphore = asyncio.Semaphore(1)
    while True:
        with SessionLocal() as db:
            job_id = db.scalar(select(PiBackfillJob.id).where(
                PiBackfillJob.round_name.is_(None),
                PiBackfillJob.mode == "RECORDED",
                PiBackfillJob.status == "PENDING",
                PiBackfillJob.stage == "RUN_NOW",
                or_(PiBackfillJob.next_attempt_at.is_(None), PiBackfillJob.next_attempt_at <= _now()),
            ).order_by(PiBackfillJob.updated_at, PiBackfillJob.id).limit(1))
        if job_id is not None and await _resume_job_by_id(job_id, semaphore):
            continue
        await asyncio.sleep(1)


async def _run_admin_jobs() -> bool:
    concurrency = max(1, min(settings.backfill_admin_concurrency, settings.pi_query_concurrency))
    turn_span = timedelta(days=max(1, getattr(settings, "backfill_admin_turn_days", 7)))
    semaphore = asyncio.Semaphore(concurrency)
    processed = False
    active: dict[asyncio.Task[bool], int] = {}
    focused_task: asyncio.Task[bool] | None = None
    retry_after: dict[int, float] = {}
    next_lease_sweep = perf_counter() + LEASE_SWEEP_SECONDS
    try:
        while True:
            if perf_counter() >= next_lease_sweep:
                for job_id in _recover_expired_leases():
                    retry_after.pop(job_id, None)
                next_lease_sweep = perf_counter() + LEASE_SWEEP_SECONDS
            now = perf_counter()
            retry_after = {job_id: deadline for job_id, deadline in retry_after.items() if deadline > now}
            free = concurrency - len(active)
            if free:
                excluded = set(retry_after).union(active.values())
                with SessionLocal() as db:
                    eligible = select(PiBackfillJob.id).where(
                        PiBackfillJob.round_name.is_(None),
                        PiBackfillJob.mode == "RECORDED",
                        PiBackfillJob.interval_seconds.is_(None),
                        PiBackfillJob.status == "PENDING",
                        PiBackfillJob.id.not_in(excluded),
                        or_(PiBackfillJob.next_attempt_at.is_(None), PiBackfillJob.next_attempt_at <= _now()),
                    )
                    focused_id = None
                    if focused_task is None:
                        focused_id = db.scalar(eligible.where(PiBackfillJob.stage == "FOCUS").order_by(
                            PiBackfillJob.updated_at, PiBackfillJob.id,
                        ).limit(1))
                    if focused_id is not None:
                        focused_task = asyncio.create_task(_resume_job_to_completion(focused_id, semaphore, focused=True))
                        active[focused_task] = focused_id
                        free -= 1
                    ids = list(db.scalars(eligible.where(
                        PiBackfillJob.stage.not_in(("RUN_NOW", "FOCUS")),
                    ).order_by(
                        (PiBackfillJob.stage == "PRIORITY").desc(),
                        PiBackfillJob.updated_at, PiBackfillJob.id,
                    ).limit(free)).all()) if free else []
                for job_id in ids:
                    task = asyncio.create_task(_resume_job_to_completion(job_id, semaphore, max_span=turn_span))
                    active[task] = job_id
            if not active:
                return processed
            wake_at = min([next_lease_sweep, *retry_after.values()]) if free else next_lease_sweep
            done, _ = await asyncio.wait(
                active,
                timeout=max(0, wake_at - perf_counter()),
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in done:
                job_id = active.pop(task)
                if task is focused_task:
                    focused_task = None
                try:
                    advanced = task.result()
                except Exception:
                    logger.exception("backfill_admin_task_failed job_id=%s", job_id)
                    advanced = False
                if advanced:
                    processed = True
                else:
                    retry_after[job_id] = perf_counter() + 10
    finally:
        for task in active:
            task.cancel()
        if active:
            await asyncio.gather(*active, return_exceptions=True)


async def _run_round(tags: list[int], t0: datetime, round_name: str, days_from: int, days_to: int) -> None:
    now = _now()
    round_start = t0 - timedelta(days=days_from)
    round_end = min(t0 - timedelta(days=days_to), now)
    if round_start >= now or round_start >= round_end:
        return
    semaphore = asyncio.Semaphore(max(1, settings.pi_query_concurrency))

    async def process_tag(tag_id: int) -> None:
        with SessionLocal() as db:
            missing = CoverageService.get_missing_intervals(db, tag_id, round_start, round_end, "RECORDED")
        for start, end in missing:
            cursor = start
            while cursor < end and cursor < now:
                window_end = min(cursor + timedelta(days=settings.backfill_chunk_days), end, now)
                if window_end <= cursor:
                    break
                if not await backfill_tag_interval(tag_id, cursor, window_end, t0, round_name, semaphore):
                    return
                cursor = window_end

    await asyncio.gather(*(process_tag(tag_id) for tag_id in tags), return_exceptions=True)


async def run_backfill_loop(
    *,
    once: bool = False,
    admin_only: bool = False,
    job_ids: list[int] | None = None,
    stop_event: asyncio.Event | None = None,
) -> None:
    while True:
        if stop_event is not None and stop_event.is_set():
            break
        raw_lock_conn = None
        acquired = False
        try:
            t0 = _now()
            from app.database.session import engine
            if getattr(engine, "dialect", None) is not None and engine.dialect.name == "postgresql":
                try:
                    raw_lock_conn = engine.raw_connection()
                    cursor = raw_lock_conn.cursor()
                    cursor.execute("SELECT pg_try_advisory_lock(%s)", (LOCK_KEY,))
                    row = cursor.fetchone()
                    acquired = bool(row and row[0])
                    raw_lock_conn.commit()
                    if not acquired:
                        try:
                            raw_lock_conn.close()
                        except Exception:
                            pass
                        raw_lock_conn = None
                except Exception:
                    if raw_lock_conn is not None:
                        try:
                            if hasattr(raw_lock_conn, "invalidate"):
                                raw_lock_conn.invalidate()
                            else:
                                raw_lock_conn.close()
                        except Exception:
                            pass
                        raw_lock_conn = None
                    acquired = False
            else:
                acquired = True

            if acquired:
                _recover_expired_leases()
                _recover_legacy_running_jobs()
                if job_ids:
                    await _resume_jobs(job_ids, explicit=True)
                else:
                    admin_ids = _active_job_ids(rounds=False)
                    if admin_ids:
                        await _run_admin_jobs()
                    round_ids = [] if admin_only or admin_ids else _active_job_ids(rounds=True)
                    if round_ids:
                        await _resume_round_jobs()
                    auto_rounds = getattr(settings, "backfill_auto_rounds_enabled", False)
                    if not admin_only and auto_rounds and not admin_ids and not round_ids:
                        with SessionLocal() as sdb:
                            tags = list(sdb.scalars(select(PiTag.id).where(PiTag.active.is_(True)).order_by(PiTag.id)).all())
                        for round_name, days_from, days_to in BACKFILL_ROUNDS:
                            await _run_round(tags, t0, round_name, days_from, days_to)
                    elif admin_only or not auto_rounds:
                        logger.info("backfill_admin_cycle_completed")
                logger.info("backfill_run_completed t0=%s owner=%s", t0, LEASE_OWNER)
        except Exception:
            if once:
                raise
            logger.exception("backfill_run_failed")
        finally:
            if raw_lock_conn is not None:
                try:
                    cursor = raw_lock_conn.cursor()
                    cursor.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
                    raw_lock_conn.commit()
                except Exception:
                    pass
                finally:
                    try:
                        if hasattr(raw_lock_conn, "invalidate"):
                            try:
                                raw_lock_conn.close()
                            except Exception:
                                raw_lock_conn.invalidate()
                        else:
                            raw_lock_conn.close()
                    except Exception:
                        pass
        if once:
            return
        sleep_time = 60 if not acquired else 10
        if stop_event is not None:
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=sleep_time)
                break
            except asyncio.TimeoutError:
                pass
        else:
            await asyncio.sleep(sleep_time)
