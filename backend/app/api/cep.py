"""CEP analysis endpoints.

Provides three endpoints for asynchronous CEP analysis:
- POST /api/cep/analyze — start analysis (returns 202)
- GET /api/cep/analyze/{query_id} — get status/result
- POST /api/cep/analyze/{query_id}/cancel — cancel operation
"""
from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Request, Query
from fastapi.responses import JSONResponse
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.api.deps import get_db_session, get_query_registry_dep
from app.core.config import settings
from app.core.exceptions import (
    ConflictError,
    HistoricalDataNotLoadedError,
    NotFoundError,
    TimeRangeInvalidError,
    ValidationError,
)
from app.database.session import SessionLocal
from app.models.cep_variable import CepVariable
from app.models.cep_variable_tag_dependency import CepVariableTagDependency
from app.models.equipment import Equipment
from app.models.section import Section
from app.models.pi_tag import PiTag
from app.schemas.cep_analysis import (
    CepAnalysisAccepted,
    CepAnalysisRequest,
    CepQueryCancelled,
    CepQueryPending,
    CepQueryResponse,
    CepQueryRunning,
    MaterializedAnalysisData,
    MaterializedTag,
    MaterializedVariable,
    CepVariableSeries,
    CepCursorPoint,
)
from app.schemas.common import ErrorResponse
from app.services.cep_analysis_service import CepAnalysisService
from app.services.cep_query_store import (
    CancelResult,
    CepQueryStore,
    get_cep_query_store,
)
from app.services.query_registry import QueryRegistry
from app.services.coverage_service import CoverageService
from app.services.timescale_cep_provider import TimescaleCepProvider
from app.services.cep_cursor_service import cursor_um_state

logger = logging.getLogger("pi_analytics_data.api.cep")

router = APIRouter(prefix="/cep", tags=["cep"])


async def _get_valid_entry(query_id: str, store: CepQueryStore, registry: QueryRegistry):
    entry = await store.get_or_remove_expired(query_id)
    if entry is None:
        raise NotFoundError("Análise não encontrada ou expirada.")
    if entry.query_status in ("pending", "running"):
        timed_out_entry = await store.apply_timeout(query_id)
        if timed_out_entry is not None:
            await registry.cancel(query_id)
            return timed_out_entry
    return entry


def _analysis_phase(entry) -> str:
    tags = max(0, entry.total_work_units - 2 * entry.total_variables - 3 - int(bool(entry.request and entry.request.include_recorded)))
    units = entry.completed_work_units
    if units < 1:
        return "preparing"
    if units <= 1 + tags:
        return "loading"
    if entry.completed_variables < entry.total_variables:
        return "calculating"
    if units < entry.total_work_units - 1:
        return "building_series"
    return "saving"


def _validate_timezone(dt: datetime, field_name: str) -> None:
    """Reject naive timestamps."""
    if dt.tzinfo is None:
        raise ValidationError(
            f"O campo '{field_name}' deve possuir timezone explícito (Z ou offset).",
            details={"field": field_name},
        )


def _validate_period(start_time: datetime, end_time: datetime) -> None:
    """Validate period semantics."""
    if start_time >= end_time:
        raise TimeRangeInvalidError(
            "O início do período deve ser anterior ao fim.",
            details={"start_time": start_time.isoformat(), "end_time": end_time.isoformat()},
        )
    max_days = settings.pi_query_max_period_days
    duration_days = (end_time - start_time).total_seconds() / 86400
    if duration_days > max_days:
        raise TimeRangeInvalidError(
            f"O período excede o limite máximo de {max_days} dias.",
            details={"requested_days": duration_days, "limit_days": max_days},
        )


