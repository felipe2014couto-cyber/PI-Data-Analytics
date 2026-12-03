"""Refresh rolling Process Conforme summaries without retaining analysis jobs."""
import asyncio
from copy import deepcopy
import re
import uuid
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, select, text

from app.core.config import settings
from app.core.exceptions import HistoricalDataNotLoadedError
from app.core.logging import logger
from app.database.session import SessionLocal, engine
from app.models.cep_panel_snapshot import CepPanelShiftSnapshot, CepPanelSnapshot
from app.models.equipment import Equipment
from app.models.postgres import PiIngestionState
from app.schemas.cep_analysis import CepAnalysisRequest
from app.services.cep_analysis_service import CepAnalysisService
from app.services.cep_plot_service import build_cep_plot
from app.services.cep_query_store import CepQueryStore
from app.services.query_registry import QueryRegistry

PRESETS = (24, 168, 720)
SHIFTS = ("TM", "TT", "TN")
CYCLE_SECONDS = 900
PANEL_TIMEZONE = ZoneInfo("America/Sao_Paulo")
COVERAGE_GRACE = timedelta(minutes=3)
RETRY_SECONDS = 30
LOCK_ID = 62151126


async def calculate_snapshot(
    equipment_id: int, hours: int, end: datetime, start: datetime | None = None,
) -> dict | None:
    if start is None and hours >= 48:
        from app.services.cep_daily_rollup_service import calculate_incremental_snapshot

        return await calculate_incremental_snapshot(
            equipment_id, hours, end, session_factory=SessionLocal,
        )

    from app.api.cep import prepare_analysis

    request = CepAnalysisRequest(
        equipment_id=equipment_id, start_time=start or end - timedelta(hours=hours), end_time=end,
        use_registered_tag_limits=True,
    )

    def prepare():
        with SessionLocal() as db:
            return prepare_analysis(db, request)

    materialized, provider = await asyncio.to_thread(prepare)
    store, registry = CepQueryStore(), QueryRegistry()
    query_id = str(uuid.uuid4())
    entry = await store.register(
        query_id, request, len(materialized.variables),
        len(materialized.unique_tags) + len(materialized.variables) + 3,
    )
    entry.ready_event.set()
    await CepAnalysisService(provider).run_analysis(query_id, materialized, store, registry, panel_snapshot=True)
    entry = await store.get(query_id)
    if entry is None or entry.query_status != "completed" or entry.result is None:
        return None
    speed = next(iter(entry.variable_series.values()), None)
    if speed is not None:
        speed = await asyncio.to_thread(build_cep_plot, speed, request.start_time, request.end_time, 2000)
        speed = speed.model_dump(mode="json", exclude={"non_conforming_points", "plot_context_points"})
    return {"result": entry.result.model_dump(mode="json", exclude={"recorded_series"}), "speed": speed}


def is_speed(variable) -> bool:
    return bool(re.search(r"VELOCIDADE|^VEL$", variable.name, re.I)
                or re.search(r"(^|_)VEL(OCIDADE)?(_|$)", variable.code, re.I)
                or re.search(r"_VEL_PROC_", variable.reading_tag_name or "", re.I))


def due_snapshots(slot):
    with SessionLocal() as db:
        rows = db.execute(select(
            CepPanelSnapshot.equipment_id, CepPanelSnapshot.hours,
            CepPanelSnapshot.calculated_at,
        ).join(Equipment, Equipment.id == CepPanelSnapshot.equipment_id)
          .where(Equipment.active.is_(True))
          .where((CepPanelSnapshot.calculated_at.is_(None)) | (CepPanelSnapshot.calculated_at < slot))
          .order_by(CepPanelSnapshot.calculated_at.asc().nulls_first(), CepPanelSnapshot.hours)).all()

    # A 30-day CEP run is substantially more expensive than the shorter
    # presets. Re-running these long windows every 15 minutes can keep the API
    # process under sustained CPU/memory pressure and delay ingestion workers.
    # Refresh 7 days on each hour and 30 days at 23:15 Sao Paulo time to avoid
    # starting both long windows together; shorter presets retain the normal
    # 15-minute cadence.
    local_slot = slot.astimezone(PANEL_TIMEZONE)
    is_long_window_slot = local_slot.hour == 23 and local_slot.minute == 15
    is_week_window_slot = local_slot.minute == 0
    return [
        (equipment_id, hours)
        for equipment_id, hours, calculated_at in rows
        if (hours != 168 or is_week_window_slot)
        and (hours != 720 or is_long_window_slot)
    ]


