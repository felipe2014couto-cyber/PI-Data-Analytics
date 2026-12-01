from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone

from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session

from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.models.cep_variable import CepVariable
from app.models.equipment import Equipment
from app.models.section import Section
from app.models.pi_tag import PiTag
from app.models.postgres import BACKFILL_GAP_PREFIX, PiBackfillJob, PiIngestionCoverage
from app.models.cep_variable_tag_dependency import CepVariableTagDependency
from app.schemas.historical_reload import HistoricalReloadRequest
from app.services.coverage_service import CoverageService


def _one_year_later(value: datetime) -> datetime:
    try:
        return value.replace(year=value.year + 1)
    except ValueError:
        return value.replace(year=value.year + 1, month=2, day=28)


class HistoricalReloadService:
    def __init__(self, db: Session) -> None:
        self.db = db

    @staticmethod
    def validate_period(start: datetime, end: datetime) -> None:
        if start.tzinfo is None or end.tzinfo is None:
            raise ValidationError("As datas devem possuir timezone explícito.")
        if start >= end:
            raise ValidationError("O início deve ser anterior ao fim.")
        now = datetime.now(timezone.utc)
        if start > now + timedelta(minutes=1):
            raise ValidationError("A data inicial não pode ser no futuro.")
        if end > now + timedelta(minutes=1):
            raise ValidationError("A data final não pode ser no futuro.")
        if end > _one_year_later(start):
            raise ValidationError(
                "A recarga não pode exceder um ano civil.",
                details={"max_end": _one_year_later(start).isoformat()},
            )

    def _tags(self, payload: HistoricalReloadRequest) -> list[PiTag]:
        if payload.tag_id:
            tag = self.db.get(PiTag, payload.tag_id)
            if tag is None or not tag.active:
                raise NotFoundError("Tag ativa não encontrada.", details={"tag_id": payload.tag_id})
            result_tags = [tag]
            for limit_id in (tag.lower_limit_tag_id, tag.upper_limit_tag_id):
                if limit_id:
                    limit_tag = self.db.get(PiTag, limit_id)
                    if limit_tag is not None and limit_tag.active and limit_tag not in result_tags:
                        result_tags.append(limit_tag)
            # Older catalogs can have names populated without foreign keys.
            # Resolve those names too so reloading a PV also loads its limits.
            names = [name.strip() for name in (tag.lower_limit_tag, tag.upper_limit_tag) if name and name.strip()]
            result_tags.extend(self.db.scalars(select(PiTag).where(
                PiTag.pi_server == tag.pi_server,
                PiTag.pi_tag_name.in_(names),
                PiTag.active.is_(True),
            )).all())
            return list({item.id: item for item in result_tags}.values())
        if payload.section_id:
            section = self.db.get(Section, payload.section_id)
            if section is None or not section.active:
                raise NotFoundError("Zona/Seção ativa não encontrada.", details={"section_id": payload.section_id})
            tags = list(self.db.scalars(
                select(PiTag).where(PiTag.section_id == payload.section_id, PiTag.active.is_(True)).order_by(PiTag.id)
            ).all())
            extra_ids: set[int] = {
                tid for tid in (
                    section.width_tag_id,
                    section.um_tag_id,
                    section.thickness_tag_id,
                    section.steel_type_tag_id,
                    getattr(section, "cep_operating_tag_id", None),
                    getattr(section.equipment, "cep_operating_tag_id", None) if section.equipment is not None else None,
                    *(sat.pi_tag_id for sat in (section.analysis_tags or [])),
                )
                if tid
            }
            for tag in list(tags):
                for lid in (tag.lower_limit_tag_id, tag.upper_limit_tag_id):
                    if lid:
                        extra_ids.add(lid)
            if extra_ids:
                tags.extend(self.db.scalars(
                    select(PiTag).where(PiTag.id.in_(extra_ids), PiTag.active.is_(True)).order_by(PiTag.id)
                ).all())
            limit_names = [
                name.strip()
                for tag in list(tags)
                for name in (tag.lower_limit_tag, tag.upper_limit_tag)
                if name and name.strip()
            ]
            if limit_names:
                servers = {tag.pi_server for tag in tags if tag.pi_server}
                tags.extend(self.db.scalars(
                    select(PiTag).where(
                        PiTag.pi_server.in_(servers),
                        PiTag.pi_tag_name.in_(limit_names),
                        PiTag.active.is_(True),
                    ).order_by(PiTag.id)
                ).all())
            deduped = list({item.id: item for item in tags}.values())
            if not deduped:
                raise NotFoundError("Nenhuma tag ativa encontrada para esta zona/seção.", details={"section_id": payload.section_id})
            return deduped
        if payload.equipment_id:
            equipment = self.db.get(Equipment, payload.equipment_id)
            if equipment is None or not equipment.active:
                raise NotFoundError("Equipamento ativo não encontrado.", details={"equipment_id": payload.equipment_id})
            tags = list(self.db.scalars(
                select(PiTag).where(PiTag.equipment_id == payload.equipment_id, PiTag.active.is_(True)).order_by(PiTag.id)
            ).all())
            if not tags:
                raise NotFoundError("Nenhuma tag ativa encontrada para este equipamento.", details={"equipment_id": payload.equipment_id})
            return tags
        if payload.variable_id:
            variable = self.db.get(CepVariable, payload.variable_id)
            if variable is None or not variable.active:
                raise NotFoundError("Variável CEP ativa não encontrada.", details={"variable_id": payload.variable_id})
            ids = {variable.reading_tag_id, variable.lower_limit_tag_id, variable.upper_limit_tag_id, variable.target_tag_id}
            ids.update(self.db.scalars(select(CepVariableTagDependency.tag_id).where(
                CepVariableTagDependency.variable_id == variable.id,
                CepVariableTagDependency.status == "RESOLVED",
                CepVariableTagDependency.tag_id.is_not(None),
            )).all())
            tags = [tag for tag in self.db.scalars(select(PiTag).where(PiTag.id.in_([item for item in ids if item]))).all() if tag.active]
            # CEP variables may keep lower/upper limits grouped on the reading
            # tag instead of using dedicated foreign keys.
            if variable.reading_tag is not None:
                names = [variable.reading_tag.lower_limit_tag, variable.reading_tag.upper_limit_tag]
                grouped = self.db.scalars(select(PiTag).where(
                    PiTag.pi_server == variable.reading_tag.pi_server,
                    PiTag.pi_tag_name.in_([name for name in names if name]),
                    PiTag.active.is_(True),
                )).all()
                tags.extend(grouped)
            return list({tag.id: tag for tag in tags}.values())
        return list(self.db.scalars(select(PiTag).where(PiTag.active.is_(True)).order_by(PiTag.id)).all())

    def create(self, payload: HistoricalReloadRequest) -> list[PiBackfillJob]:
        self.validate_period(payload.start_time, payload.end_time)
        if payload.mode != "recorded":
            raise ValidationError("A recarga histórica aceita somente RECORDED.")
        jobs = self.queue_windows(
            [(tag.id, payload.start_time, payload.end_time) for tag in self._tags(payload)],
            missing_only=payload.missing_only,
        )
        self.db.commit()
        for job in jobs:
            self.db.refresh(job)
        return jobs

    def queue_windows(
        self, requests: list[tuple[int, datetime, datetime]], *, missing_only: bool,
        one_gap_per_tag: bool = False,
    ) -> list[PiBackfillJob]:
        """Stage reload jobs in the caller's transaction."""
        mode, seconds = "RECORDED", None
        jobs: list[PiBackfillJob] = []
        if one_gap_per_tag:
            # Several dashboard periods can report the same gaps.
            bounds: dict[int, tuple[datetime, datetime]] = {}
            for tag_id, start, end in requests:
                left, right = bounds.get(tag_id, (start, end))
                bounds[tag_id] = min(left, start), max(right, end)
            requests = [(tag_id, start, end) for tag_id, (start, end) in bounds.items()]
        touched_tags: set[int] = set()
        for tag_id, start, end in sorted(requests):
            if tag_id in touched_tags:
                self.db.flush()
            touched_tags.add(tag_id)
            if self.db.bind is not None and self.db.bind.dialect.name == "postgresql":
                self.db.execute(text("SELECT pg_advisory_xact_lock(2147483001, :tag_id)"), {"tag_id": tag_id})
            active_jobs = select(PiBackfillJob).where(
                PiBackfillJob.tag_id == tag_id,
                PiBackfillJob.mode == mode,
                PiBackfillJob.interval_seconds == seconds,
                PiBackfillJob.status.in_(("PENDING", "RUNNING", "PAUSED")),
            )
            windows = [(start, end, "PENDING")]
            if missing_only:
                gaps = CoverageService.get_missing_intervals(self.db, tag_id, start, end, mode, seconds)
                recent_start = end - timedelta(days=1)
                scheduled_recent = scheduled_older = False
                scheduled = self.db.scalars(active_jobs.where(
                    PiBackfillJob.target_start < end, PiBackfillJob.target_end > start,
                    PiBackfillJob.status != "PAUSED",
                ).order_by(PiBackfillJob.id)).all()
                for existing in scheduled:
                    cursor = existing.checkpoint_start or existing.next_start or existing.target_start
                    left, right = (value.replace(tzinfo=UTC) if value.tzinfo is None else value
                                   for value in (cursor, existing.target_end))
                    if left >= right:
                        continue
                    overlaps = [(max(a, left), min(b, right)) for a, b in gaps if a < right and b > left]
                    if not overlaps:
                        continue
                    if one_gap_per_tag:
                        scheduled_recent |= any(b > recent_start for _, b in overlaps)
                        scheduled_older |= any(a < recent_start for a, _ in overlaps)
                    if not one_gap_per_tag:
                        jobs.append(existing)
                    gaps = [piece for a, b in gaps
                            for piece in ((a, min(b, left)), (max(a, right), b))
                            if piece[0] < piece[1]]

                # Keep one recovery in flight for each portion of the period.
                # A rising reference must not add a job every quarter hour
                # while the same tag's existing recovery is still pending.
                windows = []
                if not scheduled_recent:
                    windows.extend((max(a, recent_start), b, "PRIORITY") for a, b in gaps if b > recent_start)
                if not scheduled_older:
                    windows.extend((a, min(b, recent_start), "PENDING") for a, b in gaps if a < recent_start)

            if one_gap_per_tag:
                windows = windows[:1]
            for left, right, stage in windows:
                duplicate = self.db.scalar(active_jobs.where(
                    PiBackfillJob.target_start == left, PiBackfillJob.target_end == right,
                ).order_by(PiBackfillJob.id).limit(1))
                if duplicate is not None:
                    if not one_gap_per_tag:
                        jobs.append(duplicate)
                    continue
                job = PiBackfillJob(
                    tag_id=tag_id, mode=mode, interval_seconds=seconds,
                    target_start=left, target_end=right, next_start=left, checkpoint_start=left,
                    stage=stage, status="PENDING",
                )
                self.db.add(job)
                jobs.append(job)
        return jobs

    def list(self, limit: int = 100, *, offset: int = 0, status_filter: str | None = None) -> list[PiBackfillJob]:
        stmt = select(PiBackfillJob).where(PiBackfillJob.round_name.is_(None))
        if status_filter:
            normalized = status_filter.strip().lower()
            status_groups = {
                "active": ("PENDING", "RUNNING"),
                "paused": ("PAUSED",),
                "failed": ("FAILED", "PARTIAL"),
                "completed": ("COMPLETED", "CANCELLED"),
            }
            if normalized in status_groups:
                stmt = stmt.where(PiBackfillJob.status.in_(status_groups[normalized]))
            elif normalized != "all":
                stmt = stmt.where(PiBackfillJob.status == status_filter.strip().upper())
        return list(
            self.db.scalars(
                stmt.order_by(PiBackfillJob.id.desc())
                .offset(offset)
                .limit(limit)
            ).all()
        )

    def counts(self) -> dict[str, object]:
        rows = self.db.execute(
            select(PiBackfillJob.status, func.count())
            .where(PiBackfillJob.round_name.is_(None))
            .group_by(PiBackfillJob.status)
        ).all()
        by_status = {str(status_name): int(count) for status_name, count in rows}
        return {
            "total": sum(by_status.values()),
            "active": by_status.get("PENDING", 0) + by_status.get("RUNNING", 0),
            "paused": by_status.get("PAUSED", 0),
            "failed": by_status.get("FAILED", 0) + by_status.get("PARTIAL", 0),
            "completed": by_status.get("COMPLETED", 0) + by_status.get("CANCELLED", 0),
            "by_status": by_status,
        }

    def get(self, job_id: int) -> PiBackfillJob:
        job = self.db.get(PiBackfillJob, job_id)
        if job is None:
            raise NotFoundError("Job de recarga não encontrado.", details={"job_id": job_id})
        return job

    def control(self, job_ids: list[int], action: str) -> list[PiBackfillJob]:
        jobs = list(self.db.scalars(select(PiBackfillJob).where(
            PiBackfillJob.id.in_(job_ids), PiBackfillJob.round_name.is_(None),
        ).order_by(PiBackfillJob.id).with_for_update()).all())
        changed = []
        for job in jobs:
            if action == "retry" and job.status == "FAILED":
                job.status = "PENDING"
                job.stage = "PENDING"
                if not (job.error_message or "").startswith(BACKFILL_GAP_PREFIX):
                    job.error_message = None
                job.consecutive_failures = 0
                job.last_error_at = None
                job.next_attempt_at = None
                job.lease_owner = None
                job.lease_expires_at = None
                job.heartbeat_at = None
            elif action == "run-now" and job.status in ("PENDING", "PAUSED"):
                job.status = "PENDING"
                job.stage = "RUN_NOW"
            elif action == "focus" and job.status in ("PENDING", "RUNNING"):
                job.stage = "FOCUS"
            elif action == "prioritize" and job.status in ("PENDING", "RUNNING"):
                job.stage = "PRIORITY"
            elif action == "pause" and job.status in ("PENDING", "RUNNING"):
                job.status = "PAUSED"
                job.stage = "PAUSED"
                job.lease_owner = None
                job.lease_expires_at = None
                job.heartbeat_at = None
            elif action == "resume" and job.status == "PAUSED":
                job.status = "PENDING"
                job.stage = "PENDING"
            else:
                continue
            changed.append(job)
        if not changed:
            raise ConflictError("Nenhuma recarga está disponível para esta ação.")
        self.db.commit()
        return changed

    def cancel(self, job_id: int) -> PiBackfillJob:
        job = self.get(job_id)
        if job.status in ("COMPLETED", "FAILED", "CANCELLED"):
            raise ConflictError("O job já terminou e não pode ser cancelado.")
        job.status = "CANCELLED"
        job.stage = "CANCELLED"
        job.lease_owner = None
        job.lease_expires_at = None
        job.heartbeat_at = None
        job.next_attempt_at = None
        self.db.commit()
        self.db.refresh(job)
        return job

    def cancel_many(self, job_ids: list[int]) -> list[PiBackfillJob]:
        jobs = list(self.db.scalars(select(PiBackfillJob).where(PiBackfillJob.id.in_(job_ids))).all())
        for job in jobs:
            if job.status in ("PENDING", "RUNNING", "PAUSED"):
                job.status = "CANCELLED"
                job.stage = "CANCELLED"
                job.lease_owner = None
                job.lease_expires_at = None
                job.heartbeat_at = None
                job.next_attempt_at = None
        self.db.commit()
        for job in jobs:
            self.db.refresh(job)
        return jobs

    def clear_terminal(self, *, include_failed: bool = False, include_paused: bool = False) -> int:
        """Remove finished (and optionally failed/paused) job records; samples and coverage are untouched."""
        statuses = ["COMPLETED", "CANCELLED"]
        if include_failed:
            statuses.extend(["FAILED", "PARTIAL"])
        if include_paused:
            statuses.append("PAUSED")
        result = self.db.execute(
            delete(PiBackfillJob).where(PiBackfillJob.status.in_(statuses))
        )
        self.db.commit()
        return int(result.rowcount or 0)

    def delete_terminal(self, job_id: int) -> None:
        """Remove one finished reload record without touching samples or coverage."""
        job = self.get(job_id)
        if job.status in ("PENDING", "RUNNING", "PAUSED"):
            raise ConflictError("Uma recarga ativa não pode ser removida.")
        self.db.delete(job)
        self.db.commit()

    def coverage(self, tag_id: int, start: datetime, end: datetime, mode: str, interval: str | None = None) -> dict:
        self.validate_period(start, end)
        if mode.lower() != "recorded":
            raise ValidationError("A cobertura histórica aceita somente RECORDED.")
        normalized, seconds = "RECORDED", None
        tag = self.db.get(PiTag, tag_id)
        if tag is None:
            raise NotFoundError("Tag não encontrada.", details={"tag_id": tag_id})
        covered = CoverageService.get_coverage(self.db, tag_id, start, end, normalized, seconds)
        missing = CoverageService.get_missing_intervals(self.db, tag_id, start, end, normalized, seconds)
        encode = lambda rows: [{"start": a.isoformat(), "end": b.isoformat()} for a, b in rows]
        return {"tag_id": tag_id, "mode": "recorded", "complete": not missing, "covered": encode(covered), "missing": encode(missing)}

    def summary(self) -> dict:
        active = list(self.db.scalars(select(PiTag).where(PiTag.active.is_(True))).all())
        tag_ids = [tag.id for tag in active]
        tags_with_data = set(self.db.scalars(select(PiIngestionCoverage.tag_id).where(PiIngestionCoverage.tag_id.in_(tag_ids), PiIngestionCoverage.status == "COMPLETE")).all()) if tag_ids else set()
        partial = set(self.db.scalars(select(PiIngestionCoverage.tag_id).where(PiIngestionCoverage.tag_id.in_(tag_ids), PiIngestionCoverage.status != "COMPLETE")).all()) if tag_ids else set()
        modes = [dict(row) for row in self.db.execute(
            select(PiIngestionCoverage.mode, PiIngestionCoverage.interval_seconds, func.count().label("ranges"))
            .where(PiIngestionCoverage.mode == "RECORDED")
            .group_by(PiIngestionCoverage.mode, PiIngestionCoverage.interval_seconds)
        ).mappings().all()]
        return {"total_active_tags": len(active), "tags_with_data": len(tags_with_data), "tags_without_data": len(set(tag_ids) - tags_with_data), "partial_tags": len(partial), "modes": modes}
