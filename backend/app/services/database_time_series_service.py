"""Coverage-aware TimescaleDB/PI resolver for the time-series endpoint."""
from __future__ import annotations

import asyncio
import logging
import math
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any, Optional

from sqlalchemy import text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import Result
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import TextClause

from app.core.config import settings
from app.core.exceptions import HistoricalDataNotLoadedError, QueryLimitExceededError, TimeRangeInvalidError, ValidationError
from app.models.pi_tag import PiTag
from app.models.section import Section
from app.models.sip_source import SipSource
from app.models.postgres import PiIngestionState, PiSample
from app.models.section_analysis_tag import SectionAnalysisTag
from app.models.variable_type import VariableFilterDataType
from app.schemas.filters import FilterRuleRequest
from app.repositories.pi_tag_repository import PiTagRepository
from app.schemas.pi import (
    AnalysisFilterRequest,
    QueryExecutionMetadata,
    TimeSeries,
    TimeSeriesPoint,
    TimeSeriesRequest,
    TimeSeriesSeries,
    determine_series_data_type,
    is_string_tag,
)
from app.services.cache import LruCache
from app.services.coverage_service import CoverageService
from app.services.filter_rules_service import (
    ReferenceIntervalResolver,
    build_filter_rule_sql,
    build_quality_sql,
    filter_python_items,
    quality_matches_cagg,
    quality_flags_tuple,
    resolve_rule_tag_id,
    resolve_timezone,
)
from app.services.string_filter_parser import ExactMatch, RangeMatch, WildcardMatch, parse_string_filter
from app.services.sip_oracle_service import SipOracleService

logger = logging.getLogger("pi_analytics_data.service.timescaledb")

_PLOT_AGGREGATES: tuple[tuple[int, str, str], ...] = (
    (10, "pi_recorded_plot_10s", "10s"),
    (60, "pi_recorded_plot_1m", "1m"),
    (300, "pi_recorded_plot_5m", "5m"),
    (3600, "pi_recorded_plot_hourly", "1h"),
    (86400, "pi_recorded_plot_daily", "1d"),
)
_WEIGHTED_PLOT_AVERAGE_SQL = (
    "sum(avg_value * sample_count) / NULLIF(sum(sample_count), 0)"
)


def _execute_filtered_sql(db: Session, sql: TextClause, params: dict[str, Any]) -> Result:
    db.execute(text("SET LOCAL statement_timeout = '60000'"))
    try:
        return db.execute(sql, params)
    except DBAPIError as exc:
        msg = str(exc).lower()
        sqlstate = getattr(getattr(exc, "orig", None), "sqlstate", None)
        if "statement timeout" in msg or "canceling statement" in msg or sqlstate == "57014":
            raise QueryLimitExceededError(
                "A consulta filtrada excedeu o tempo limite. Reduza o período ou simplifique os filtros."
            ) from exc
        raise


@dataclass
class _SharedReferenceIntervals:
    """Reuse each reference rule and effective window within one request."""

    db: Session
    shared_references: set[tuple[int, int]]
    values: dict[tuple[int, int, datetime, datetime], str] = field(default_factory=dict)

    @classmethod
    def for_tags(cls, db: Session, tags: list[PiTag], rules: list[FilterRuleRequest]) -> _SharedReferenceIntervals:
        uses: Counter[tuple[int, int]] = Counter()
        for idx, rule in enumerate(rules):
            if rule.kind not in {"numeric", "text", "excludeValue"}:
                continue
            for tag in tags:
                reference_id = resolve_rule_tag_id(rule, tag.section_id)
                if reference_id is not None and reference_id != tag.id:
                    uses[idx, reference_id] += 1
        return cls(db, {reference for reference, count in uses.items() if count > 1})

    def resolve(
        self, start: datetime, end: datetime, rule_index: int, reference_id: int,
        cte: str, name: str, params: dict[str, Any],
    ) -> Optional[str]:
        if (rule_index, reference_id) not in self.shared_references:
            return None
        key = (rule_index, reference_id, start.astimezone(timezone.utc), end.astimezone(timezone.utc))
        if key not in self.values:
            # Round-trip the PostgreSQL multirange without changing its bounds or precision.
            sql = text(f"WITH {cte} SELECT CAST(mr AS text) FROM {name}")
            self.values[key] = _execute_filtered_sql(
                self.db, sql, {**params, "start": start, "end": end},
            ).scalar_one()
        return self.values[key]


@dataclass(frozen=True)
class DynamicPlotPlan:
    view_name: Optional[str]
    source_bucket_seconds: Optional[int]
    display_bucket_seconds: Optional[int]
    use_raw: bool
    raw_point_count: int


@dataclass(frozen=True)
class PlotReadResult:
    points: list[TimeSeriesPoint]
    segments: list[dict[str, Any]]
    uncovered: list[dict[str, Any]]


_timescaledb_query_cache = LruCache[tuple[Any, ...], TimeSeries](
    max_size=settings.timescaledb_query_cache_max_entries,
    default_ttl_seconds=settings.timescaledb_query_cache_ttl_seconds,
)


def invalidate_time_series_cache(tag_ids: list[int], start: datetime, end: datetime) -> int:
    """Invalidate cached visual queries intersecting persisted history."""
    affected = set(tag_ids)
    start_utc = start.astimezone(timezone.utc)
    end_utc = end.astimezone(timezone.utc)

    def intersects(key: tuple[Any, ...]) -> bool:
        if len(key) < 5 or not str(key[0]).startswith("timescaledb-dynamic-v"):
            return False
        cached_tags = set(key[1])
        cached_start, cached_end = key[2], key[3]
        return bool(affected & cached_tags) and cached_start < end_utc and cached_end > start_utc

    return _timescaledb_query_cache.remove_where(intersects)


def _interval_seconds(interval: Optional[str]) -> Optional[int]:
    if not interval:
        return None
    unit = interval[-1]
    amount = int(interval[:-1])
    return amount * {"s": 1, "m": 60, "h": 3600, "d": 86400}[unit]


def _format_interval(seconds: Optional[int]) -> Optional[str]:
    if seconds is None:
        return None
    if seconds % 86400 == 0:
        return f"{seconds // 86400}d"
    if seconds % 3600 == 0:
        return f"{seconds // 3600}h"
    if seconds % 60 == 0:
        return f"{seconds // 60}m"
    return f"{seconds}s"


def _plot_aggregate_for(request: TimeSeriesRequest, *, postgres: bool) -> tuple[str, str] | None:
    """Select the Plot aggregate used for every visual query on Postgres."""
    if not postgres:
        return None
    duration = request.end_time - request.start_time
    if duration <= timedelta(hours=6):
        return "pi_recorded_plot_10s", "10s"
    if duration <= timedelta(days=2):
        return "pi_recorded_plot_1m", "1m"
    if duration <= timedelta(days=14):
        return "pi_recorded_plot_5m", "5m"
    if duration <= timedelta(days=31):
        return "pi_recorded_plot_hourly", "1h"
    return "pi_recorded_plot_daily", "1d"


def _dynamic_plot_plan(
    duration: timedelta,
    target_points_per_tag: int,
    raw_point_count: int,
    raw_point_limit: int,
    available_aggregates: tuple[tuple[int, str, str], ...] = _PLOT_AGGREGATES,
) -> DynamicPlotPlan:
    """Choose raw data or the closest lossless aggregate below the ideal bucket."""
    ideal_seconds = max(1, int(math.ceil(duration.total_seconds() / target_points_per_tag)))
    if raw_point_count <= raw_point_limit:
        return DynamicPlotPlan(None, None, None, True, raw_point_count)

    if not available_aggregates:
        return DynamicPlotPlan(None, None, None, True, raw_point_count)
    eligible = [entry for entry in _PLOT_AGGREGATES if entry[0] <= ideal_seconds]
    expected = max(eligible or [_PLOT_AGGREGATES[0]], key=lambda entry: entry[0])
    if expected in available_aggregates:
        source_seconds, view_name, _ = expected
    else:
        # A canonical level may be absent while its migration is pending. Use
        # the closest installed level instead of failing or multiplying the
        # response size by selecting an arbitrarily fine source.
        source_seconds, view_name, _ = min(
            available_aggregates,
            key=lambda entry: abs(math.log(entry[0] / ideal_seconds)),
        )
    return DynamicPlotPlan(
        view_name=view_name,
        source_bucket_seconds=source_seconds,
        # Avoid artificial over-quantization: display bucket reproduces the target
        # resolution dynamically, bounded below by the source bucket resolution.
        display_bucket_seconds=max(source_seconds, ideal_seconds),
        use_raw=False,
        raw_point_count=raw_point_count,
    )