def active_shift_period(slot: datetime) -> tuple[str, datetime]:
    """Return the production shift and its local start, represented in UTC."""
    local = slot.astimezone(PANEL_TIMEZONE)
    if 7 <= local.hour < 15:
        code, start_hour, start_day = "TM", 7, local.date()
    elif 15 <= local.hour < 23:
        code, start_hour, start_day = "TT", 15, local.date()
    else:
        code, start_hour = "TN", 23
        start_day = local.date() if local.hour >= 23 else (local - timedelta(days=1)).date()
    start_local = datetime.combine(start_day, datetime.min.time(), tzinfo=PANEL_TIMEZONE).replace(hour=start_hour)
    return code, start_local.astimezone(UTC)


def due_shift_snapshots(slot: datetime):
    shift_code, start = active_shift_period(slot)
    if slot <= start:
        return []
    with SessionLocal() as db:
        rows = db.execute(select(CepPanelShiftSnapshot.equipment_id, CepPanelShiftSnapshot.calculated_at)
            .join(Equipment, Equipment.id == CepPanelShiftSnapshot.equipment_id)
            .where(Equipment.active.is_(True), CepPanelShiftSnapshot.shift_code == shift_code)
            .where((CepPanelShiftSnapshot.calculated_at.is_(None)) | (CepPanelShiftSnapshot.calculated_at < slot))
            .order_by(CepPanelShiftSnapshot.calculated_at.asc().nulls_first())).all()
    return [(equipment_id, shift_code, start) for equipment_id, _ in rows]


def split_snapshot_payload(payload: dict) -> tuple[dict, dict[str, list]]:
    """Separate multi-segment capability lists from the initial snapshot payload."""
    result = payload.get("result") if isinstance(payload, dict) else None
    variables = result.get("variables") if isinstance(result, dict) else None
    if not isinstance(variables, list):
        return payload, {}

    slim = deepcopy(payload)
    segments_map: dict[str, list] = {}
    for var in slim["result"]["variables"]:
        if not isinstance(var, dict):
            continue
        metrics = var.get("specification_metrics")
        if not isinstance(metrics, dict):
            continue
        segments = metrics.get("capability_segments")
        if not isinstance(segments, list):
            continue
        count = len(segments)
        metrics["capability_segments_count"] = count
        if count > 1:
            var_id = var.get("variable_id")
            if var_id is not None:
                segments_map[str(var_id)] = segments
            metrics["capability_segments"] = []
    return slim, segments_map


def _apply_snapshot_payload(row, slot, payload) -> None:
    slim, segments_map = split_snapshot_payload(payload)
    row.calculated_at = slot
    row.payload = slim
    row.segments_payload = segments_map


def replace_snapshot(equipment_id, hours, slot, payload):
    with SessionLocal() as db:
        row = db.get(CepPanelSnapshot, (equipment_id, hours))
        if row is None:
            return
        _apply_snapshot_payload(row, slot, payload)
        db.commit()


def replace_shift_snapshot(equipment_id, shift_code, slot, payload):
    with SessionLocal() as db:
        row = db.get(CepPanelShiftSnapshot, (equipment_id, shift_code))
        if row is None:
            return
        _apply_snapshot_payload(row, slot, payload)
        db.commit()


async def refresh_cycle(slot, queued):
    if engine.dialect.name != "postgresql":
        await _refresh_due(slot, queued)
        return
    # Hold a session lock across the cycle without keeping a transaction open.
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        if not connection.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": LOCK_ID}):
            return
        try:
            await _refresh_due(slot, queued)
        finally:
            try:
                connection.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": LOCK_ID})
            except Exception:
                connection.invalidate()
                raise