def _load_and_materialize(
    db: Session, request: CepAnalysisRequest
) -> MaterializedAnalysisData:
    """Load CepVariable from database and materialize to session-independent objects."""
    query = db.query(CepVariable).filter(CepVariable.active.is_(True))

    if request.equipment_id is not None:
        query = query.filter(CepVariable.equipment_id == request.equipment_id)
    if request.section_id is not None:
        query = query.filter(CepVariable.section_id == request.section_id)
    if request.variable_ids is not None:
        query = query.filter(CepVariable.id.in_(request.variable_ids))

    if request.tag_id is not None:
        query = query.filter(CepVariable.reading_tag_id == request.tag_id)

    cep_variables = query.all()

    if not cep_variables and request.use_registered_tag_limits and request.equipment_id is not None and request.variable_ids is None:
        # Dashboard indicators can use the limits registered on the measurement tag
        # when the equipment has no explicit CEP configuration for the selection.
        registered_tags = select(PiTag).where(
            PiTag.equipment_id == request.equipment_id,
            PiTag.active.is_(True),
            PiTag.data_type == "NUMERIC",
            PiTag.section_id.is_not(None),
            PiTag.id.not_in(select(CepVariable.reading_tag_id)),
            (
                (func.trim(PiTag.lower_limit_tag) != "") | PiTag.lower_limit_tag_id.is_not(None)
            ),
            (
                (func.trim(PiTag.upper_limit_tag) != "") | PiTag.upper_limit_tag_id.is_not(None)
            ),
        )
        if request.section_id is not None:
            registered_tags = registered_tags.where(PiTag.section_id == request.section_id)
        if request.tag_id is not None:
            registered_tags = registered_tags.where(PiTag.id == request.tag_id)
        cep_variables = [
            CepVariable(
                id=-tag.id, code=tag.pi_tag_name, name=tag.display_name,
                equipment_id=tag.equipment_id, section_id=tag.section_id,
                variable_type_id=tag.variable_type_id, reading_tag=tag,
            )
            for tag in db.scalars(registered_tags.order_by(PiTag.id))
        ]

    if not cep_variables:
        raise ValidationError(
            "Nenhuma configuração CEP ativa encontrada para os filtros informados.",
        )

    equipment_summary = (
        request.use_registered_tag_limits
        and request.equipment_id is not None
        and request.section_id is None
        and request.variable_ids is None
        and not request.include_recorded
    )
    if not equipment_summary and len(cep_variables) > settings.pi_cep_max_variables:
        raise ValidationError(
            f"A seleção excede o limite de {settings.pi_cep_max_variables} variáveis.",
            details={"selected": len(cep_variables), "limit": settings.pi_cep_max_variables},
        )

    variables = []
    tag_variable_map: dict[int, list[int]] = {}
    unique_tags: dict[int, MaterializedTag] = {}
    dependency_rows = list(db.scalars(select(CepVariableTagDependency).where(
        CepVariableTagDependency.variable_id.in_([item.id for item in cep_variables]),
    )).all())
    dependencies_by_variable: dict[int, dict[str, CepVariableTagDependency]] = {}
    for dependency in dependency_rows:
        dependencies_by_variable.setdefault(dependency.variable_id, {})[dependency.dependency_type] = dependency

    def register_tag(tag: MaterializedTag, variable_id: int) -> None:
        unique_tags[tag.id] = tag
        tag_variable_map.setdefault(tag.id, []).append(variable_id)

    def grouped_limit_id(reading_tag_id: int, role: str) -> int:
        # Negative ids identify the two PI Points configured inside the grouped
        # PiTag record. Real database PiTag ids are positive.
        return -(reading_tag_id * 2) if role == "lower" else -(reading_tag_id * 2 + 1)

    for cv in cep_variables:
        reading_tag = cv.reading_tag
        if reading_tag is None:
            raise ValidationError(
                f"A variável CEP '{cv.code}' não possui tag de acompanhamento cadastrada.",
            )

        variable_dependencies = dependencies_by_variable.get(cv.id, {})
        lower_dependency = variable_dependencies.get("LOWER_LIMIT")
        upper_dependency = variable_dependencies.get("UPPER_LIMIT")

        def resolve_limit_info(role: str) -> tuple[int | None, str]:
            # The current registration takes precedence over cached IDs and
            # reconciled dependencies, which may refer to an older limit.
            tag_name = reading_tag.lower_limit_tag if role == "lower" else reading_tag.upper_limit_tag
            if tag_name and tag_name.strip():
                clean_name = tag_name.strip()
                named_tag = db.scalar(select(PiTag).where(
                    PiTag.pi_server == reading_tag.pi_server,
                    PiTag.pi_tag_name == clean_name,
                ))
                if named_tag is not None:
                    return named_tag.id, named_tag.pi_tag_name
                return grouped_limit_id(reading_tag.id, role), clean_name

            dependency = lower_dependency if role == "lower" else upper_dependency
            if dependency is not None and dependency.status == "RESOLVED" and dependency.tag_id:
                dep_tag = db.get(PiTag, dependency.tag_id)
                if dep_tag is not None:
                    return dep_tag.id, dep_tag.pi_tag_name

            direct_id = reading_tag.lower_limit_tag_id if role == "lower" else reading_tag.upper_limit_tag_id
            if direct_id:
                direct_tag = db.get(PiTag, direct_id)
                if direct_tag is not None:
                    return direct_tag.id, direct_tag.pi_tag_name

            explicit_cv_tag = cv.lower_limit_tag if role == "lower" else cv.upper_limit_tag
            if explicit_cv_tag is not None:
                return explicit_cv_tag.id, explicit_cv_tag.pi_tag_name

            fallback_id = cv.lower_limit_tag_id if role == "lower" else cv.upper_limit_tag_id
            return fallback_id, ""

        lower_limit_tag_id, lower_name = resolve_limit_info("lower")
        upper_limit_tag_id, upper_name = resolve_limit_info("upper")
        equipment = cv.equipment if cv.id > 0 else db.get(Equipment, cv.equipment_id)
        operating_tag = db.get(PiTag, equipment.cep_operating_tag_id) if equipment and equipment.cep_operating_tag_id else None
        if equipment and equipment.cep_operating_tag_id and (
            operating_tag is None or not operating_tag.active
            or operating_tag.equipment_id != cv.equipment_id
        ):
            raise ValidationError(f"A tag de funcionamento do equipamento '{equipment.name}' está indisponível.")
        operating_tag_id = operating_tag.id if operating_tag else None
        operating_operator = equipment.cep_operating_operator if operating_tag_id else None
        operating_value = equipment.cep_operating_value if operating_tag_id else None

        um_tag = None
        section = db.get(Section, cv.section_id) if equipment_summary or request.analysis_base == "unit" else None
        if section and section.active and section.um_tag_id:
            candidate = db.get(PiTag, section.um_tag_id)
            if (candidate and candidate.active and candidate.equipment_id == cv.equipment_id
                    and candidate.section_id in (None, cv.section_id)):
                um_tag = candidate
                register_tag(MaterializedTag(
                    id=candidate.id, pi_tag_name=candidate.pi_tag_name,
                    pi_server=candidate.pi_server, pi_web_id=candidate.pi_web_id,
                    data_type=candidate.data_type.value,
                ), cv.id)

        variables.append(MaterializedVariable(
            id=cv.id, code=cv.code, name=cv.name,
            equipment_id=cv.equipment_id, section_id=cv.section_id,
            variable_type_id=cv.variable_type_id,
            reading_tag_id=reading_tag.id,
            lower_limit_tag_id=lower_limit_tag_id,
            upper_limit_tag_id=upper_limit_tag_id,
            target_tag_id=cv.target_tag_id,
            operating_tag_id=operating_tag_id,
            operating_operator=operating_operator,
            operating_value=operating_value,
            um_tag_id=um_tag.id if um_tag else None,
            um_exclusions=tuple(
                fragment.strip().casefold()
                for fragment in (equipment.cep_um_exclusions or "").split(",")
                if fragment.strip()
            ) if equipment and um_tag else (),
            production_reference=bool(section and section.code.upper() == "FORNO"),
        ))

        register_tag(MaterializedTag(
            id=reading_tag.id,
            pi_tag_name=reading_tag.pi_tag_name,
            pi_server=reading_tag.pi_server,
            pi_web_id=reading_tag.pi_web_id,
            data_type=reading_tag.data_type.value,
        ), cv.id)

        if operating_tag_id is not None:
            register_tag(MaterializedTag(
                id=operating_tag_id,
                pi_tag_name=operating_tag.pi_tag_name,
                pi_server=operating_tag.pi_server,
                pi_web_id=operating_tag.pi_web_id,
                data_type=operating_tag.data_type.value,
            ), cv.id)

        for limit_id, name in ((lower_limit_tag_id, lower_name), (upper_limit_tag_id, upper_name)):
            if limit_id is not None:
                db_tag = db.get(PiTag, limit_id) if limit_id > 0 else None
                register_tag(MaterializedTag(
                    id=db_tag.id if db_tag else limit_id,
                    pi_tag_name=db_tag.pi_tag_name if db_tag else name,
                    pi_server=db_tag.pi_server if db_tag else reading_tag.pi_server,
                    pi_web_id=db_tag.pi_web_id if db_tag else None,
                    data_type=db_tag.data_type.value if db_tag else reading_tag.data_type.value,
                ), cv.id)

        if cv.target_tag is not None:
            register_tag(MaterializedTag(
                id=cv.target_tag.id,
                pi_tag_name=cv.target_tag.pi_tag_name,
                pi_server=cv.target_tag.pi_server,
                pi_web_id=cv.target_tag.pi_web_id,
                data_type=cv.target_tag.data_type.value,
            ), cv.id)

    return MaterializedAnalysisData(
        request=request,
        variables=variables,
        tag_variable_map=tag_variable_map,
        unique_tags=list(unique_tags.values()),
    )


