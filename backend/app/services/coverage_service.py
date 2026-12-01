from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Optional, Tuple

from sqlalchemy import and_, select, text
from sqlalchemy.orm import Session

from app.models.postgres import PiIngestionCoverage

Interval = Tuple[datetime, datetime]
def _utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def normalize_mode(mode: str, interval_seconds: Optional[int] = None) -> tuple[str, Optional[int]]:
    normalized = (mode or "").upper()
    if normalized != "RECORDED":
        raise ValueError(f"A cobertura histórica aceita somente RECORDED, recebido: {mode}")
    if interval_seconds is not None:
        raise ValueError("Cobertura RECORDED não aceita interval_seconds")
    return "RECORDED", None

class CoverageService:
    @staticmethod
    def get_coverage(
        db: Session,
        tag_id: int,
        start: datetime,
        end: datetime,
        mode: str = "RECORDED",
        interval_seconds: Optional[int] = None,
    ) -> List[Interval]:
        """
        Retorna uma lista de intervalos contínuos (start, end) que já estão cobertos
        pela ingestão no banco de dados para a tag especificada.
        """
        if start >= end:
            return []
        mode, interval_seconds = normalize_mode(mode, interval_seconds)
        stmt = select(PiIngestionCoverage.range_start, PiIngestionCoverage.range_end).where(
            and_(
                PiIngestionCoverage.tag_id == tag_id,
                PiIngestionCoverage.mode == mode,
                PiIngestionCoverage.interval_seconds == interval_seconds,
                PiIngestionCoverage.status.in_(("COMPLETE", "EMPTY_CONFIRMED")),
                PiIngestionCoverage.range_end > start,
                PiIngestionCoverage.range_start < end,
            )
        ).order_by(PiIngestionCoverage.range_start.asc())

        coverages = db.execute(stmt).all()

        if not coverages:
            return []

        merged: List[Interval] = []
        for cov in coverages:
            current = (max(_utc(cov.range_start), _utc(start)), min(_utc(cov.range_end), _utc(end)))
            if current[0] >= current[1]:
                continue
            if merged and current[0] <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], current[1]))
            else:
                merged.append(current)
        return merged

    @staticmethod
    def get_missing_intervals(
        db: Session,
        tag_id: int,
        start: datetime,
        end: datetime,
        mode: str = "RECORDED",
        interval_seconds: Optional[int] = None,
    ) -> List[Interval]:
        """
        Calcula as lacunas (missing intervals) subtraindo a cobertura existente
        do intervalo solicitado [start, end].
        """
        covered = CoverageService.get_coverage(db, tag_id, start, end, mode, interval_seconds)

        if not covered:
            return [(start, end)]

        missing = []
        current_req = start

        for cov_start, cov_end in covered:
            if current_req < cov_start:
                missing.append((current_req, cov_start))
            current_req = max(current_req, cov_end)

        if current_req < end:
            missing.append((current_req, end))

        return missing

    @staticmethod
    def record_coverage(
        db: Session,
        tag_id: int,
        start: datetime,
        end: datetime,
        mode: str = "RECORDED",
        interval_seconds: Optional[int] = None,
        *,
        status: str = "COMPLETE",
        pi_web_id: Optional[str] = None,
    ) -> None:
        """
        Registra e consolida intervalos contínuos/sobrepostos na tabela de cobertura,
        atualizando o registro existente in-place sempre que possível.
        """
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        if end.tzinfo is None:
            end = end.replace(tzinfo=timezone.utc)
        if start >= end or status not in {"COMPLETE", "EMPTY_CONFIRMED"}:
            return
        mode, interval_seconds = normalize_mode(mode, interval_seconds)
        if db.bind is not None and db.bind.dialect.name == "postgresql":
            db.execute(text("SELECT pg_advisory_xact_lock(2147483000, :tag_id)"), {"tag_id": tag_id})
        adjacent = db.execute(
            select(PiIngestionCoverage).where(
                and_(
                    PiIngestionCoverage.tag_id == tag_id,
                    PiIngestionCoverage.mode == mode,
                    PiIngestionCoverage.interval_seconds == interval_seconds,
                    PiIngestionCoverage.status.in_(("COMPLETE", "EMPTY_CONFIRMED")),
                    PiIngestionCoverage.range_end >= start,
                    PiIngestionCoverage.range_start <= end,
                )
            ).order_by(PiIngestionCoverage.range_start.asc(), PiIngestionCoverage.id.asc()).with_for_update()
        ).scalars().all()
        merged_start = min([_utc(start), *(_utc(row.range_start) for row in adjacent)])
        merged_end = max([_utc(end), *(_utc(row.range_end) for row in adjacent)])
        merged_status = (
            "COMPLETE"
            if (status == "COMPLETE" or any(row.status == "COMPLETE" for row in adjacent))
            else "EMPTY_CONFIRMED"
        )
        merged_web_id = pi_web_id or next((row.pi_web_id for row in adjacent if row.pi_web_id), None)

        if len(adjacent) == 1:
            primary = adjacent[0]
            if (
                _utc(primary.range_start) == merged_start
                and _utc(primary.range_end) == merged_end
                and primary.status == merged_status
                and (not merged_web_id or primary.pi_web_id == merged_web_id)
            ):
                return
            primary.range_start = merged_start
            primary.range_end = merged_end
            primary.status = merged_status
            if merged_web_id:
                primary.pi_web_id = merged_web_id
            primary.updated_at = datetime.now(timezone.utc)
            db.flush()
            return

        if len(adjacent) > 1:
            primary = adjacent[0]
            primary.range_start = merged_start
            primary.range_end = merged_end
            primary.status = merged_status
            if merged_web_id:
                primary.pi_web_id = merged_web_id
            primary.updated_at = datetime.now(timezone.utc)
            for duplicate in adjacent[1:]:
                db.delete(duplicate)
            db.flush()
            return

        db.add(PiIngestionCoverage(
            tag_id=tag_id,
            range_start=merged_start,
            range_end=merged_end,
            mode=mode,
            interval_seconds=interval_seconds,
            status=merged_status,
            pi_web_id=merged_web_id,
        ))
        db.flush()