def queue_missing_coverage(windows):
    from app.services.historical_reload_service import HistoricalReloadService

    with SessionLocal() as db:
        latest_success = db.scalar(select(func.max(PiIngestionState.last_success_at)))
        if latest_success is None:
            return None
        if latest_success.tzinfo is None:
            latest_success = latest_success.replace(tzinfo=UTC)
        if datetime.now(UTC) - latest_success > timedelta(seconds=settings.ingestion_freshness_tolerance_seconds):
            return None
        jobs = HistoricalReloadService(db).queue_windows(sorted(windows), missing_only=True, one_gap_per_tag=True)
        for job in jobs:
            if job.round_name is None and job.status == "PENDING" and job.stage in {"PENDING", "READY"}:
                job.stage = "PRIORITY"
        db.commit()
        return len(jobs)


async def _refresh_due(slot, queued=None):
    queued = set() if queued is None else queued
    windows = set()
    for equipment_id, shift_code, start in await asyncio.to_thread(due_shift_snapshots, slot):
        try:
            payload = await calculate_snapshot(equipment_id, 0, slot, start=start)
            if payload is not None:
                await asyncio.to_thread(replace_shift_snapshot, equipment_id, shift_code, slot, payload)
            else:
                logger.warning("CEP shift snapshot not completed: equipment=%s shift=%s", equipment_id, shift_code)
        except HistoricalDataNotLoadedError as exc:
            logger.info("CEP shift snapshot waiting for history: equipment=%s shift=%s slot=%s", equipment_id, shift_code, slot)
            if datetime.now(UTC) < slot + COVERAGE_GRACE:
                continue
            for tag in exc.details["affected_tags"]:
                tag_id = tag.get("coverage_tag_id")
                if tag_id is not None:
                    windows.update((tag_id, datetime.fromisoformat(interval["start"]), datetime.fromisoformat(interval["end"]))
                        for interval in tag["intervals"])
        except Exception:
            logger.exception("CEP shift snapshot failed: equipment=%s shift=%s", equipment_id, shift_code)

    for equipment_id, hours in await asyncio.to_thread(due_snapshots, slot):
        try:
            payload = await calculate_snapshot(equipment_id, hours, slot)
            if payload is not None:
                await asyncio.to_thread(replace_snapshot, equipment_id, hours, slot, payload)
            else:
                logger.warning("CEP snapshot not completed: equipment=%s hours=%s", equipment_id, hours)
        except HistoricalDataNotLoadedError as exc:
            logger.info("CEP snapshot waiting for history: equipment=%s hours=%s slot=%s", equipment_id, hours, slot)
            if datetime.now(UTC) < slot + COVERAGE_GRACE:
                continue
            for tag in exc.details["affected_tags"]:
                tag_id = tag.get("coverage_tag_id")
                if tag_id is not None:
                    windows.update(
                        (tag_id, datetime.fromisoformat(interval["start"]), datetime.fromisoformat(interval["end"]))
                        for interval in tag["intervals"]
                    )
        except Exception:
            logger.exception("CEP snapshot failed: equipment=%s hours=%s", equipment_id, hours)

    if windows and not queued:
        count = await asyncio.to_thread(queue_missing_coverage, windows)
        if count is None:
            logger.info("CEP snapshot recovery waiting for fresh PI ingestion: slot=%s", slot)
        else:
            # Only schedule once per reference. The next reference rechecks coverage.
            queued.update(windows)
            logger.info("CEP snapshot coverage recovery queued: slot=%s jobs=%d", slot, count)

    try:
        from app.services.cep_daily_rollup_service import prune_expired_daily_rollups

        await asyncio.to_thread(prune_expired_daily_rollups, session_factory=SessionLocal)
    except Exception:
        logger.exception("CEP daily rollup retention prune failed")


async def run_cep_panel_scheduler():
    previous_slot = None
    queued = set()
    while True:
        now = int(datetime.now(UTC).timestamp())
        slot = datetime.fromtimestamp(now - now % CYCLE_SECONDS, UTC)
        if slot != previous_slot:
            queued.clear()
            previous_slot = slot
        try:
            await refresh_cycle(slot, queued)
        except Exception:
            logger.exception("CEP panel refresh cycle failed")
        now = datetime.now(UTC).timestamp()
        # Retry the same reference while it is current, and wake for each quarter hour.
        await asyncio.sleep(min(RETRY_SECONDS, CYCLE_SECONDS - now % CYCLE_SECONDS))