def _validate_historical_coverage(db: Session, materialized: MaterializedAnalysisData) -> None:
    """Reject CEP requests whose required Timescale ranges are incomplete."""
    # CEP requires only complete RECORDED query coverage.
    affected: list[dict] = []
    optional_um_ids = {var.um_tag_id for var in materialized.variables}
    for var in materialized.variables:
        optional_um_ids.difference_update((
            var.reading_tag_id, var.lower_limit_tag_id, var.upper_limit_tag_id,
            var.target_tag_id, var.operating_tag_id,
        ))
    for item in materialized.unique_tags:
        if item.id in optional_um_ids and materialized.request.analysis_base != "unit":
            continue
        row = db.execute(
            text("SELECT id FROM pi_tags WHERE pi_server = :server AND pi_tag_name = :name"),
            {"server": item.pi_server, "name": item.pi_tag_name},
        ).first()
        if row is None:
            affected.append({"tag_id": item.id, "tag_name": item.pi_tag_name, "mode": "recorded", "intervals": []})
            continue
        missing = CoverageService.get_missing_intervals(
            db, int(row[0]), materialized.request.start_time, materialized.request.end_time,
            "RECORDED",
        )
        if missing:
            affected.append({
                "tag_id": item.id,
                "coverage_tag_id": int(row[0]),
                "tag_name": item.pi_tag_name,
                "mode": "recorded",
                "intervals": [{"start": start.isoformat(), "end": end.isoformat()} for start, end in missing],
            })
    if affected:
        raise HistoricalDataNotLoadedError(details={
            "affected_tags": affected,
            "mode": "recorded",
            "requested_period": {
                "start": materialized.request.start_time.isoformat(),
                "end": materialized.request.end_time.isoformat(),
            },
            "reload_available": True,
        })