class DatabaseTimeSeriesService:
    """Resolve historical series from the events ingested into TimescaleDB."""

    def __init__(self, db: Session):
        self.db = db
        self.repo = PiTagRepository(db)

    async def _fetch_with_sip(self, request: TimeSeriesRequest, **kwargs: Any) -> TimeSeries:
        from app.core.exceptions import NotFoundError

        if request.mode != "recorded":
            raise ValidationError("Fontes SIP aceitam somente modo Recorded.")
        if request.analysis_filters:
            raise ValidationError("Filtros de análise da seção não são suportados para fontes SIP.")
        if request.start_time >= request.end_time:
            raise TimeRangeInvalidError("O início deve ser anterior ao fim.")
        pi_ids = [tag_id for tag_id in request.tag_ids if tag_id > 0]
        sip_ids = [tag_id for tag_id in request.tag_ids if tag_id < 0]
        pi_result = await self.fetch_time_series(request.model_copy(update={"tag_ids": pi_ids}), **kwargs) if pi_ids else None
        sip_series: list[TimeSeriesSeries] = []
        any_truncated = False
        for tag_id in sip_ids:
            source = self.db.get(SipSource, -tag_id)
            if source is None or not source.active:
                raise NotFoundError("Fonte SIP não encontrada.", details={"source_id": -tag_id})
            if request.section_id is not None and source.section_id not in (None, request.section_id):
                raise ValidationError("A fonte SIP não pertence à seção selecionada.")
            from app.services.sip_reload_service import has_coverage, stored_rows
            from app.services.sip_oracle_service import period_sql
            if has_coverage(self.db, source, request.start_time, request.end_time):
                row_limit = settings.sip_oracle_max_rows
                rows = stored_rows(self.db, source.id, request.start_time, request.end_time, row_limit + 1)
                truncated = len(rows) > row_limit
                if truncated:
                    rows = rows[-row_limit:]
            else:
                rows, truncated = await asyncio.to_thread(
                    SipOracleService().fetch_rows,
                    period_sql(source.sql_text),
                    source.timestamp_column,
                    source.value_column,
                    request.start_time,
                    request.end_time,
                )
            any_truncated = any_truncated or truncated
            sip_series.append(TimeSeriesSeries(
                tag_id=tag_id,
                tag_name=f"SIP:{source.id}",
                display_name=source.name,
                data_type="REAL",
                points=[TimeSeriesPoint(timestamp=timestamp, value=value) for timestamp, value in rows],
                source_point_count=len(rows),
                returned_point_count=len(rows),
                truncated=truncated,
            ))
        series_by_id = {series.tag_id: series for series in (pi_result.series if pi_result else []) + sip_series}
        metadata = pi_result.query_execution if pi_result else QueryExecutionMetadata()
        metadata.source = "hybrid" if pi_result else "sip"
        if not pi_result:
            metadata.effective_source_mode = "SIP_RECORDED"
            metadata.effective_interval = "recorded"
        metadata.visual_total_points = sum(len(item.points) for item in series_by_id.values())
        metadata.truncated = bool(metadata.truncated or any_truncated)
        return TimeSeries(
            start_time=request.start_time,
            end_time=request.end_time,
            mode=request.mode,
            series=[series_by_id[tag_id] for tag_id in request.tag_ids],
            errors=pi_result.errors if pi_result else [],
            query_execution=metadata,
        )

    def _available_plot_aggregates(self) -> tuple[tuple[int, str, str], ...]:
        if self.db.bind is None or self.db.bind.dialect.name != "postgresql":
            return ()
        names = tuple(row[0] for row in self.db.execute(text("""
            SELECT name
            FROM (VALUES
              ('pi_recorded_plot_10s'),
              ('pi_recorded_plot_1m'),
              ('pi_recorded_plot_5m'),
              ('pi_recorded_plot_hourly'),
              ('pi_recorded_plot_daily')
            ) AS candidates(name)
            WHERE to_regclass(name) IS NOT NULL
        """)).fetchall())
        return tuple(entry for entry in _PLOT_AGGREGATES if entry[1] in names)

    async def fetch_time_series(self, request: TimeSeriesRequest, **_kwargs: Any) -> TimeSeries:
        if request.mode != "recorded":
            raise ValidationError("/api/time-series aceita somente eventos RECORDED.")
        if any(tag_id < 0 for tag_id in request.tag_ids):
            return await self._fetch_with_sip(request, **_kwargs)
        if request.start_time >= request.end_time:
            raise TimeRangeInvalidError("O inicio deve ser anterior ao fim.")
        if len(request.tag_ids) > 100:
            raise QueryLimitExceededError("Quantidade de tags excede o limite configurado.")
        tags = []
        for tag_id in request.tag_ids:
            tag = self.repo.get(tag_id)
            if tag is None:
                from app.core.exceptions import NotFoundError
                raise NotFoundError("Tag local nao encontrada.", details={"pi_tag_id": tag_id})
            if not tag.active:
                from app.core.exceptions import TagInactiveError
                raise TagInactiveError(details={"pi_tag_id": tag_id})
            tag._meta_unit = tag.engineering_unit or (tag.variable_type.default_unit if tag.variable_type else None)
            tags.append(tag)

        active_filters = [f for f in (request.analysis_filters or []) if self._is_filter_active(f)]
        active_rules = list(request.filter_rules or [])
        thickness_rules = []
        if active_rules:
            section_ids = {tag.section_id for tag in tags if tag.section_id is not None}
            if request.section_id is not None:
                section_ids.add(request.section_id)
            thickness_ids = {
                section.thickness_tag_id
                for section in self.db.query(Section).filter(Section.id.in_(section_ids))
                if section.thickness_tag_id is not None
            }
            thickness_rules = [
                rule for rule in active_rules
                if rule.kind == "numeric" and rule.tag_id in thickness_ids
            ]
        preserve_recorded_points = bool(thickness_rules) and not _kwargs.get("use_filtered_plot", False)
        custom_quality = not quality_matches_cagg(request.quality_filter, request.ignore_bad_quality)
        has_server_filters = bool(active_filters or active_rules or custom_quality)
        mark_server_filtered = bool(active_filters or active_rules or request.quality_filter is not None)
        tz_name, _ = resolve_timezone(request.timezone)

        postgres = self.db.bind is not None and self.db.bind.dialect.name == "postgresql"
        available_plot_aggregates = self._available_plot_aggregates() if postgres else ()
        plot_aggregate = _plot_aggregate_for(request, postgres=postgres) if not has_server_filters else None
        if plot_aggregate and plot_aggregate[0] not in {entry[1] for entry in available_plot_aggregates}:
            desired_seconds = _interval_seconds(plot_aggregate[1]) or 1
            replacement = min(
                available_plot_aggregates,
                key=lambda entry: abs(math.log(entry[0] / desired_seconds)),
                default=None,
            )
            plot_aggregate = (replacement[1], replacement[2]) if replacement else None
        dynamic_requested = postgres and request.target_points_per_tag is not None and not has_server_filters
        server_filtered_visual = (
            postgres and request.target_points_per_tag is not None
            and has_server_filters and not preserve_recorded_points
        )

        # Historical queries always read RECORDED samples. Visual CAGGs are
        # derived from this same source; request interval cannot select legacy
        # Any returned coverage is RECORDED; legacy modes are never consulted.
        requested_mode, interval_seconds = "RECORDED", None

        effective_end = request.end_time
        freshness_metadata: dict[str, Any] = {}
        if request.relative_period:
            effective_end, freshness_metadata = self._resolve_relative_end(
                request,
                tags,
                requested_mode,
                interval_seconds,
                allow_stale=plot_aggregate is not None or server_filtered_visual,
                check_coverage=plot_aggregate is None and not server_filtered_visual,
            )

        filter_sql = ""
        filter_params: dict[str, Any] = {}
        if active_filters:
            filter_sql, filter_params = self._build_dynamic_filters(
                request.section_id, active_filters, mode=requested_mode
            )

        effective_target_points: Optional[int] = None
        dynamic_plan: Optional[DynamicPlotPlan] = None
        raw_visual = False
        cache_key: Optional[tuple[Any, ...]] = None
        tag_plans: dict[int, DynamicPlotPlan] = {}
        raw_point_count_by_tag: dict[str, int] = {}
        source_aggregate_by_tag: dict[str, Optional[str]] = {}
        source_bucket_seconds_by_tag: dict[str, Optional[int]] = {}
        display_bucket_seconds_by_tag: dict[str, Optional[int]] = {}
        returned_points_by_tag: dict[str, int] = {}

        if server_filtered_visual:
            effective_target_points = min(
                max(100, request.target_points_per_tag or settings.pi_query_visual_default_points_per_tag),
                settings.pi_query_visual_max_points_per_tag,
                max(1, settings.pi_query_visual_max_total_points // len(tags)),
            )
            cache_key = (
                "timescaledb-filtered-v3",
                tuple(sorted(request.tag_ids)),
                request.start_time.astimezone(timezone.utc),
                effective_end.astimezone(timezone.utc),
                effective_target_points,
                tz_name,
                quality_flags_tuple(request.quality_filter, request.ignore_bad_quality),
                tuple(sorted((f.variable_type_id, f.min, f.max, f.expression, f.value) for f in active_filters)),
                tuple(
                    (
                        r.kind,
                        r.tag_id,
                        tuple(sorted((r.section_tag_map or {}).items())),
                        r.operator,
                        str(r.value),
                        r.second_value,
                        r.case_sensitive,
                        r.value_type,
                        tuple(r.days or ()),
                        r.start_time,
                        r.end_time,
                        r.timezone,
                    )
                    for r in active_rules
                ),
            )
            if not bool(_kwargs.get("refresh")):
                cached = _timescaledb_query_cache.get(cache_key)
                if cached is not None:
                    result = cached
                    if result.query_execution is not None:
                        result.query_execution.cache_hit = True
                    return result

        if dynamic_requested:
            effective_target_points = min(
                max(100, request.target_points_per_tag or settings.pi_query_visual_default_points_per_tag),
                settings.pi_query_visual_max_points_per_tag,
                max(1, settings.pi_query_visual_max_total_points // len(tags)),
            )
            cache_key = (
                "timescaledb-dynamic-v3",
                tuple(sorted(request.tag_ids)),
                request.start_time.astimezone(timezone.utc),
                effective_end.astimezone(timezone.utc),
                effective_target_points,
                request.max_count,
                requested_mode,
                request.resolution_mode,
                tuple(sorted((f.variable_type_id, f.min, f.max, f.expression, f.value) for f in active_filters)),
            )
            if not bool(_kwargs.get("refresh")):
                cached = _timescaledb_query_cache.get(cache_key)
                if cached is not None:
                    # LruCache.get already returns an isolated deep copy.
                    result = cached
                    if result.query_execution is not None:
                        result.query_execution.cache_hit = True
                    return result

            # Resolution is planned independently PER TAG so adding tags never degrades another tag's detail
            for tag in tags:
                if is_string_tag(tag):
                    tag_raw_count = self._count_string_raw_points(
                        tag.id,
                        request.start_time,
                        effective_end,
                        settings.timescaledb_dynamic_raw_point_limit,
                    )
                    plan = DynamicPlotPlan(
                        use_raw=True,
                        view_name=None,
                        source_bucket_seconds=None,
                        display_bucket_seconds=None,
                        raw_point_count=tag_raw_count,
                    )
                else:
                    tag_raw_count = self._count_qualified_raw_points(
                        [tag.id],
                        request.start_time,
                        effective_end,
                        settings.timescaledb_dynamic_raw_point_limit,
                    )
                    plan = _dynamic_plot_plan(
                        effective_end - request.start_time,
                        effective_target_points,
                        tag_raw_count,
                        settings.timescaledb_dynamic_raw_point_limit,
                        available_plot_aggregates,
                    )
                tag_plans[tag.id] = plan
                raw_point_count_by_tag[tag.pi_tag_name] = tag_raw_count
                source_aggregate_by_tag[tag.pi_tag_name] = plan.view_name if not plan.use_raw else "pi_samples_timescale"
                source_bucket_seconds_by_tag[tag.pi_tag_name] = plan.source_bucket_seconds
                display_bucket_seconds_by_tag[tag.pi_tag_name] = plan.display_bucket_seconds

            # Backwards compatibility plan
            dynamic_plan = next(iter(tag_plans.values()), None)
            raw_visual = all(p.use_raw for p in tag_plans.values())
            primary_plan = next((p for p in tag_plans.values() if not p.use_raw), dynamic_plan)
            if primary_plan is not None and primary_plan.view_name is not None and primary_plan.display_bucket_seconds is not None:
                plot_aggregate = (
                    primary_plan.view_name,
                    _format_interval(primary_plan.display_bucket_seconds) or "1s",
                )
            else:
                plot_aggregate = None

        filtered_bucket_seconds: Optional[int] = None
        if server_filtered_visual and effective_target_points:
            duration_secs = max(1.0, (effective_end - request.start_time).total_seconds())
            filtered_bucket_seconds = max(1, int(math.ceil(duration_secs / effective_target_points)))

        effective_interval = (
            (_format_interval(filtered_bucket_seconds) or "recorded")
            if server_filtered_visual
            else "recorded" if raw_visual
            else plot_aggregate[1] if plot_aggregate
            else "recorded"
        )

        series: list[TimeSeriesSeries] = []
        missing_details: list[dict[str, Any]] = []
        source_segments: list[dict[str, Any]] = []
        uncovered_intervals: list[dict[str, Any]] = []
        total_returned_points = 0
        total_real_points = 0
        total_null_points = 0
        enforce_visual_limit = bool(_kwargs.get("enforce_visual_limit", True))
        shared_intervals = _kwargs.get("_shared_reference_intervals")
        if shared_intervals is None and postgres and active_rules:
            shared_intervals = _SharedReferenceIntervals.for_tags(self.db, tags, active_rules)

        for tag in tags:
            tag_plan = tag_plans.get(tag.id)
            # The filter already treats this production attribute as a value
            # held until its next event. Render the same interval when every
            # rule depends only on that attribute's value.
            hold_thickness = (
                request.target_points_per_tag is not None
                and enforce_visual_limit
                and not active_filters
                and bool(thickness_rules)
                and all(
                    rule.kind == "numeric" and rule.tag_id == tag.id and not rule.section_tag_map
                    for rule in active_rules
                )
            )
            if server_filtered_visual:
                missing = CoverageService.get_missing_intervals(
                    self.db, tag.id, request.start_time, effective_end,
                    "RECORDED", None,
                )
                if missing:
                    uncovered_intervals.extend(
                        {
                            "tag_id": tag.id,
                            "start": m_start.astimezone(timezone.utc).isoformat(),
                            "end": m_end.astimezone(timezone.utc).isoformat(),
                            "reason": "uncovered_recorded_range",
                        }
                        for m_start, m_end in missing
                    )
                if hold_thickness:
                    points = self._get_filtered_raw_points(
                        tag, CoverageService.get_coverage(
                            self.db, tag.id, request.start_time, effective_end, requested_mode, None,
                        ),
                        requested_mode, request, tz_name, filter_sql, filter_params, hold_state=True,
                        shared_intervals=shared_intervals,
                    )
                    source_aggregate_by_tag[tag.pi_tag_name] = "pi_samples_timescale_filtered"
                elif determine_series_data_type(tag) != "REAL":
                    points = self._get_filtered_raw_points(
                        tag, [(request.start_time, effective_end)], requested_mode, request,
                        tz_name, filter_sql, filter_params,
                        shared_intervals=shared_intervals,
                    )
                    source_aggregate_by_tag[tag.pi_tag_name] = "pi_samples_timescale_filtered"
                else:
                    points = self._get_filtered_plot_from_raw(
                        tag,
                        request.start_time,
                        effective_end,
                        filtered_bucket_seconds or 1,
                        request,
                        tz_name,
                        filter_sql,
                        filter_params,
                        shared_intervals=shared_intervals,
                    )
                    source_aggregate_by_tag[tag.pi_tag_name] = "pi_samples_timescale_filtered"
                    display_bucket_seconds_by_tag[tag.pi_tag_name] = filtered_bucket_seconds
                if missing and points:
                    points = self._insert_coverage_sentinels(points, missing)
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            elif is_string_tag(tag) and not has_server_filters:
                missing = CoverageService.get_missing_intervals(
                    self.db, tag.id, request.start_time, effective_end,
                    "RECORDED", None,
                )
                if missing:
                    missing_details.append({
                        "tag_id": tag.id,
                        "tag_name": tag.pi_tag_name,
                        "intervals": [
                            {"start": start.astimezone(timezone.utc).isoformat(), "end": end.astimezone(timezone.utc).isoformat()}
                            for start, end in missing
                        ],
                    })
                    continue
                points = self._get_string_raw_points(tag.id, request.start_time, effective_end)
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            elif dynamic_requested and tag_plan is not None:
                if tag_plan.use_raw:
                    missing = CoverageService.get_missing_intervals(
                        self.db, tag.id, request.start_time, effective_end,
                        "RECORDED", None,
                    )
                    if missing:
                        missing_details.append({
                            "tag_id": tag.id,
                            "tag_name": tag.pi_tag_name,
                            "intervals": [
                                {"start": start.astimezone(timezone.utc).isoformat(), "end": end.astimezone(timezone.utc).isoformat()}
                                for start, end in missing
                            ],
                        })
                        continue
                    all_points = self._get_qualified_raw_points(tag.id, request.start_time, effective_end)
                    if len(all_points) > effective_target_points:
                        points = self._downsample_for_visual(all_points, effective_target_points, target_intervals=effective_target_points)
                    else:
                        points = all_points
                else:
                    plot_result = self._get_from_plot_coverage_aware(
                        tag.id,
                        request.start_time,
                        effective_end,
                        tag_plan.view_name,
                        display_bucket_seconds=tag_plan.display_bucket_seconds,
                    )
                    points = plot_result.points
                    source_segments.extend(plot_result.segments)
                    uncovered_intervals.extend(plot_result.uncovered)
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            elif raw_visual:
                missing = CoverageService.get_missing_intervals(
                    self.db, tag.id, request.start_time, effective_end,
                    "RECORDED", None,
                )
                if missing:
                    missing_details.append({
                        "tag_id": tag.id,
                        "tag_name": tag.pi_tag_name,
                        "intervals": [
                            {"start": start.astimezone(timezone.utc).isoformat(), "end": end.astimezone(timezone.utc).isoformat()}
                            for start, end in missing
                        ],
                    })
                    continue
                all_points = self._get_qualified_raw_points(tag.id, request.start_time, effective_end)
                tag_target = effective_target_points or 2000
                if len(all_points) > tag_target:
                    points = self._downsample_for_visual(all_points, tag_target, target_intervals=tag_target)
                else:
                    points = all_points
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            elif plot_aggregate:
                plot_result = self._get_from_plot_coverage_aware(
                    tag.id,
                    request.start_time,
                    effective_end,
                    plot_aggregate[0],
                    display_bucket_seconds=(
                        dynamic_plan.display_bucket_seconds if dynamic_plan is not None else None
                    ),
                )
                points = plot_result.points
                source_segments.extend(plot_result.segments)
                uncovered_intervals.extend(plot_result.uncovered)
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            else:
                covered = CoverageService.get_coverage(
                    self.db, tag.id, request.start_time, effective_end,
                    requested_mode, interval_seconds,
                )
                missing = CoverageService.get_missing_intervals(
                    self.db, tag.id, request.start_time, effective_end,
                    requested_mode, interval_seconds,
                )
                if missing:
                    missing_details.append({
                        "tag_id": tag.id,
                        "tag_name": tag.pi_tag_name,
                        "intervals": [
                            {"start": start.astimezone(timezone.utc).isoformat(), "end": end.astimezone(timezone.utc).isoformat()}
                            for start, end in missing
                        ],
                    })
                    continue
                if postgres and has_server_filters:
                    points = self._get_filtered_raw_points(
                        tag, covered, requested_mode, request, tz_name, filter_sql, filter_params,
                        include_gaps=enforce_visual_limit,
                        hold_state=hold_thickness,
                        shared_intervals=shared_intervals,
                        row_limit=(
                            settings.pi_query_visual_max_total_points - total_returned_points + 1
                            if enforce_visual_limit and preserve_recorded_points and request.target_points_per_tag is not None
                            else None
                        ),
                    )
                else:
                    points = self._get_from_db(
                        tag.id,
                        covered,
                        requested_mode,
                        filter_sql=filter_sql,
                        filter_params=filter_params,
                    )
                    source_points = points
                    if request.quality_filter is not None:
                        ex_bad, ex_quest, ex_sub = quality_flags_tuple(
                            request.quality_filter, request.ignore_bad_quality
                        )
                        points = [
                            p
                            for p in points
                            if (not ex_bad or p.good)
                            and (not ex_quest or not p.questionable)
                            and (not ex_sub or not p.substituted)
                        ]
                    if active_rules:
                        points = filter_python_items(
                            self.db,
                            tag.id,
                            tag.section_id,
                            points,
                            get_ts=lambda p: p.timestamp,
                            get_val=lambda p: p.value,
                            rules=active_rules,
                            start=request.start_time,
                            end=effective_end,
                            default_tz=tz_name,
                        )
                    if request.target_points_per_tag is not None and (active_rules or request.quality_filter is not None):
                        accepted_times = {point.timestamp for point in points}
                        points = []
                        previous_accepted = False
                        for point in source_points:
                            accepted = point.timestamp in accepted_times
                            if accepted:
                                points.append(point)
                            elif previous_accepted:
                                points.append(self._filter_gap_marker(point.timestamp))
                            previous_accepted = accepted
                returned_points_by_tag[tag.pi_tag_name] = len(points)
            if (
                not preserve_recorded_points and not dynamic_requested and not server_filtered_visual
                and request.max_count and len(points) > request.max_count
            ):
                # Manual (non-dynamic) mode keeps its documented max_count
                # contract; the dynamic path never reaches this truncation.
                remaining = request.max_count
                for index, point in enumerate(points):
                    if point.is_render_sentinel:
                        continue
                    if remaining == 0:
                        points = points[:index]
                        break
                    remaining -= 1
            total_returned_points += len(points)
            total_real_points += sum(point.value is not None for point in points)
            total_null_points += sum(point.value is None for point in points)
            if enforce_visual_limit and total_returned_points > settings.pi_query_visual_max_total_points:
                if postgres and preserve_recorded_points and request.target_points_per_tag is not None:
                    # Keep exact events when they fit. On overflow, aggregate each
                    # surviving run separately so no bucket spans a rejected interval.
                    return await self.fetch_time_series(request, **{
                        **_kwargs, "use_filtered_plot": True,
                        "_shared_reference_intervals": shared_intervals,
                    })
                raise QueryLimitExceededError(
                    "Quantidade de pontos excede o limite visual da requisição.",
                    details={
                        "returned": total_returned_points,
                        "limit": settings.pi_query_visual_max_total_points,
                    },
                )
            series.append(self._build_series(tag, points))

        if missing_details:
            raise HistoricalDataNotLoadedError(details={
                "affected_tags": missing_details,
                "mode": request.mode,
                "resolution": effective_interval,
                "requested_resolution": "recorded",
                "effective_resolution": effective_interval,
                "canonical_resolutions": None,
                "requested_period": {
                    "start": request.start_time.astimezone(timezone.utc).isoformat(),
                    "end": request.end_time.astimezone(timezone.utc).isoformat(),
                },
                "reload_available": True,
            })

        partial = bool(uncovered_intervals)
        has_cagg = bool(plot_aggregate) or any(not p.use_raw for p in tag_plans.values())
        has_raw = raw_visual or any(p.use_raw for p in tag_plans.values())
        query_execution: dict[str, Any] = {
            "strategy": (
                "timescaledb_recorded" if preserve_recorded_points
                else "timescaledb_continuous_aggregate" if has_cagg else "timescaledb_direct"
            ),
            "source": "timescaledb",
            "effective_source_mode": "RECORDED" if (has_cagg or has_raw) else requested_mode,
            "complete": not partial,
            "partial": partial,
            "status": "PARTIAL" if partial else "COMPLETE",
            "effective_interval": effective_interval,
            "points_returned": total_returned_points,
            "real_points": total_real_points,
            "null_points": total_null_points,
            "source_segments": source_segments,
            "uncovered_intervals": uncovered_intervals,
            "cache_hit": False if (dynamic_requested or server_filtered_visual) else None,
            "server_filters_applied": True if mark_server_filtered else None,
        }
        if server_filtered_visual:
            query_execution.update({
                "requested_target_points_per_tag": request.target_points_per_tag,
                "effective_target_points_per_tag": effective_target_points,
                "dynamic_bucket_seconds": filtered_bucket_seconds,
                "sampled": any(not is_string_tag(t) for t in tags),
                "source_aggregate_by_tag": source_aggregate_by_tag,
                "display_bucket_seconds_by_tag": display_bucket_seconds_by_tag,
                "returned_points_by_tag": returned_points_by_tag,
            })
        if plot_aggregate:
            query_execution.update({
                "plot_aggregate": plot_aggregate[0],
                "sampled": True,
            })
        if dynamic_plan is not None:
            query_execution.update({
                "requested_target_points_per_tag": request.target_points_per_tag,
                "effective_target_points_per_tag": effective_target_points,
                "raw_point_count": sum(raw_point_count_by_tag.values()),
                "dynamic_bucket_seconds": dynamic_plan.display_bucket_seconds,
                "sampled": any(not p.use_raw for p in tag_plans.values()),
                "raw_point_count_by_tag": raw_point_count_by_tag,
                "source_aggregate_by_tag": source_aggregate_by_tag,
                "source_bucket_seconds_by_tag": source_bucket_seconds_by_tag,
                "display_bucket_seconds_by_tag": display_bucket_seconds_by_tag,
                "returned_points_by_tag": returned_points_by_tag,
            })
        query_execution.update(freshness_metadata)

        result = TimeSeries(
            start_time=request.start_time.astimezone(timezone.utc),
            end_time=effective_end.astimezone(timezone.utc),
            mode="recorded",
            series=series,
            errors=[],
            query_execution=query_execution,
        )
        if cache_key is not None:
            _timescaledb_query_cache.set(
                cache_key,
                result.model_copy(deep=True),
                ttl_seconds=settings.timescaledb_query_cache_ttl_seconds,
            )
        return result

    def _resolve_relative_end(
        self,
        request: TimeSeriesRequest,
        tags: list[PiTag],
        mode: str,
        interval_seconds: Optional[int],
        *,
        allow_stale: bool = False,
        check_coverage: bool = True,
    ) -> tuple[datetime, dict[str, Any]]:
        """Validate a relative period against the common ingestion watermark.

        Relative requests may end at the last common watermark only when the
        covered prefix is continuous and the worker is within its configured
        freshness tolerance. Absolute requests never use this shortening path.
        """
        requested_end = request.end_time.astimezone(timezone.utc)
        rows: list[PiIngestionState] = []
        try:
            for tag in tags:
                query = self.db.query(PiIngestionState).filter(PiIngestionState.tag_id == tag.id)
                if hasattr(PiIngestionState, "source_mode"):
                    query = query.filter(PiIngestionState.source_mode == mode)
                row = query.order_by(PiIngestionState.updated_at.desc()).first()
                if row is None or row.watermark_ts is None:
                    raise HistoricalDataNotLoadedError(details={"reload_available": True, "reason": "INGESTION_WATERMARK_UNAVAILABLE"})
                rows.append(row)
        except HistoricalDataNotLoadedError:
            raise
        except Exception as exc:
            logger.warning("Could not read ingestion watermark for relative query: %s", exc)
            raise HistoricalDataNotLoadedError(details={"reload_available": True, "reason": "INGESTION_WATERMARK_UNAVAILABLE"}) from exc

        watermark = min(row.watermark_ts.astimezone(timezone.utc) for row in rows)
        effective_end = min(requested_end, watermark)
        lag_seconds = max(0.0, (requested_end - watermark).total_seconds())
        stale = lag_seconds > settings.ingestion_freshness_tolerance_seconds
        internal_missing: list[dict[str, Any]] = []
        if check_coverage and effective_end > request.start_time:
            for tag in tags:
                missing = CoverageService.get_missing_intervals(
                    self.db, tag.id, request.start_time, effective_end, mode, interval_seconds,
                )
                if missing:
                    internal_missing.append({"tag_id": tag.id, "intervals": [
                        {"start": start.isoformat(), "end": end.isoformat()}
                        for start, end in missing
                    ]})
        if (stale and not allow_stale) or internal_missing or effective_end <= request.start_time:
            raise HistoricalDataNotLoadedError(details={
                "reload_available": True,
                "reason": "STALE_INGESTION" if stale else "INTERNAL_COVERAGE_GAP" if internal_missing else "INGESTION_WATERMARK_UNAVAILABLE",
                "affected_tags": internal_missing,
                "requested_end": requested_end.isoformat(),
                "data_available_until": watermark.isoformat(),
                "freshness_lag_seconds": lag_seconds,
            })
        return effective_end, {
            "requested_end": requested_end,
            "effective_end": effective_end,
            "data_available_until": watermark,
            "freshness_lag_seconds": lag_seconds,
            "is_stale": stale,
        }

    def _downsample_for_visual(
        self,
        points: list[TimeSeriesPoint],
        max_points: int,
        target_intervals: Optional[int] = None,
    ) -> list[TimeSeriesPoint]:
        """Bucket reduction preserving real event timestamps.

        Each bucket contributes first, min, max and last events with their
        original timestamps; duplicates of the same event are collapsed and
        the result is ordered chronologically (not first->min->max->last).
        """
        if max_points <= 0 or len(points) <= max_points:
            return points
        # Sort a copy: never depend on implicit DB ordering.
        ordered = sorted(points, key=lambda p: p.timestamp)
        start = ordered[0].timestamp
        duration = (ordered[-1].timestamp - start).total_seconds()
        buckets = max(1, target_intervals if target_intervals is not None else max_points // 4)
        if duration <= 0:
            # Degenerate window: keep chronological first/last and extremes
            # with real timestamps; the timestamp map deduplicates events.
            width = 1e-9
        else:
            width = max(duration / buckets, 1e-9)
        selected: dict = {}
        for point in ordered:
            index = min(int((point.timestamp - start).total_seconds() / width), buckets - 1)
            current = selected.get(index)
            if current is None:
                selected[index] = {"first": point, "last": point, "min": point, "max": point}
                continue
            if point.timestamp < current["first"].timestamp:
                current["first"] = point
            if point.timestamp > current["last"].timestamp:
                current["last"] = point
            if isinstance(point.value, (int, float)) and not isinstance(point.value, bool) and (
                not isinstance(current["min"].value, (int, float))
                or isinstance(current["min"].value, bool)
                or point.value < current["min"].value
            ):
                current["min"] = point
            if isinstance(point.value, (int, float)) and not isinstance(point.value, bool) and (
                not isinstance(current["max"].value, (int, float))
                or isinstance(current["max"].value, bool)
                or point.value > current["max"].value
            ):
                current["max"] = point
        unique: dict = {}
        for bucket in selected.values():
            for point in (bucket["first"], bucket["min"], bucket["max"], bucket["last"]):
                unique[point.timestamp] = point
        return [unique[ts] for ts in sorted(unique)]

    @staticmethod
    def _is_filter_active(f: AnalysisFilterRequest) -> bool:
        if f.min is not None or f.max is not None:
            return True
        if f.expression is not None and f.expression.strip() and f.expression.strip() != "ALL":
            return True
        if f.value in ("ON", "OFF"):
            return True
        if f.value is not None and f.value.strip() and f.value.strip() != "ALL":
            return True
        return False

    def _build_dynamic_filters(
        self,
        section_id: Optional[int],
        active_filters: list[AnalysisFilterRequest],
        mode: str,
    ) -> tuple[str, dict[str, Any]]:
        if not section_id:
            raise ValidationError("section_id é obrigatório para filtros dinâmicos de análise.")

        filter_clauses: list[str] = []
        filter_params: dict[str, Any] = {}

        for idx, f in enumerate(active_filters):
            analysis_tag = (
                self.db.query(SectionAnalysisTag)
                .filter(
                    SectionAnalysisTag.section_id == section_id,
                    SectionAnalysisTag.variable_type_id == f.variable_type_id,
                )
                .first()
            )
            if not analysis_tag:
                raise ValidationError(
                    f"Tipo de variável (ID {f.variable_type_id}) não está vinculado à seção {section_id}.",
                    details={"variable_type_id": f.variable_type_id, "section_id": section_id},
                )

            filter_tag_id = analysis_tag.pi_tag_id
            vtype = analysis_tag.variable_type
            data_type = vtype.filter_data_type if vtype else VariableFilterDataType.REAL

            tag_param = f"f_tag_{idx}"
            filter_params[tag_param] = filter_tag_id

            if data_type == VariableFilterDataType.REAL:
                if f.min is not None and f.max is not None and f.min > f.max:
                    raise ValidationError("Valor mínimo não pode ser maior que o valor máximo.")
                real_clauses = ["value_double IS NOT NULL"]
                if f.min is not None:
                    pname = f"f_min_{idx}"
                    filter_params[pname] = f.min
                    real_clauses.append(f"value_double >= :{pname}")
                if f.max is not None:
                    pname = f"f_max_{idx}"
                    filter_params[pname] = f.max
                    real_clauses.append(f"value_double <= :{pname}")
                if f.min is None and f.max is None:
                    val_str = (f.value or f.expression or "").strip()
                    if val_str and val_str != "ALL":
                        try:
                            pname = f"f_exact_{idx}"
                            filter_params[pname] = float(val_str)
                            real_clauses.append(f"value_double = :{pname}")
                        except ValueError:
                            pass
                if len(real_clauses) == 1:
                    continue
                cond_sql = " AND ".join(real_clauses)

            elif data_type == VariableFilterDataType.DIGITAL:
                val = (f.value or f.expression or "").strip().upper()
                if val == "ON":
                    cond_sql = "value_boolean IS TRUE"
                elif val == "OFF":
                    cond_sql = "value_boolean IS FALSE"
                else:
                    continue

            elif data_type == VariableFilterDataType.STRING:
                expr = (f.value if (f.value and f.value != "ALL") else (f.expression or "")).strip()
                if not expr or expr == "ALL":
                    continue
                try:
                    ast_tokens = parse_string_filter(expr)
                except ValueError as exc:
                    raise ValidationError(str(exc)) from exc

                str_clauses: list[str] = []
                for j, token in enumerate(ast_tokens):
                    if isinstance(token, ExactMatch):
                        pname = f"f_str_{idx}_{j}"
                        filter_params[pname] = token.value
                        str_clauses.append(f"LOWER(value_text) = LOWER(:{pname})")
                    elif isinstance(token, WildcardMatch):
                        pname = f"f_like_{idx}_{j}"
                        filter_params[pname] = token.pattern
                        str_clauses.append(f"LOWER(value_text) LIKE LOWER(:{pname}) ESCAPE '\\'")
                    elif isinstance(token, RangeMatch):
                        if token.values is not None:
                            val_pnames = []
                            for k, v in enumerate(token.values):
                                vpname = f"f_rng_{idx}_{j}_{k}"
                                filter_params[vpname] = v.lower()
                                val_pnames.append(f":{vpname}")
                            str_clauses.append(f"LOWER(value_text) IN ({', '.join(val_pnames)})")
                        else:
                            range_parts = []
                            if token.prefix:
                                pname = f"f_rpref_{idx}_{j}"
                                escaped = token.prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
                                filter_params[pname] = escaped
                                range_parts.append(f"LOWER(value_text) LIKE LOWER(:{pname}) ESCAPE '\\'")
                            if token.padding > 0:
                                plen_name = f"f_rlen_{idx}_{j}"
                                filter_params[plen_name] = len(token.prefix) + token.padding
                                range_parts.append(f"LENGTH(value_text) = :{plen_name}")
                            pos_name = f"f_rpos_{idx}_{j}"
                            filter_params[pos_name] = len(token.prefix) + 1
                            s_name = f"f_rstart_{idx}_{j}"
                            filter_params[s_name] = token.start
                            e_name = f"f_rend_{idx}_{j}"
                            filter_params[e_name] = token.end
                            range_parts.append(f"CAST(SUBSTR(value_text, :{pos_name}) AS INTEGER) BETWEEN :{s_name} AND :{e_name}")
                            str_clauses.append(f"({' AND '.join(range_parts)})")

                if str_clauses:
                    cond_sql = f"value_text IS NOT NULL AND ({' OR '.join(str_clauses)})"
                else:
                    continue
            else:
                continue

            subquery = f"""
                AND ts IN (
                    SELECT ts FROM pi_samples_timescale
                    WHERE tag_id = :{tag_param}
                      AND source_mode = :mode
                      AND ts >= :start AND ts < :end
                      AND ({cond_sql})
                )
            """
            filter_clauses.append(subquery)

        return "\n".join(filter_clauses), filter_params

    def _get_from_db(
        self,
        tag_id: int,
        intervals: list[tuple[datetime, datetime]],
        mode: str,
        filter_sql: str = "",
        filter_params: Optional[dict[str, Any]] = None,
    ) -> list[TimeSeriesPoint]:
        if not intervals:
            return []
        points: list[TimeSeriesPoint] = []
        for start, end in intervals:
            params = {"tag_id": tag_id, "mode": mode, "start": start, "end": end}
            if filter_params:
                params.update(filter_params)
            rows = self.db.execute(text(
                f"""
                SELECT ts, value_double, value_boolean, value_text, value_type,
                       good, questionable, substituted
                FROM pi_samples_timescale
                WHERE tag_id = :tag_id AND source_mode = :mode
                  AND ts >= :start AND ts < :end
                  {filter_sql}
                ORDER BY ts ASC
                """
            ), params).fetchall()
            for row in rows:
                points.append(TimeSeriesPoint(
                    timestamp=row[0],
                    value=self._value(row[1], row[2], row[3], row[4]),
                    good=bool(row[5]),
                    questionable=bool(row[6]),
                    substituted=bool(row[7]),
                ))
        return points

    def _count_qualified_raw_points(
        self,
        tag_ids: list[int],
        start: datetime,
        end: datetime,
        limit: int,
    ) -> int:
        """Count only far enough to decide whether the raw visual path is safe."""
        return int(self.db.execute(text("""
            SELECT count(*)
            FROM (
                SELECT 1
                FROM pi_samples_timescale
                WHERE tag_id = ANY(CAST(:tag_ids AS integer[]))
                  AND ts >= :start
                  AND ts < :end
                  AND source_mode = 'RECORDED'
                  AND value_type IN ('double', 'float', 'int')
                  AND value_double IS NOT NULL
                  AND good IS TRUE
                  AND questionable IS FALSE
                  AND substituted IS FALSE
                LIMIT :probe_limit
            ) AS qualified
        """), {
            "tag_ids": tag_ids,
            "start": start,
            "end": end,
            "probe_limit": limit + 1,
        }).scalar_one())

    def _get_qualified_raw_points(
        self,
        tag_id: int,
        start: datetime,
        end: datetime,
    ) -> list[TimeSeriesPoint]:
        rows = self.db.execute(text("""
            SELECT ts, value_double, good, questionable, substituted
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id
              AND ts >= :start
              AND ts < :end
              AND source_mode = 'RECORDED'
              AND value_type IN ('double', 'float', 'int')
              AND value_double IS NOT NULL
              AND good IS TRUE
              AND questionable IS FALSE
              AND substituted IS FALSE
            ORDER BY ts ASC
        """), {"tag_id": tag_id, "start": start, "end": end}).fetchall()
        return [
            TimeSeriesPoint(
                timestamp=row[0],
                value=float(row[1]),
                good=bool(row[2]),
                questionable=bool(row[3]),
                substituted=bool(row[4]),
            )
            for row in rows
        ]

    def _get_from_plot(
        self,
        tag_id: int,
        start: datetime,
        end: datetime,
        view_name: str,
        *,
        display_bucket_seconds: Optional[int] = None,
    ) -> list[TimeSeriesPoint]:
        """Read only buckets that contain real qualified samples.

        Missing materialization and real event gaps are deliberately absent
        here.  The caller adds a minimal null marker at discontinuities; it
        never manufactures numeric values.
        """
        source_interval_seconds = {
            "pi_recorded_plot_10s": 10,
            "pi_recorded_plot_1m": 60,
            "pi_recorded_plot_5m": 300,
            "pi_recorded_plot_hourly": 3600,
            "pi_recorded_plot_daily": 86400,
        }.get(view_name)
        if source_interval_seconds is None:
            raise ValueError(f"Unsupported Plot aggregate: {view_name}")
        bucket_seconds = max(source_interval_seconds, int(display_bucket_seconds or source_interval_seconds))
        interval = f"{bucket_seconds} seconds"
        rows = self.db.execute(text(f"""
            WITH populated AS (
              SELECT
                time_bucket(INTERVAL '{interval}', bucket, origin := CAST(:start AS timestamptz)) AS bucket,
                min(min_value) AS min_value,
                max(max_value) AS max_value,
                first(first_value, bucket) FILTER (WHERE sample_count > 0) AS first_value,
                last(last_value, bucket) FILTER (WHERE sample_count > 0) AS last_value,
                {_WEIGHTED_PLOT_AVERAGE_SQL} AS avg_value,
                min(first_ts) AS first_ts,
                max(last_ts) AS last_ts,
                sum(sample_count) AS sample_count
              FROM {view_name}
              WHERE tag_id = :tag_id
                AND bucket >= CAST(:start AS timestamptz)
                AND bucket < CAST(:end AS timestamptz)
              GROUP BY time_bucket(INTERVAL '{interval}', bucket, origin := CAST(:start AS timestamptz))
            ), extrema AS (
              SELECT
                populated.bucket,
                min(sample.ts) FILTER (WHERE sample.value_double = populated.min_value) AS min_ts,
                min(sample.ts) FILTER (WHERE sample.value_double = populated.max_value) AS max_ts
              FROM populated
              JOIN pi_samples_timescale AS sample
                ON time_bucket(INTERVAL '{interval}', sample.ts, origin := CAST(:start AS timestamptz)) = populated.bucket
              WHERE populated.sample_count > 0
                AND sample.tag_id = :tag_id
                AND sample.source_mode = 'RECORDED'
                AND sample.value_type IN ('double', 'float', 'int')
                AND sample.value_double IS NOT NULL
                AND sample.good IS TRUE
                AND sample.questionable IS FALSE
                AND sample.substituted IS FALSE
                AND sample.ts >= CAST(:start AS timestamptz)
                AND sample.ts < CAST(:end AS timestamptz)
              GROUP BY populated.bucket
            )
            SELECT
              populated.*,
              extrema.min_ts,
              extrema.max_ts
            FROM populated
            LEFT JOIN extrema ON extrema.bucket = populated.bucket
            ORDER BY populated.bucket ASC
        """), {"tag_id": tag_id, "start": start, "end": end}).fetchall()
        points: list[TimeSeriesPoint] = []
        for row in rows:
            avg_value = float(row[5]) if row[5] is not None else None
            points.append(TimeSeriesPoint(
                timestamp=row[0],
                value=avg_value if avg_value is not None else row[4],
                plot_min=float(row[1]) if row[1] is not None else None,
                plot_max=float(row[2]) if row[2] is not None else None,
                plot_first=float(row[3]) if row[3] is not None else None,
                plot_last=float(row[4]) if row[4] is not None else None,
                plot_avg=avg_value,
                plot_first_ts=row[6],
                plot_last_ts=row[7],
                plot_sample_count=int(row[8]) if row[8] is not None else None,
                is_gapfilled=False,
                plot_min_ts=row[9],
                plot_max_ts=row[10],
                has_previous_value=None,
            ))
        return points

    def _get_from_plot_coverage_aware(
        self,
        tag_id: int,
        start: datetime,
        end: datetime,
        preferred_view: str,
        *,
        display_bucket_seconds: Optional[int] = None,
    ) -> PlotReadResult:
        """Compose a preferred CAGG with coarser historical CAGGs.

        Each source is used only from its first real bucket onward.  Earlier
        history falls back to progressively coarser materialized aggregates.
        Any uncovered prefix/suffix is explicit and forces PARTIAL.
        """
        installed = list(self._available_plot_aggregates())
        by_name = {name: (seconds, label) for seconds, name, label in installed}
        if preferred_view not in by_name:
            return PlotReadResult([], [], [{"tag_id": tag_id, "start": start, "end": end, "reason": "aggregate_unavailable"}])
        preferred_seconds = by_name[preferred_view][0]
        candidates = [(s, n, l) for s, n, l in installed if s >= preferred_seconds]
        candidates.sort(key=lambda item: item[0])
        cursor = start
        collected: list[tuple[TimeSeriesPoint, int]] = []
        segments: list[dict[str, Any]] = []

        # Find real bounds once. A tag without buckets is not considered
        # covered merely because the aggregate has a global watermark.
        bounds: dict[str, tuple[datetime, datetime] | None] = {}
        for _, name, _ in candidates:
            row = self.db.execute(text(f"""
                SELECT min(bucket), max(bucket)
                FROM {name}
                WHERE tag_id = :tag_id AND bucket >= :start AND bucket < :end
            """), {"tag_id": tag_id, "start": start, "end": end}).one()
            bounds[name] = (row[0], row[1]) if row[0] is not None else None

        # Plan coverage segments from finest (preferred) to coarsest:
        # Finer preferred data takes precedence for its entire covered range.
        # Coarser sources cover older history only where the finer source has no data.
        uncovered_intervals: list[tuple[datetime, datetime]] = [(start, end)]
        planned_segments: list[tuple[datetime, datetime, int, str, str]] = []

        for seconds, name, label in candidates:
            bound = bounds.get(name)
            if not bound or bound[0] is None:
                continue
            c_start, c_end = bound
            cov_end = min(end, c_end + timedelta(seconds=seconds))
            new_uncovered: list[tuple[datetime, datetime]] = []
            for u_start, u_end in uncovered_intervals:
                seg_start = max(u_start, c_start)
                seg_end = min(u_end, cov_end)
                if seg_start < seg_end:
                    planned_segments.append((seg_start, seg_end, seconds, name, label))
                    if u_start < seg_start:
                        new_uncovered.append((u_start, seg_start))
                    if seg_end < u_end:
                        new_uncovered.append((seg_end, u_end))
                else:
                    new_uncovered.append((u_start, u_end))
            uncovered_intervals = new_uncovered

        # Any interval not covered by any materialized aggregate falls back to bounded raw plot
        for u_start, u_end in uncovered_intervals:
            if u_start < u_end:
                raw_bucket = max(preferred_seconds, int(display_bucket_seconds or preferred_seconds))
                raw_points = self._get_from_raw_plot(tag_id, u_start, u_end, raw_bucket)
                if raw_points:
                    collected.extend((point, raw_bucket) for point in raw_points)
                    segments.append({
                        "tag_id": tag_id,
                        "start": u_start,
                        "end": u_end,
                        "source": "pi_samples_timescale",
                        "interval": _format_interval(raw_bucket),
                    })

        # Query planned CAGG segments
        planned_segments.sort(key=lambda item: item[0])
        for seg_start, seg_end, seconds, name, label in planned_segments:
            read_bucket = display_bucket_seconds if name == preferred_view else seconds
            points = self._get_from_plot(tag_id, seg_start, seg_end, name, display_bucket_seconds=read_bucket)
            if not points:
                continue
            collected.extend((point, int(read_bucket or seconds)) for point in points)
            segments.append({
                "tag_id": tag_id,
                "start": seg_start,
                "end": seg_end,
                "source": name,
                "interval": _format_interval(read_bucket),
            })
            cursor = max(cursor, seg_end)

        collected = list({point.timestamp: (point, bucket) for point, bucket in collected}.values())
        collected.sort(key=lambda item: item[0].timestamp)
        uncovered: list[dict[str, Any]] = []
        # CAGG bucket bounds describe materialized events, not acquisition
        # coverage. In particular, a COMPLETE or EMPTY_CONFIRMED interval may
        # contain no buckets and is still fully trustworthy.
        coverage_missing = CoverageService.get_missing_intervals(
            self.db, tag_id, start, end, "RECORDED", None
        )
        uncovered = [
            {"tag_id": tag_id, "start": missing_start, "end": missing_end, "reason": "uncovered_coverage"}
            for missing_start, missing_end in coverage_missing
        ]

        if not collected:
            return PlotReadResult([], segments, uncovered)

        collected.sort(key=lambda item: item[0].timestamp)
        points = [point for point, _ in collected]
        points = self._insert_coverage_sentinels(points, coverage_missing)

        # A zoom may begin in a confirmed event-free interval. Include the
        # preceding real sample as render context, without persisting it.
        if not any(point.timestamp <= start for point in points):
            seed = self._get_recorded_boundary_seed(tag_id, start)
            if seed is not None and not CoverageService.get_missing_intervals(
                self.db, tag_id, seed.timestamp, start, "RECORDED", None
            ):
                seed.is_boundary_seed = True
                points.insert(0, seed)

        return PlotReadResult(points, segments, uncovered)

    @staticmethod
    def _plot_event_bounds(point: TimeSeriesPoint) -> tuple[datetime, datetime]:
        """Return real event bounds represented by a raw point or Plot bucket."""
        timestamps = [
            value
            for value in (point.plot_first_ts, point.plot_min_ts, point.plot_max_ts, point.plot_last_ts)
            if value is not None
        ]
        if not timestamps:
            timestamps = [point.timestamp]
        return min(timestamps), max(timestamps)

    @classmethod
    def _insert_coverage_sentinels(
        cls,
        points: list[TimeSeriesPoint],
        uncovered: list[tuple[datetime, datetime]],
    ) -> list[TimeSeriesPoint]:
        """Break only where an explicit uncovered interval lies between events."""
        if len(points) < 2 or not uncovered:
            return points
        result: list[TimeSeriesPoint] = []
        for index, point in enumerate(points):
            result.append(point)
            if index + 1 >= len(points):
                continue
            _, left_end = cls._plot_event_bounds(point)
            right_start, _ = cls._plot_event_bounds(points[index + 1])
            if right_start <= left_end:
                continue
            gap = next(
                (
                    (gap_start, gap_end)
                    for gap_start, gap_end in uncovered
                    if gap_start < right_start and gap_end > left_end
                ),
                None,
            )
            if gap is None:
                continue
            gap_start, _ = gap
            marker_ts = max(left_end + timedelta(microseconds=1), gap_start)
            if marker_ts >= right_start:
                marker_ts = left_end + (right_start - left_end) / 2
            if not left_end < marker_ts < right_start:
                continue
            result.append(TimeSeriesPoint(
                timestamp=marker_ts,
                value=None,
                good=False,
                is_gapfilled=False,
                is_render_sentinel=True,
            ))
        return result

    def _get_recorded_boundary_seed(self, tag_id: int, start: datetime) -> Optional[TimeSeriesPoint]:
        row = self.db.execute(text("""
            SELECT ts, value_double, value_boolean, value_text, value_type,
                   good, questionable, substituted
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id
              AND ts < :start
              AND source_mode = 'RECORDED'
            ORDER BY ts DESC
            LIMIT 1
        """), {"tag_id": tag_id, "start": start}).first()
        if row is None:
            return None
        return TimeSeriesPoint(
            timestamp=row[0],
            value=self._value(row[1], row[2], row[3], row[4]),
            good=bool(row[5]),
            questionable=bool(row[6]),
            substituted=bool(row[7]),
            is_boundary_seed=True,
        )

    def _get_from_raw_plot(
        self, tag_id: int, start: datetime, end: datetime, bucket_seconds: int
    ) -> list[TimeSeriesPoint]:
        """Bounded raw fallback aggregated in SQL without gap filling."""
        interval = f"{max(1, bucket_seconds)} seconds"
        rows = self.db.execute(text(f"""
            SELECT time_bucket(INTERVAL '{interval}', ts, origin := CAST(:start AS timestamptz)) AS bucket,
                   min(value_double), max(value_double),
                   first(value_double, ts), last(value_double, ts),
                   avg(value_double), min(ts), max(ts), count(*)
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id
              AND ts >= :start AND ts < :end
              AND source_mode = 'RECORDED'
              AND value_type IN ('double', 'float', 'int')
              AND value_double IS NOT NULL
              AND good IS TRUE AND questionable IS FALSE AND substituted IS FALSE
            GROUP BY time_bucket(INTERVAL '{interval}', ts, origin := CAST(:start AS timestamptz))
            ORDER BY bucket
        """), {"tag_id": tag_id, "start": start, "end": end}).fetchall()
        return [TimeSeriesPoint(
            timestamp=row[0], value=float(row[5]),
            plot_min=float(row[1]), plot_max=float(row[2]),
            plot_first=float(row[3]), plot_last=float(row[4]), plot_avg=float(row[5]),
            plot_first_ts=row[6], plot_last_ts=row[7], plot_sample_count=int(row[8]),
            is_gapfilled=False,
        ) for row in rows]

    @staticmethod
    def _filtered_sample_ctes(
        tag: PiTag,
        request: TimeSeriesRequest,
        tz_name: str,
        filter_sql: str,
        *,
        numeric_only: bool = False,
        hold_state: bool = False,
        reference_intervals: Optional[ReferenceIntervalResolver] = None,
        prune_reference_gaps: bool = True,
    ) -> tuple[str, dict[str, Any]]:
        continuity: list[str] = []
        ctes, multiranges, predicates, params = build_filter_rule_sql(
            tag.id, tag.section_id, request.filter_rules or [], tz_name,
            continuity=continuity, reference_intervals=reference_intervals,
        )
        window_start = "CAST(:start AS timestamptz)"
        if hold_state:
            ctes.append(f"""
                previous_sample AS (
                    SELECT ts FROM pi_samples_timescale
                    WHERE tag_id = :tag_id AND source_mode = :mode AND ts < {window_start}
                    ORDER BY ts DESC LIMIT 1
                )
            """)
            window_start = f"COALESCE((SELECT ts FROM previous_sample), {window_start})"
        prune_reference_gaps = bool(multiranges) and prune_reference_gaps and not hold_state
        range_filter = ""
        boundary_samples = ""
        if multiranges:
            intersection = " * ".join(f"{name}.mr" for name in multiranges)
            ctes.append(f"cf_combined AS (SELECT ({intersection}) AS mr FROM {' CROSS JOIN '.join(multiranges)})")
            range_filter = "AND s.ts <@ (SELECT mr FROM cf_combined)"
            continuity.append("tstzrange(s.previous_ts, s.ts, '[]') <@ (SELECT mr FROM cf_combined)")
            if not prune_reference_gaps:
                predicates.append(range_filter)

        quality_sql = build_quality_sql("s", request.quality_filter, request.ignore_bad_quality)
        value_sql = (
            "AND s.value_type IN ('double', 'float', 'int') AND s.value_double IS NOT NULL"
            if numeric_only else ""
        )
        if prune_reference_gaps:
            # A rejected run contributes at most its first event. Keep all
            # events inside the ranges for quality and other per-sample rules.
            # An empty gap remains empty so lag() can produce the midpoint.
            ctes.append("""
                reference_gaps AS (
                    SELECT upper(bounds) AS gap_start,
                           lead(lower(bounds), 1, CAST(:end AS timestamptz))
                               OVER (ORDER BY lower(bounds)) AS gap_end
                    FROM cf_combined CROSS JOIN LATERAL unnest(mr) AS iv(bounds)
                )
            """)
            boundary_samples = f"""
                UNION ALL
                SELECT rejected.ts, NULL, NULL, NULL, NULL, FALSE, FALSE, FALSE, FALSE
                FROM reference_gaps g
                CROSS JOIN LATERAL (
                    SELECT s.ts
                    FROM pi_samples_timescale AS s
                    WHERE s.tag_id = :tag_id AND s.source_mode = :mode
                      AND s.ts >= g.gap_start AND s.ts < g.gap_end
                      AND s.ts >= CAST(:start AS timestamptz) AND s.ts < CAST(:end AS timestamptz)
                      {value_sql}
                    ORDER BY s.ts
                    LIMIT 1
                ) AS rejected
                WHERE g.gap_start < g.gap_end
            """
        continuity_sql = " AND ".join(continuity) or "TRUE"
        rule_sql = " ".join(predicates)
        hold_until_sql = "lead(ts, 1, CAST(:end AS timestamptz)) OVER chronological AS valid_until," if hold_state else ""
        valid_until_field = "valid_until," if hold_state else ""
        ctes.extend([
            f"""
            evaluated AS (
                SELECT s.ts, s.value_double, s.value_boolean, s.value_text, s.value_type,
                       s.good, s.questionable, s.substituted,
                       COALESCE(TRUE {quality_sql} {filter_sql} {rule_sql}, FALSE) AS accepted
                FROM pi_samples_timescale AS s
                WHERE s.tag_id = :tag_id
                  AND s.source_mode = :mode
                  AND s.ts >= {window_start}
                  AND s.ts < CAST(:end AS timestamptz)
                  {value_sql}
                  {range_filter if prune_reference_gaps else ""}
                {boundary_samples}
            )
            """,
            f"""
            ordered AS (
                SELECT *, {hold_until_sql}
                       lag(ts) OVER chronological AS previous_ts,
                       lag(accepted) OVER chronological AS previous_accepted
                FROM evaluated
                WINDOW chronological AS (ORDER BY ts)
            )
            """,
            f"""
            transitions AS (
                SELECT ts, value_double, value_boolean, value_text, value_type,
                       good, questionable, substituted, accepted, {valid_until_field}
                       CASE
                           WHEN previous_accepted AND NOT accepted THEN ts
                           WHEN previous_accepted AND accepted AND NOT ({continuity_sql})
                               THEN previous_ts + (ts - previous_ts) / 2
                       END AS gap_ts
                FROM ordered AS s
            )
            """,
        ])
        return ", ".join(ctes), params

    @staticmethod
    def _filter_gap_marker(timestamp: datetime) -> TimeSeriesPoint:
        return TimeSeriesPoint(timestamp=timestamp, value=None, good=False, is_render_sentinel=True)

    def _get_filtered_plot_from_raw(
        self,
        tag: PiTag,
        start: datetime,
        end: datetime,
        bucket_seconds: int,
        request: TimeSeriesRequest,
        tz_name: str,
        filter_sql: str,
        filter_params: dict[str, Any],
        *,
        shared_intervals: Optional[_SharedReferenceIntervals] = None,
    ) -> list[TimeSeriesPoint]:
        """Single-pass filtered Plot bucket query using tstzmultirange + first/last extrema."""
        interval = f"{max(1, bucket_seconds)} seconds"
        ctes, rule_params = self._filtered_sample_ctes(
            tag, request, tz_name, filter_sql, numeric_only=True,
            reference_intervals=partial(shared_intervals.resolve, start, end) if shared_intervals else None,
        )
        params = {"tag_id": tag.id, "mode": "RECORDED", "start": start, "end": end, **filter_params, **rule_params}
        sql = text(
            f"""
            WITH {ctes},
            segmented AS (
                SELECT *, count(gap_ts) OVER (ORDER BY ts) AS segment
                FROM transitions
            ),
            buckets AS (
                SELECT
                    time_bucket(INTERVAL '{interval}', ts, origin := CAST(:start AS timestamptz)) AS bucket,
                    min(value_double) AS min_value, max(value_double) AS max_value,
                    first(value_double, ts) AS first_value, last(value_double, ts) AS last_value,
                    avg(value_double) AS avg_value, min(ts) AS first_ts, max(ts) AS last_ts,
                    count(*)::bigint AS sample_count,
                    first(ts, value_double) AS min_ts, last(ts, value_double) AS max_ts
                FROM segmented
                WHERE accepted
                GROUP BY 1, segment
            )
            SELECT *, FALSE AS gap FROM buckets
            UNION ALL
            SELECT gap_ts, NULL, NULL, NULL, NULL, NULL, gap_ts, NULL, NULL, NULL, NULL, TRUE
            FROM transitions WHERE gap_ts IS NOT NULL
            ORDER BY first_ts
            """
        )
        rows = _execute_filtered_sql(self.db, sql, params).fetchall()
        return [
            self._filter_gap_marker(row[0]) if row[11] else TimeSeriesPoint(
                timestamp=row[0],
                value=float(row[5]),
                plot_min=float(row[1]),
                plot_max=float(row[2]),
                plot_first=float(row[3]),
                plot_last=float(row[4]),
                plot_avg=float(row[5]),
                plot_first_ts=row[6],
                plot_last_ts=row[7],
                plot_sample_count=int(row[8]),
                is_gapfilled=False,
                plot_min_ts=row[9],
                plot_max_ts=row[10],
            )
            for row in rows
        ]

    def _get_filtered_raw_points(
        self,
        tag: PiTag,
        intervals: list[tuple[datetime, datetime]],
        mode: str,
        request: TimeSeriesRequest,
        tz_name: str,
        filter_sql: str,
        filter_params: dict[str, Any],
        *,
        include_gaps: bool = True,
        row_limit: Optional[int] = None,
        hold_state: bool = False,
        shared_intervals: Optional[_SharedReferenceIntervals] = None,
    ) -> list[TimeSeriesPoint]:
        if not intervals:
            return []
        points: list[TimeSeriesPoint] = []
        sample_source = "transitions" if include_gaps else "ordered" if hold_state else "evaluated"
        valid_until_sql = "valid_until" if hold_state else "NULL"
        intersects_window_sql = "AND valid_until > CAST(:start AS timestamptz)" if hold_state else ""
        gap_rows = """
            UNION ALL
            SELECT gap_ts, NULL, NULL, NULL, NULL, FALSE, FALSE, FALSE, TRUE, NULL
            FROM transitions WHERE gap_ts IS NOT NULL
        """ if include_gaps else ""
        for iv_start, iv_end in intervals:
            remaining = None if row_limit is None else row_limit - len(points)
            if remaining == 0:
                break
            ctes, rule_params = self._filtered_sample_ctes(
                tag, request, tz_name, filter_sql, hold_state=hold_state,
                reference_intervals=partial(shared_intervals.resolve, iv_start, iv_end) if shared_intervals else None,
            )
            sql = text(f"""
                WITH {ctes}
                SELECT ts, value_double, value_boolean, value_text, value_type,
                       good, questionable, substituted, FALSE AS gap, {valid_until_sql}
                FROM {sample_source}
                WHERE accepted {intersects_window_sql}
                {gap_rows}
                ORDER BY ts
                LIMIT :remaining_rows
            """)
            params = {
                "remaining_rows": remaining,
                "tag_id": tag.id,
                "mode": mode,
                "start": iv_start,
                "end": iv_end,
                **filter_params,
                **rule_params,
            }
            rows = _execute_filtered_sql(self.db, sql, params).fetchall()
            for row in rows:
                if row[8]:
                    points.append(self._filter_gap_marker(row[0]))
                    continue
                points.append(
                    TimeSeriesPoint(
                        timestamp=max(row[0], iv_start) if hold_state else row[0],
                        is_boundary_seed=hold_state and row[0] < iv_start,
                        valid_until=row[9],
                        value=self._value(row[1], row[2], row[3], row[4]),
                        good=bool(row[5]),
                        questionable=bool(row[6]),
                        substituted=bool(row[7]),
                    )
                )
        return points

    @staticmethod
    def _value(value_double: Any, value_boolean: Any, value_text: Any, value_type: str) -> Any:
        if value_type == "boolean":
            return bool(value_boolean) if value_boolean is not None else None
        if value_type in {"double", "float", "int"}:
            return float(value_double) if value_double is not None else None
        return str(value_text) if value_text is not None else None

    def _store_gap(
        self,
        tag: PiTag,
        points: list[TimeSeriesPoint],
        start: datetime,
        end: datetime,
        mode: str,
        interval_seconds: Optional[int],
    ) -> None:
        points = self._clip_points(points, start, end)
        points = list({point.timestamp.astimezone(timezone.utc): point for point in points}.values())
        if not points:
            CoverageService.record_coverage(self.db, tag.id, start, end, mode, interval_seconds, pi_web_id=tag.pi_web_id)
            return
        records = [self._record(tag.id, point, mode) for point in points]
        insert_factory = pg_insert if self.db.bind is not None and self.db.bind.dialect.name == "postgresql" else sqlite_insert
        for offset in range(0, len(records), 500):
            stmt = insert_factory(PiSample).values(records[offset:offset + 500])
            stmt = stmt.on_conflict_do_update(
                index_elements=["tag_id", "ts", "source_mode"],
                set_={
                    "value_type": stmt.excluded.value_type,
                    "value_double": stmt.excluded.value_double,
                    "value_text": stmt.excluded.value_text,
                    "value_boolean": stmt.excluded.value_boolean,
                    "good": stmt.excluded.good,
                    "questionable": stmt.excluded.questionable,
                    "substituted": stmt.excluded.substituted,
                    "source_mode": stmt.excluded.source_mode,
                    "ingested_at": stmt.excluded.ingested_at,
                },
            )
            self.db.execute(stmt)
        CoverageService.record_coverage(self.db, tag.id, start, end, mode, interval_seconds, pi_web_id=tag.pi_web_id)

    @staticmethod
    def _clip_points(
        points: list[TimeSeriesPoint],
        start: datetime,
        end: datetime,
    ) -> list[TimeSeriesPoint]:
        """Keep returned points aligned with the half-open coverage interval."""
        start_utc = start.astimezone(timezone.utc)
        end_utc = end.astimezone(timezone.utc)
        return [
            point for point in points
            if start_utc <= point.timestamp.astimezone(timezone.utc) < end_utc
        ]

    @staticmethod
    def _record(tag_id: int, point: TimeSeriesPoint, mode: str) -> dict[str, Any]:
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
            "source_mode": mode,
        }

    def _count_string_raw_points(
        self,
        tag_id: int,
        start: datetime,
        end: datetime,
        limit: int,
    ) -> int:
        """Count raw string points up to probe limit."""
        return int(self.db.execute(text("""
            SELECT count(*)
            FROM (
                SELECT 1
                FROM pi_samples_timescale
                WHERE tag_id = :tag_id
                  AND ts >= :start
                  AND ts < :end
                  AND source_mode = 'RECORDED'
                LIMIT :probe_limit
            ) AS probe
        """), {
            "tag_id": tag_id,
            "start": start,
            "end": end,
            "probe_limit": limit + 1,
        }).scalar_one())

    def _get_string_raw_points(
        self,
        tag_id: int,
        start: datetime,
        end: datetime,
    ) -> list[TimeSeriesPoint]:
        """Fetch all recorded points for a string tag, preserving exact text, empty strings, duplicates, quality and order."""
        rows = self.db.execute(text("""
            SELECT ts, value_double, value_boolean, value_text, value_type,
                   good, questionable, substituted
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id
              AND ts >= :start
              AND ts < :end
              AND source_mode = 'RECORDED'
            ORDER BY ts ASC
        """), {"tag_id": tag_id, "start": start, "end": end}).fetchall()
        return [
            TimeSeriesPoint(
                timestamp=row[0],
                value=self._value(row[1], row[2], row[3], row[4]),
                good=bool(row[5]),
                questionable=bool(row[6]),
                substituted=bool(row[7]),
            )
            for row in rows
        ]

    @staticmethod
    def _build_series(tag: PiTag, points: list[TimeSeriesPoint]) -> TimeSeriesSeries:
        eq_code = tag.equipment.code if getattr(tag, "equipment", None) and hasattr(tag.equipment, "code") and isinstance(tag.equipment.code, str) else None
        sec_code = tag.section.code if getattr(tag, "section", None) and hasattr(tag.section, "code") and isinstance(tag.section.code, str) else None
        vt_code = tag.variable_type.code if getattr(tag, "variable_type", None) and hasattr(tag.variable_type, "code") and isinstance(tag.variable_type.code, str) else None
        meta_unit = getattr(tag, "_meta_unit", None)
        unit = meta_unit if isinstance(meta_unit, str) else (tag.engineering_unit if isinstance(getattr(tag, "engineering_unit", None), str) else None)
        return TimeSeriesSeries(
            tag_id=tag.id,
            tag_name=tag.pi_tag_name,
            display_name=tag.display_name,
            equipment=eq_code,
            section=sec_code,
            variable_type=vt_code,
            unit=unit,
            data_type=determine_series_data_type(tag),
            points=points,
            source_point_count=len(points),
            returned_point_count=len(points),
            sampled=False,
            truncated=False,
        )
