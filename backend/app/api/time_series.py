"""Time series endpoints."""
from __future__ import annotations

import asyncio
import gzip
import logging
import math
import time
import uuid
from datetime import datetime, timezone as dt_timezone
from typing import Any, List, Literal, Optional, Tuple, Union
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.routing import APIRoute
from fastapi.responses import Response, StreamingResponse
from sqlalchemy.orm import Session

from app.api.deps import (
    get_db_session,
    get_db_time_series_service,
    get_query_registry_dep,
)
from app.core.config import get_settings
from app.core.exceptions import HistoricalDataNotLoadedError, QueryCancelledError, QueryLimitExceededError
from app.schemas.boxplot import BoxPlotRequest, BoxPlotResponse
from app.schemas.pi import (
    ComparisonContextResult,
    ComparisonMetadata,
    TimeSeries,
    TimeSeriesComparison,
    TimeSeriesComparisonRequest,
    TimeSeriesMode,
    TimeSeriesRequest,
)
from app.services.boxplot_service import BoxPlotService
from app.services.cache import VisualCache, WebIdCache
from app.services.database_time_series_service import DatabaseTimeSeriesService
from app.services.query_registry import QueryRegistry, get_query_registry
from app.utils.xlsx import WorkbookSheet, build_xlsx_bytes

logger = logging.getLogger("pi_analytics_data.api.time_series")

class HistoricalQueryRoute(APIRoute):
    """Compress only historical JSON queries; preserve the validated payload."""

    def get_route_handler(self):
        handler = super().get_route_handler()
        if self.name not in {"get_time_series", "compare_time_series", "get_boxplot_stats"}:
            return handler

        async def compressed(request: Request):
            started = time.perf_counter()
            response = await handler(request)
            ready = time.perf_counter()
            if response.status_code == 200 and len(response.body) >= 1024:
                response.headers.add_vary_header("Accept-Encoding")
                if _accepts_gzip(request.headers.get("accept-encoding", "")):
                    response.body = gzip.compress(response.body, compresslevel=1, mtime=0)
                    response.headers["Content-Encoding"] = "gzip"
                    response.headers["Content-Length"] = str(len(response.body))
            response.headers["Server-Timing"] = (
                f"api;dur={(ready - started) * 1000:.2f}, "
                f"encode;dur={(time.perf_counter() - ready) * 1000:.2f}"
            )
            return response

        return compressed


def _accepts_gzip(header: str) -> bool:
    accepted = {}
    for item in header.lower().split(","):
        name, *parameters = item.strip().split(";")
        quality = 1.0
        for parameter in parameters:
            key, separator, value = parameter.strip().partition("=")
            if key == "q" and separator:
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        accepted[name.strip()] = 0 < quality <= 1
    return accepted.get("gzip", accepted.get("*", False))


router = APIRouter(prefix="/time-series", tags=["time-series"], route_class=HistoricalQueryRoute)


def _parse_iso(value: str) -> datetime:
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    return datetime.fromisoformat(text)


def _normalize_tag_ids(values: Union[List[int], List[str], None]) -> List[int]:
    if not values:
        return []
    result: List[int] = []
    for value in values:
        if isinstance(value, int):
            result.append(value)
            continue
        text = str(value).strip()
        if not text:
            continue
        for part in text.split(","):
            part = part.strip()
            if not part:
                continue
            result.append(int(part))
    seen: set[int] = set()
    deduped: List[int] = []
    for tag_id in result:
        if tag_id in seen:
            continue
        seen.add(tag_id)
        deduped.append(tag_id)
    if not deduped:
        return []
    if len(deduped) > get_settings().pi_query_max_tags:
        raise QueryLimitExceededError(
            "Quantidade de tags excede o limite configurado.",
            details={"requested": len(deduped), "limit": get_settings().pi_query_max_tags},
        )
    return deduped