def prepare_analysis(db: Session, payload: CepAnalysisRequest):
    # 1. Validate timezone (structural — 422)
    _validate_timezone(payload.start_time, "start_time")
    _validate_timezone(payload.end_time, "end_time")

    # 2. Validate period (semantic — 400)
    _validate_period(payload.start_time, payload.end_time)

    # 2.5 Require explicit equipment, section, or variable selection (never all equipments)
    if payload.equipment_id is None and payload.section_id is None and not payload.variable_ids:
        raise ValidationError("Selecione um equipamento ou uma seção para iniciar a análise CEP.")

    # 3. Normalize to UTC
    start_utc = payload.start_time.astimezone(UTC)
    end_utc = payload.end_time.astimezone(UTC)
    payload.start_time = start_utc
    payload.end_time = end_utc

    materialized = _load_and_materialize(db, payload)
    if len({variable.equipment_id for variable in materialized.variables}) > 1:
        raise ValidationError("A análise CEP não pode ser executada para múltiplos equipamentos simultaneamente.")
    try:
        _validate_historical_coverage(db, materialized)
    except HistoricalDataNotLoadedError as exc:
        if not payload.align_recent_coverage:
            raise
        tags = exc.details["affected_tags"]
        intervals = [interval for tag in tags for interval in tag["intervals"]]
        # Only shift a rolling period for a short unconfirmed tail. Internal
        # gaps still require recovery and absolute requests keep exact dates.
        if not intervals or any(not tag["intervals"] for tag in tags) or any(
            datetime.fromisoformat(interval["end"]) != end_utc for interval in intervals
        ):
            raise
        covered_end = min(datetime.fromisoformat(interval["start"]) for interval in intervals)
        if end_utc - covered_end > timedelta(minutes=15):
            raise
        payload.end_time = covered_end
        payload.start_time = covered_end - (end_utc - start_utc)
        _validate_historical_coverage(db, materialized)
    provider = TimescaleCepProvider(db, materialized.unique_tags, SessionLocal)
    return materialized, provider


