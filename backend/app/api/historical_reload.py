from datetime import datetime, timezone
from typing import Iterable, Literal

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_db_session, require_admin, validate_csrf
from app.models.equipment import Equipment
from app.models.pi_tag import PiTag
from app.models.section import Section
from app.schemas.historical_reload import (
    HistoricalReloadBatchCancelRequest,
    HistoricalReloadCoverageResponse,
    HistoricalReloadJobResponse,
    HistoricalReloadRequest,
    HistoricalReloadSummaryResponse,
)
from app.services.historical_reload_service import HistoricalReloadService

router = APIRouter(
    prefix="/admin/historical-reloads",
    tags=["historical-reloads"],
    dependencies=[Depends(require_admin), Depends(validate_csrf)],
)


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _load_tag_metadata(db: Session, tag_ids: Iterable[int]) -> dict[int, dict]:
    ids = sorted({tid for tid in tag_ids if tid is not None})
    if not ids:
        return {}
    rows = db.execute(
        select(
            PiTag.id,
            PiTag.pi_tag_name,
            PiTag.display_name,
            PiTag.active,
            Equipment.name.label("equipment_name"),
            Equipment.code.label("equipment_code"),
            Section.name.label("section_name"),
        )
        .outerjoin(Equipment, Equipment.id == PiTag.equipment_id)
        .outerjoin(Section, Section.id == PiTag.section_id)
        .where(PiTag.id.in_(ids))
    ).mappings().all()
    return {
        int(row["id"]): {
            "tag_name": row["pi_tag_name"],
            "tag_display_name": row["display_name"],
            "tag_active": bool(row["active"]),
            "equipment_name": row["equipment_name"] or row["equipment_code"],
            "section_name": row["section_name"],
        }
        for row in rows
    }


def _job_response(job, meta: dict | None = None) -> HistoricalReloadJobResponse:
    if job.status == "COMPLETED":
        progress = 100.0
    else:
        cursor = job.checkpoint_start or job.next_start
        start_utc = _utc(job.target_start)
        end_utc = _utc(job.target_end)
        elapsed = 0 if not cursor else (_utc(cursor) - start_utc).total_seconds()
        duration = max(1, (end_utc - start_utc).total_seconds())
        progress = min(100.0, max(0.0, elapsed / duration * 100))
    tag_meta = meta or {}
    return HistoricalReloadJobResponse(
        id=job.id, tag_id=job.tag_id,
        mode="recorded", target_start=job.target_start,
        target_end=job.target_end, next_start=job.next_start, status=job.status,
        stage=job.stage, progress_percent=progress,
        attempts=job.attempts or 0, error_message=job.error_message,
        lease_owner=job.lease_owner, lease_expires_at=job.lease_expires_at,
        heartbeat_at=job.heartbeat_at, next_attempt_at=job.next_attempt_at,
        created_at=job.created_at, updated_at=job.updated_at,
        materialization_status=getattr(job, "materialization_status", "NOT_REQUESTED"),
        materialization_error=getattr(job, "materialization_error", None),
        tag_name=tag_meta.get("tag_name"),
        tag_display_name=tag_meta.get("tag_display_name"),
        tag_active=tag_meta.get("tag_active"),
        equipment_name=tag_meta.get("equipment_name"),
        section_name=tag_meta.get("section_name"),
    )


def _serialize_jobs(db: Session, jobs) -> list[HistoricalReloadJobResponse]:
    meta_by_tag = _load_tag_metadata(db, (job.tag_id for job in jobs))
    return [_job_response(job, meta_by_tag.get(job.tag_id)) for job in jobs]


@router.post("", response_model=list[HistoricalReloadJobResponse], status_code=status.HTTP_202_ACCEPTED)
def create_reload(payload: HistoricalReloadRequest, db: Session = Depends(get_db_session)):
    return _serialize_jobs(db, HistoricalReloadService(db).create(payload))


@router.get("", response_model=list[HistoricalReloadJobResponse])
def list_reloads(
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    status_filter: str | None = Query(None),
    db: Session = Depends(get_db_session),
):
    return _serialize_jobs(db, HistoricalReloadService(db).list(limit, offset=offset, status_filter=status_filter))


@router.get("/counts")
def reload_counts(db: Session = Depends(get_db_session)):
    return HistoricalReloadService(db).counts()


@router.get("/summary", response_model=HistoricalReloadSummaryResponse)
def reload_summary(db: Session = Depends(get_db_session)):
    return HistoricalReloadService(db).summary()


@router.delete("/terminal", status_code=status.HTTP_200_OK)
def clear_terminal_reloads(
    include_failed: bool = Query(False),
    include_paused: bool = Query(False),
    db: Session = Depends(get_db_session),
):
    """Clear only COMPLETED/CANCELLED (and optionally failed/paused) job rows, never samples or coverage."""
    return {"deleted": HistoricalReloadService(db).clear_terminal(include_failed=include_failed, include_paused=include_paused)}


@router.delete("/{job_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_reload(job_id: int, db: Session = Depends(get_db_session)):
    """Remove one finished reload record, preserving historical samples and coverage."""
    HistoricalReloadService(db).delete_terminal(job_id)


@router.post("/cancel-batch", response_model=list[HistoricalReloadJobResponse])
def cancel_batch(payload: HistoricalReloadBatchCancelRequest, db: Session = Depends(get_db_session)):
    return _serialize_jobs(db, HistoricalReloadService(db).cancel_many(payload.job_ids))


@router.post("/control/{action}", response_model=list[HistoricalReloadJobResponse])
def control_reloads(
    action: Literal["pause", "resume", "prioritize", "run-now", "retry", "focus"],
    payload: HistoricalReloadBatchCancelRequest,
    db: Session = Depends(get_db_session),
):
    return _serialize_jobs(db, HistoricalReloadService(db).control(payload.job_ids, action))


@router.get("/coverage/{tag_id}", response_model=HistoricalReloadCoverageResponse)
def reload_coverage(
    tag_id: int,
    start_time: datetime,
    end_time: datetime,
    mode: Literal["recorded"] = "recorded",
    db: Session = Depends(get_db_session),
):
    return HistoricalReloadService(db).coverage(tag_id, start_time, end_time, mode)


@router.get("/{job_id}", response_model=HistoricalReloadJobResponse)
def reload_status(job_id: int, db: Session = Depends(get_db_session)):
    job = HistoricalReloadService(db).get(job_id)
    return _job_response(job, _load_tag_metadata(db, [job.tag_id]).get(job.tag_id))


@router.post("/{job_id}/cancel", response_model=HistoricalReloadJobResponse)
def cancel_reload(job_id: int, db: Session = Depends(get_db_session)):
    job = HistoricalReloadService(db).cancel(job_id)
    return _job_response(job, _load_tag_metadata(db, [job.tag_id]).get(job.tag_id))