@router.post("/{query_id}/cancel", summary="Cancelar uma consulta em andamento")
async def cancel_time_series(
    query_id: str,
    registry: QueryRegistry = Depends(get_query_registry_dep),
):
    cancelled = await registry.cancel(query_id)
    if not cancelled:
        logger.info("Cancelamento para consulta inexistente/finalizada %s (idempotente, ignorado)", query_id)
    return {"query_id": query_id, "cancelled": cancelled, "message": "Consulta cancelada." if cancelled else "Consulta ja finalizada ou inexistente."}


@router.get("", response_model=TimeSeries, summary="Consultar series temporais no PI Web API / TimescaleDB")
async def get_time_series(
    tag_ids: List[Union[int, str]] = Query(
        ...,
        description=(
            "IDs das tags cadastradas. Aceita parametros repetidos "
            "(tag_ids=1&tag_ids=2) ou valores separados por virgula "
            "(tag_ids=1,2)."
        ),
    ),
    start_time: str = Query(..., description="Inicio do periodo (ISO 8601)."),
    end_time: str = Query(..., description="Fim do periodo (ISO 8601)."),
    mode: TimeSeriesMode = Query("recorded", description="Histórico PI Recorded (única fonte temporal)."),
    interval: Optional[str] = Query(None, description="Parâmetro legado; a série temporal usa somente eventos RECORDED."),
    max_count: Optional[int] = Query(None, ge=1, le=1_000_000, description="Parametro legado."),
    resolution_mode: Optional[str] = Query(None, pattern="^(automatic|manual)$"),
    target_points_per_tag: Optional[int] = Query(None, ge=100, le=5000),
    relative_period: bool = Query(False, description="Período relativo terminado no instante atual."),
    refresh: bool = Query(False, description="Ignorar cache visual e forçar nova consulta."),
    query_id: Optional[str] = Query(None, description="ID da consulta para cancelamento."),
    section_id: Optional[int] = Query(None, description="ID da seção para filtros dinâmicos."),
    analysis_filters: Optional[str] = Query(None, description="Filtros dinâmicos de análise em formato JSON."),
    filter_rules: Optional[str] = Query(None, description="Regras de filtro avançadas (JSON)."),
    quality_filter: Optional[str] = Query(None, description="Filtro de qualidade (JSON)."),
    timezone: str = Query("America/Sao_Paulo"),
    ignore_bad_quality: bool = Query(True),
    db_service: DatabaseTimeSeriesService = Depends(get_db_time_series_service),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> TimeSeries:
    ids = _normalize_tag_ids(tag_ids)
    qid = query_id or str(uuid.uuid4())
    ts_request = TimeSeriesRequest(
        tag_ids=ids,
        start_time=_parse_iso(start_time),
        end_time=_parse_iso(end_time),
        mode=mode,
        interval=interval,
        max_count=max_count,
        resolution_mode=resolution_mode,
        target_points_per_tag=target_points_per_tag,
        relative_period=relative_period,
        section_id=section_id,
        analysis_filters=analysis_filters,
        filter_rules=filter_rules,
        quality_filter=quality_filter,
        timezone=timezone,
        ignore_bad_quality=ignore_bad_quality,
    )

    result = await db_service.fetch_time_series(ts_request, refresh=refresh)
    if result.query_execution is not None:
        result.query_execution.query_id = qid
        result.query_execution.resolution_mode = resolution_mode or "automatic"
        result.query_execution.requested_target_points_per_tag = target_points_per_tag
    return result


@router.post("/comparison", response_model=TimeSeriesComparison, summary="Comparar dois contextos de series temporais")
async def compare_time_series(
    payload: TimeSeriesComparisonRequest,
    db_service: DatabaseTimeSeriesService = Depends(get_db_time_series_service),
    registry: QueryRegistry = Depends(get_query_registry_dep),
) -> TimeSeriesComparison:
    qid = payload.query_id or str(uuid.uuid4())
    started = time.monotonic()
    await registry.register(qid, main_task=asyncio.current_task())
    contexts: List[ComparisonContextResult] = []
    points_received: dict[str, int] = {}
    points_returned: dict[str, int] = {}
    durations: dict[str, int] = {}
    strategies: dict[str, Optional[str]] = {}
    cache_hits: dict[str, Optional[bool]] = {}
    pi_requests: dict[str, int] = {}

    try:
        for context in payload.contexts:
            context_started = time.monotonic()
            logger.info(
                "comparison_context_started query_id=%s comparison_type=%s context_id=%s "
                "tag_count=%d start_time=%s end_time=%s",
                qid, payload.comparison_type, context.context_id, len(context.tag_ids),
                context.start_time.isoformat(), context.end_time.isoformat(),
            )
            try:
                request = TimeSeriesRequest(
                    tag_ids=context.tag_ids,
                    start_time=context.start_time,
                    end_time=context.end_time,
                    mode=payload.mode,
                    interval=payload.interval,
                    max_count=payload.max_count,
                    resolution_mode=payload.resolution_mode,
                    target_points_per_tag=payload.target_points_per_tag,
                    filter_rules=payload.filter_rules,
                    quality_filter=payload.quality_filter,
                    timezone=payload.timezone,
                    ignore_bad_quality=payload.ignore_bad_quality,
                )
                result = await db_service.fetch_time_series(
                    request,
                    refresh=True,
                    query_id=qid,
                    store_cache=False,
                    preserve_all_points=True,
                )
                for series in result.series:
                    series.context_id = context.context_id
                    series.context_label = context.context_label
                    series.comparison_type = payload.comparison_type
                    series.series_instance_id = (
                        f"{context.context_id}-{series.tag_id}-"
                        f"{int(context.start_time.timestamp())}-{int(context.end_time.timestamp())}"
                    )
                    series.category = series.variable_type
                    series.original_start_time = context.start_time
                    series.original_end_time = context.end_time
                    if payload.comparison_type == "periods":
                        for point in series.points:
                            point.elapsed_ms = int(
                                (point.timestamp - context.start_time).total_seconds() * 1000
                            )
                execution = result.query_execution
                received = execution.pi_points_received if execution else None
                points_received[context.context_id] = received if received is not None else sum(
                    series.source_point_count or len(series.points) for series in result.series
                )
                points_returned[context.context_id] = sum(len(series.points) for series in result.series)
                durations[context.context_id] = int((time.monotonic() - context_started) * 1000)
                strategies[context.context_id] = execution.strategy if execution else None
                cache_hits[context.context_id] = execution.cache_hit if execution else None
                pi_requests[context.context_id] = (
                    (execution.pi_http_requests or execution.pi_request_count or 0) if execution else 0
                )
                complete = not result.errors and not bool(execution and execution.partial)
                contexts.append(ComparisonContextResult(
                    context_id=context.context_id,
                    context_label=context.context_label,
                    start_time=context.start_time,
                    end_time=context.end_time,
                    time_series=result,
                    complete=complete,
                ))
                logger.info(
                    "comparison_context_completed query_id=%s comparison_type=%s context_id=%s "
                    "strategy=%s duration_ms=%d points_received=%d points_returned=%d "
                    "cache_hit=%s complete=%s",
                    qid, payload.comparison_type, context.context_id,
                    strategies[context.context_id], durations[context.context_id],
                    points_received[context.context_id], points_returned[context.context_id],
                    cache_hits[context.context_id], complete,
                )
            except asyncio.CancelledError:
                raise
            except HistoricalDataNotLoadedError:
                raise
            except Exception as exc:
                logger.exception(
                    "comparison_context_failed query_id=%s comparison_type=%s context_id=%s",
                    qid, payload.comparison_type, context.context_id,
                )
                durations[context.context_id] = int((time.monotonic() - context_started) * 1000)
                contexts.append(ComparisonContextResult(
                    context_id=context.context_id,
                    context_label=context.context_label,
                    start_time=context.start_time,
                    end_time=context.end_time,
                    error={
                        "code": getattr(exc, "code", "COMPARISON_CONTEXT_ERROR"),
                        "message": getattr(exc, "safe_message", "Falha ao consultar o contexto."),
                    },
                    complete=False,
                ))

        partial = any(not context.complete for context in contexts)
        series_count = sum(
            len(context.time_series.series) if context.time_series else 0 for context in contexts
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        metadata = ComparisonMetadata(
            comparison_type=payload.comparison_type,
            series_instance_count=series_count,
            points_received_by_context=points_received,
            points_returned_by_context=points_returned,
            duration_ms_by_context=durations,
            strategy_by_context=strategies,
            cache_hit_by_context=cache_hits,
            pi_requests_by_context=pi_requests,
            duration_ms=duration_ms,
            complete=not partial,
            partial=partial,
            query_id=qid,
        )
        logger.info(
            "comparison_completed query_id=%s comparison_type=%s context_count=2 "
            "series_instance_count=%d duration_ms=%d complete=%s partial=%s",
            qid, payload.comparison_type, series_count, duration_ms, not partial, partial,
        )
        return TimeSeriesComparison(
            comparison_type=payload.comparison_type,
            contexts=contexts,
            metadata=metadata,
        )
    except asyncio.CancelledError:
        logger.info(
            "comparison_cancelled query_id=%s comparison_type=%s context_count=2",
            qid, payload.comparison_type,
        )
        raise QueryCancelledError(f"Comparacao {qid} cancelada.")
    finally:
        await registry.unregister(qid)


def _safe_zoneinfo(tz_name: str) -> Any:
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        return dt_timezone.utc


def _format_local_timestamp(ts: datetime, tz_name: str) -> str:
    return ts.astimezone(_safe_zoneinfo(tz_name)).strftime("%Y-%m-%d %H:%M:%S")


def _csv_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        if not math.isfinite(float(value)):
            return ""
        return str(value).replace(".", ",")
    text = str(value)
    if any(ch in text for ch in (";", ",", '"', "\n", "\r")):
        return '"' + text.replace('"', '""') + '"'
    return text


def _infer_value_type(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return "string"


def _unique_series_column_labels(result: TimeSeries) -> List[str]:
    base_labels = [
        f"{s.display_name} ({s.unit})" if s.unit else (s.display_name or s.tag_name)
        for s in result.series
    ]
    counts: dict[str, int] = {}
    for label in base_labels:
        counts[label] = counts.get(label, 0) + 1
    resolved: List[str] = []
    for idx, label in enumerate(base_labels):
        if counts[label] > 1:
            resolved.append(f"{label} [{result.series[idx].tag_name}]")
        else:
            resolved.append(label)
    return resolved


def _build_wide_export_table(
    result: TimeSeries,
    tz_name: str,
) -> Tuple[List[str], List[List[Any]]]:
    series_labels = _unique_series_column_labels(result)
    headers = ["timestamp_utc", "timestamp_local", *series_labels]

    filtered_points_per_series = [
        sorted(
            (p for p in s.points if not p.is_render_sentinel and not p.is_boundary_seed),
            key=lambda p: p.timestamp,
        )
        for s in result.series
    ]

    all_timestamps = sorted(
        {p.timestamp for pts in filtered_points_per_series for p in pts}
    )
    pointers = [0] * len(filtered_points_per_series)
    last_values: List[Any] = [None] * len(filtered_points_per_series)
    rows: List[List[Any]] = []

    for ts in all_timestamps:
        for idx, pts in enumerate(filtered_points_per_series):
            while pointers[idx] < len(pts) and pts[pointers[idx]].timestamp <= ts:
                last_values[idx] = pts[pointers[idx]].value
                pointers[idx] += 1
        rows.append([ts.isoformat(), _format_local_timestamp(ts, tz_name), *last_values])

    return headers, rows


async def _fetch_export_series(
    *,
    tag_ids: List[Union[int, str]],
    start_time: str,
    end_time: str,
    mode: TimeSeriesMode,
    interval: Optional[str],
    max_count: Optional[int],
    section_id: Optional[int],
    analysis_filters: Optional[str],
    filter_rules: Optional[str],
    quality_filter: Optional[str],
    timezone: str,
    ignore_bad_quality: bool,
    db_service: DatabaseTimeSeriesService,
) -> TimeSeries:
    ids = _normalize_tag_ids(tag_ids)

    if len(ids) > 10:
        raise HTTPException(status_code=400, detail="Maximo de 10 tags por exportacao.")

    parsed_start = _parse_iso(start_time)
    parsed_end = _parse_iso(end_time)

    max_days = get_settings().pi_query_max_period_days
    if (parsed_end - parsed_start).total_seconds() > max_days * 86400:
        raise HTTPException(
            status_code=400,
            detail=f"Periodo maximo de {max_days} dias excedido.",
        )

    return await db_service.fetch_time_series(TimeSeriesRequest(
        tag_ids=ids,
        start_time=parsed_start,
        end_time=parsed_end,
        mode=mode,
        interval=interval,
        max_count=max_count,
        section_id=section_id,
        analysis_filters=analysis_filters,
        filter_rules=filter_rules,
        quality_filter=quality_filter,
        timezone=timezone,
        ignore_bad_quality=ignore_bad_quality,
    ), enforce_visual_limit=False)


@router.post("/export", summary="Exportar CSV completo por streaming")
async def export_time_series_csv(
    tag_ids: List[Union[int, str]] = Query(
        ...,
        description="IDs das tags. Aceita parametros repetidos ou CSV.",
    ),
    start_time: str = Query(..., description="Inicio do periodo (ISO 8601)."),
    end_time: str = Query(..., description="Fim do periodo (ISO 8601)."),
    mode: TimeSeriesMode = Query("recorded"),
    interval: Optional[str] = Query(None),
    max_count: Optional[int] = Query(None, ge=1, le=1_000_000),
    section_id: Optional[int] = Query(None),
    analysis_filters: Optional[str] = Query(None),
    filter_rules: Optional[str] = Query(None),
    quality_filter: Optional[str] = Query(None),
    timezone: str = Query("America/Sao_Paulo"),
    ignore_bad_quality: bool = Query(False),
    layout: Literal["wide", "long"] = Query("wide"),
    db_service: DatabaseTimeSeriesService = Depends(get_db_time_series_service),
):
    result = await _fetch_export_series(
        tag_ids=tag_ids,
        start_time=start_time,
        end_time=end_time,
        mode=mode,
        interval=interval,
        max_count=max_count,
        section_id=section_id,
        analysis_filters=analysis_filters,
        filter_rules=filter_rules,
        quality_filter=quality_filter,
        timezone=timezone,
        ignore_bad_quality=ignore_bad_quality,
        db_service=db_service,
    )

    async def rows():
        if layout == "wide" and not (
            result.query_execution and result.query_execution.strategy == "timescaledb_recorded"
        ):
            headers, table_rows = _build_wide_export_table(result, timezone)
            yield "\ufeff" + ";".join(_csv_cell(h) for h in headers) + "\n"
            for row in table_rows:
                yield ";".join(_csv_cell(v) for v in row) + "\n"
            return

        yield (
            "\ufefftimestamp_utc;timestamp_local;tag_id;tag_name;display_name;"
            "equipment;section;variable_type;unit;value;value_type;good;questionable;substituted\n"
        )
        for series in result.series:
            for point in series.points:
                if point.is_render_sentinel or point.is_boundary_seed:
                    continue
                vals = [
                    point.timestamp.isoformat(),
                    _format_local_timestamp(point.timestamp, timezone),
                    series.tag_id,
                    series.tag_name,
                    series.display_name,
                    series.equipment or "",
                    series.section or "",
                    series.variable_type or "",
                    series.unit or "",
                    point.value,
                    _infer_value_type(point.value),
                    point.good,
                    point.questionable,
                    point.substituted,
                ]
                yield ";".join(_csv_cell(v) for v in vals) + "\n"

    return StreamingResponse(rows(), media_type="text/csv; charset=utf-8", headers={
        "Content-Disposition": "attachment; filename=exportacao_historica_timescaledb.csv",
        "X-Accel-Buffering": "no",
    })


@router.post("/export-xlsx", summary="Exportar Excel (.xlsx) com uma aba por variavel e consolidado")
async def export_time_series_xlsx(
    tag_ids: List[Union[int, str]] = Query(
        ...,
        description="IDs das tags. Aceita parametros repetidos ou CSV.",
    ),
    start_time: str = Query(..., description="Inicio do periodo (ISO 8601)."),
    end_time: str = Query(..., description="Fim do periodo (ISO 8601)."),
    mode: TimeSeriesMode = Query("recorded"),
    interval: Optional[str] = Query(None),
    max_count: Optional[int] = Query(None, ge=1, le=500_000),
    section_id: Optional[int] = Query(None),
    analysis_filters: Optional[str] = Query(None),
    filter_rules: Optional[str] = Query(None),
    quality_filter: Optional[str] = Query(None),
    timezone: str = Query("America/Sao_Paulo"),
    ignore_bad_quality: bool = Query(False),
    db_service: DatabaseTimeSeriesService = Depends(get_db_time_series_service),
):
    result = await _fetch_export_series(
        tag_ids=tag_ids,
        start_time=start_time,
        end_time=end_time,
        mode=mode,
        interval=interval,
        max_count=max_count if max_count is not None else 500_000,
        section_id=section_id,
        analysis_filters=analysis_filters,
        filter_rules=filter_rules,
        quality_filter=quality_filter,
        timezone=timezone,
        ignore_bad_quality=ignore_bad_quality,
        db_service=db_service,
    )

    wide_headers, wide_rows = _build_wide_export_table(result, timezone)
    sheets: List[WorkbookSheet] = [
        WorkbookSheet(name="Consolidado", headers=wide_headers, rows=wide_rows)
    ]

    series_headers = (
        "timestamp_utc",
        "timestamp_local",
        "tag_id",
        "tag_name",
        "display_name",
        "equipment",
        "section",
        "variable_type",
        "unit",
        "value",
        "value_type",
        "good",
        "questionable",
        "substituted",
    )
    for series in result.series:
        sheet_title = (
            f"{series.display_name} ({series.unit})"
            if series.unit
            else (series.display_name or series.tag_name)
        )
        series_rows = [
            (
                point.timestamp.isoformat(),
                _format_local_timestamp(point.timestamp, timezone),
                series.tag_id,
                series.tag_name,
                series.display_name,
                series.equipment or "",
                series.section or "",
                series.variable_type or "",
                series.unit or "",
                point.value,
                _infer_value_type(point.value),
                point.good,
                point.questionable,
                point.substituted,
            )
            for point in series.points
            if not point.is_render_sentinel and not point.is_boundary_seed
        ]
        sheets.append(WorkbookSheet(name=sheet_title, headers=series_headers, rows=series_rows))

    content = await asyncio.to_thread(build_xlsx_bytes, sheets)
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": "attachment; filename=exportacao_historica_timescaledb.xlsx",
        },
    )


@router.post("/boxplot", response_model=BoxPlotResponse, summary="Calcular estatisticas de Box Plot no servidor")
async def get_boxplot_stats(
    payload: BoxPlotRequest,
    db: Session = Depends(get_db_session),
) -> BoxPlotResponse:
    return await asyncio.to_thread(BoxPlotService(db).compute, payload)