@router.post(
    "/analyze",
    status_code=202,
    response_model=CepAnalysisAccepted,
    responses={
        400: {"model": ErrorResponse},
        422: {"model": ErrorResponse},
    },
)
async def create_analysis(
    payload: CepAnalysisRequest,
    request: Request,
    db: Session = Depends(get_db_session),
    store: CepQueryStore = Depends(get_cep_query_store),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> CepAnalysisAccepted | JSONResponse:
    """Start a new CEP analysis (asynchronous)."""
    materialized, provider = await asyncio.to_thread(prepare_analysis, db, payload)

    # 5. Generate query_id
    query_id = str(uuid.uuid4())

    # 6. Register in store (timeout starts here)
    total_work_units = len(materialized.unique_tags) + 2 * len(materialized.variables) + 3 + int(payload.include_recorded)
    entry = await store.register(
        query_id,
        payload,
        total_variables=len(materialized.variables),
        total_work_units=total_work_units,
        owner_user_id=request.state.user.id,
        equipment_ids=sorted({variable.equipment_id for variable in materialized.variables}),
    )

    # 7. Create async task (blocked by ready_event)
    service = CepAnalysisService(provider=provider)
    task = asyncio.create_task(
        service.run_analysis(query_id, materialized, store, registry)
    )

    # 8. Register task in QueryRegistry (with rollback on failure)
    try:
        await registry.register(query_id, main_task=task)
    except Exception:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        await store.remove_unaccepted(query_id)
        raise

    # 9. Release task execution
    entry.ready_event.set()

    # 10. Return 202
    return CepAnalysisAccepted(
        query_id=query_id,
        query_status="pending",
        message="Análise CEP aceita para processamento.",
        progress_percent=0,
        completed_variables=0,
        total_variables=len(materialized.variables),
    )


@router.get(
    "/analyze/{query_id}",
    response_model=CepQueryResponse,
    responses={
        200: {"model": CepQueryResponse},
        404: {"model": ErrorResponse},
    },
)
async def get_analysis(
    query_id: str,
    store: CepQueryStore = Depends(get_cep_query_store),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> JSONResponse:
    """Get analysis status or result."""
    # 1. Apply operational timeout (atomic)
    entry = await _get_valid_entry(query_id, store, registry)

    # 3. Return based on status
    if entry.query_status == "pending":
        pending = CepQueryPending(
            query_id=query_id,
            query_status="pending",
            phase="preparing",
            progress_percent=entry.progress_percent,
            completed_variables=entry.completed_variables,
            total_variables=entry.total_variables,
        )
        return JSONResponse(content=pending.model_dump(mode="json"))

    if entry.query_status == "running":
        running = CepQueryRunning(
            query_id=query_id,
            query_status="running",
            phase=_analysis_phase(entry),
            started_at=entry.started_at or datetime.now(UTC),
            progress_percent=entry.progress_percent,
            completed_variables=entry.completed_variables,
            total_variables=entry.total_variables,
        )
        return JSONResponse(content=running.model_dump(mode="json"))

    if entry.query_status == "cancelled":
        cancelled = CepQueryCancelled(
            query_id=query_id,
            query_status="cancelled",
            message="Operação cancelada.",
            progress_percent=entry.progress_percent,
            completed_variables=entry.completed_variables,
            total_variables=entry.total_variables,
        )
        return JSONResponse(content=cancelled.model_dump(mode="json"))

    # completed or failed
    result = entry.result
    if result is None:
        raise NotFoundError("Resultado não disponível.")

    include_recorded = entry.request.include_recorded if entry.request else False
    if not include_recorded:
        content = result.model_dump(mode="json", exclude={"recorded_series"})
        return JSONResponse(content=content)
    else:
        return JSONResponse(content=result.model_dump(mode="json"))


@router.get(
    "/analyze/{query_id}/variables/{variable_id}/series",
    response_model=CepVariableSeries,
    responses={404: {"model": ErrorResponse}},
)
async def get_variable_series(
    query_id: str,
    variable_id: int,
    start_time: datetime | None = None,
    end_time: datetime | None = None,
    target_points: int | None = Query(default=None, ge=100, le=10000),
    store: CepQueryStore = Depends(get_cep_query_store),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> CepVariableSeries:
    """Return the RECORDED series retained for one completed execution."""
    loaded = await store.get_variable_series(query_id, variable_id)
    if loaded is None:
        raise NotFoundError("Série não encontrada ou análise expirada.")
    request, series = loaded
    if target_points is None:
        return series
    period_start = request.start_time
    period_end = request.end_time
    start = start_time if start_time is not None else period_start
    end = end_time if end_time is not None else period_end
    _validate_timezone(start, "start_time")
    _validate_timezone(end, "end_time")
    if start >= end or start < period_start or end > period_end:
        raise TimeRangeInvalidError("O zoom deve estar dentro do período da análise.")
    return store.plot_cache.build(series, start, end, target_points)


@router.get("/analyze/{query_id}/variables/{variable_id}/cursor", response_model=CepCursorPoint)
async def get_variable_cursor(
    query_id: str,
    variable_id: int,
    timestamp: datetime,
    db: Session = Depends(get_db_session),
    store: CepQueryStore = Depends(get_cep_query_store),
    at_or_before: bool = False,
) -> CepCursorPoint:
    _validate_timezone(timestamp, "timestamp")
    loaded = await store.get_variable_series(query_id, variable_id)
    if loaded is None:
        raise NotFoundError("Série não encontrada ou análise expirada.")
    request, series = loaded
    if not request.start_time <= timestamp < request.end_time:
        raise TimeRangeInvalidError("O marcador deve estar dentro do período da análise.")
    lookup = store.plot_cache.at_or_before if at_or_before else store.plot_cache.nearest
    point = lookup(series, timestamp)
    if point is None and at_or_before:
        um = await asyncio.to_thread(cursor_um_state, db, variable_id, timestamp)
        return CepCursorPoint(timestamp=timestamp, requested_timestamp=timestamp, **um)
    if point is None:
        raise NotFoundError("Não há leituras RECORDED nesta variável.")
    um = await asyncio.to_thread(cursor_um_state, db, variable_id, timestamp if at_or_before else point.timestamp)
    return CepCursorPoint(**point.model_dump(), requested_timestamp=timestamp, **um)


@router.post(
    "/analyze/{query_id}/cancel",
    response_model=CepQueryCancelled,
    responses={
        200: {"model": CepQueryCancelled},
        404: {"model": ErrorResponse},
        409: {"model": ErrorResponse},
    },
)
async def cancel_analysis(
    query_id: str,
    store: CepQueryStore = Depends(get_cep_query_store),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> CepQueryCancelled | JSONResponse:
    """Cancel a running analysis."""
    # 1. Apply operational timeout (atomic)
    timed_out_entry = await store.apply_timeout(query_id)
    if timed_out_entry is not None:
        await registry.cancel(query_id)
        raise ConflictError("Operação já finalizada e não pode ser cancelada.")

    # 2. Get entry, removing if terminal expired (atomic)
    entry = await store.get_or_remove_expired(query_id)
    if entry is None:
        raise NotFoundError("Análise não encontrada ou expirada.")

    # 3. Try to cancel (atomic)
    result = await store.set_cancelled(query_id)

    if result == CancelResult.NOT_FOUND:
        raise NotFoundError("Análise não encontrada ou expirada.")

    if result == CancelResult.ALREADY_TERMINAL:
        raise ConflictError("Operação já finalizada e não pode ser cancelada.")

    if result == CancelResult.CANCELLED:
        await registry.cancel(query_id)

    # ALREADY_CANCELLED → 200 idempotent
    return CepQueryCancelled(
        query_id=query_id,
        query_status="cancelled",
        message="Operação cancelada.",
        progress_percent=entry.progress_percent,
        completed_variables=entry.completed_variables,
        total_variables=entry.total_variables,
    )


@router.put("/panel/{equipment_id}/schedule")
def enable_panel_schedule(equipment_id: int, db: Session = Depends(get_db_session)) -> dict[str, bool]:
    from sqlalchemy.dialects.postgresql import insert as pg_insert
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

    from app.models.cep_panel_snapshot import CepPanelShiftSnapshot, CepPanelSnapshot
    from app.services.cep_panel_scheduler import PRESETS, SHIFTS

    equipment = db.get(Equipment, equipment_id)
    if equipment is None or not equipment.active:
        raise NotFoundError("Equipamento ativo não encontrado.")
    insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
    db.execute(insert(CepPanelSnapshot).values([
        {"equipment_id": equipment_id, "hours": hours} for hours in PRESETS
    ]).on_conflict_do_nothing(index_elements=["equipment_id", "hours"]))
    db.execute(insert(CepPanelShiftSnapshot).values([
        {"equipment_id": equipment_id, "shift_code": shift} for shift in SHIFTS
    ]).on_conflict_do_nothing(index_elements=["equipment_id", "shift_code"]))
    db.commit()
    return {"enabled": True}


def _resolve_panel_snapshot_target(hours: int | None, shift: str | None):
    from app.models.cep_panel_snapshot import CepPanelShiftSnapshot, CepPanelSnapshot
    from app.services.cep_panel_scheduler import PRESETS, SHIFTS

    if (hours is None) == (shift is None):
        raise ValidationError("Informe um período em horas ou um turno.")
    if hours is not None and hours not in PRESETS:
        raise ValidationError("Período predefinido não disponível.")
    if shift is not None:
        normalized = shift.upper()
        if normalized not in SHIFTS:
            raise ValidationError("Turno não disponível.")
        return CepPanelShiftSnapshot, CepPanelShiftSnapshot.shift_code == normalized
    return CepPanelSnapshot, CepPanelSnapshot.hours == hours


@router.get("/panel/{equipment_id}/snapshot")
def get_panel_snapshot(
    equipment_id: int, hours: int | None = None, shift: str | None = None,
    after: datetime | None = None, db: Session = Depends(get_db_session),
):
    from app.services.cep_panel_scheduler import split_snapshot_payload

    snapshot_model, period_filter = _resolve_panel_snapshot_target(hours, shift)
    query = select(snapshot_model.calculated_at, snapshot_model.payload).where(
        snapshot_model.equipment_id == equipment_id,
        period_filter,
        snapshot_model.calculated_at.is_not(None),
    )
    if after is not None:
        _validate_timezone(after, "after")
        query = query.where(snapshot_model.calculated_at > after.astimezone(UTC))
    row = db.execute(query).first()
    if row is None or row.payload is None:
        return None
    timestamp, payload = row.calculated_at, row.payload
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=UTC)
    if isinstance(payload, dict) and any(
        isinstance(var, dict)
        and isinstance(var.get("specification_metrics"), dict)
        and "capability_segments_count" not in var["specification_metrics"]
        and isinstance(var["specification_metrics"].get("capability_segments"), list)
        and len(var["specification_metrics"]["capability_segments"]) > 1
        for var in (payload.get("result") or {}).get("variables", [])
    ):
        payload, _ = split_snapshot_payload(payload)
    return {**payload, "calculated_at": timestamp.astimezone(UTC).isoformat()}


@router.get("/panel/{equipment_id}/snapshot/segments")
def get_panel_snapshot_segments(
    equipment_id: int, hours: int | None = None, shift: str | None = None,
    variable_id: int | None = None, db: Session = Depends(get_db_session),
):
    from app.services.cep_panel_scheduler import split_snapshot_payload

    snapshot_model, period_filter = _resolve_panel_snapshot_target(hours, shift)
    row = db.execute(
        select(snapshot_model.segments_payload).where(
            snapshot_model.equipment_id == equipment_id,
            period_filter,
            snapshot_model.calculated_at.is_not(None),
        )
    ).first()
    if row is None:
        return {"segments": []} if variable_id is not None else {"segments_by_variable": {}}
    segments_map = row.segments_payload
    if segments_map is None:
        legacy_payload = db.scalar(
            select(snapshot_model.payload).where(
                snapshot_model.equipment_id == equipment_id,
                period_filter,
                snapshot_model.calculated_at.is_not(None),
            )
        )
        _, segments_map = split_snapshot_payload(legacy_payload or {})
    if variable_id is not None:
        return {"segments": segments_map.get(str(variable_id), [])}
    return {"segments_by_variable": segments_map}
