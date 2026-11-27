"""Refresh rolling Process Conforme summaries without retaining analysis jobs."""
import asyncio
import re
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, text

from app.core.exceptions import HistoricalDataNotLoadedError
from app.core.logging import logger
from app.database.session import SessionLocal, engine
from app.models.cep_panel_snapshot import CepPanelSnapshot
from app.models.equipment import Equipment
from app.schemas.cep_analysis import CepAnalysisRequest
from app.services.cep_analysis_service import CepAnalysisService
from app.services.cep_plot_service import build_cep_plot
from app.services.cep_query_store import CepQueryStore
from app.services.query_registry import QueryRegistry

PRESETS = (8, 24, 72, 168, 720)
CYCLE_SECONDS = 900
COVERAGE_GRACE = timedelta(minutes=3)
RETRY_SECONDS = 30
LOCK_ID = 62151126


async def calculate_snapshot(equipment_id: int, hours: int, end: datetime) -> dict | None:
    from app.api.cep import prepare_analysis

    request = CepAnalysisRequest(
        equipment_id=equipment_id, start_time=end - timedelta(hours=hours), end_time=end,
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
        return db.execute(select(CepPanelSnapshot.equipment_id, CepPanelSnapshot.hours)
                          .join(Equipment, Equipment.id == CepPanelSnapshot.equipment_id)
                          .where(Equipment.active.is_(True))
                          .where((CepPanelSnapshot.calculated_at.is_(None)) | (CepPanelSnapshot.calculated_at < slot))
                          .order_by(CepPanelSnapshot.calculated_at.asc().nulls_first(), CepPanelSnapshot.hours)).all()


def replace_snapshot(equipment_id, hours, slot, payload):
    with SessionLocal() as db:
        row = db.get(CepPanelSnapshot, (equipment_id, hours))
        if row is None:
            return
        row.calculated_at = slot
        row.payload = payload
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
        jobs = HistoricalReloadService(db).queue_windows(sorted(windows), missing_only=True)
        for job in jobs:
            if job.round_name is None and job.status == "PENDING" and job.stage in {"PENDING", "READY"}:
                job.stage = "PRIORITY"
        db.commit()
        return len(jobs)


async def _refresh_due(slot, queued=None):
    queued = set() if queued is None else queued
    windows = set()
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

    pending = windows - queued
    if pending:
        count = await asyncio.to_thread(queue_missing_coverage, pending)
        queued.update(pending)
        logger.info("CEP snapshot coverage recovery queued: slot=%s jobs=%d", slot, count)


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
