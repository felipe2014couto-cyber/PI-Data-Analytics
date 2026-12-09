"""Server-side Box Plot statistical aggregation service."""
from __future__ import annotations

import math
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any, Optional, Sequence
from zoneinfo import ZoneInfo

from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.exceptions import (
    NotFoundError,
    QueryLimitExceededError,
    TagInactiveError,
    TimeRangeInvalidError,
    ValidationError,
)
from app.models.pi_tag import PiTag
from app.models.postgres import PiSample
from app.models.sip_source import SipSource
from app.repositories.pi_tag_repository import PiTagRepository
from app.schemas.boxplot import (
    BoxPlotBucket,
    BoxPlotExecutionMetadata,
    BoxPlotGroupBy,
    BoxPlotRequest,
    BoxPlotResponse,
    BoxPlotSeries,
    BoxPlotSource,
)
from app.services.database_time_series_service import (
    DatabaseTimeSeriesService,
    _SharedReferenceIntervals,
)
from app.services.filter_rules_service import (
    build_filter_rule_sql,
    build_quality_sql,
    filter_python_items,
    quality_flags_tuple,
    quality_matches_cagg,
    resolve_timezone,
)
from app.services.sip_oracle_service import SipOracleService, period_sql
from app.services.sip_reload_service import has_coverage, stored_rows

_MONTH_ABBR = (
    "Jan",
    "Fev",
    "Mar",
    "Abr",
    "Mai",
    "Jun",
    "Jul",
    "Ago",
    "Set",
    "Out",
    "Nov",
    "Dez",
)
_VALID_GROUP_TRUNC: dict[BoxPlotGroupBy, Optional[str]] = {
    "none": None,
    "day": "day",
    "week": "week",
    "month": "month",
    "quarter": "quarter",
}
_BOXPLOT_LATERAL_MAX_RANGES = 256


def _finite_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    try:
        parsed = float(val)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def _truncate_local(dt_local: datetime, group_by: BoxPlotGroupBy) -> datetime:
    base = dt_local.replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=None)
    if group_by == "day":
        return base
    if group_by == "week":
        return base - timedelta(days=base.weekday())
    if group_by == "month":
        return base.replace(day=1)
    if group_by == "quarter":
        quarter_month = ((base.month - 1) // 3) * 3 + 1
        return base.replace(month=quarter_month, day=1)
    return base


def _bucket_bounds_and_labels(
    grp: Optional[datetime],
    group_by: BoxPlotGroupBy,
    tz: ZoneInfo,
    req_start: datetime,
    req_end: datetime,
) -> tuple[str, str, datetime, datetime]:
    if group_by == "none" or grp is None:
        return "all", "Período inteiro", req_start, req_end

    local_naive = grp.replace(tzinfo=None)
    if group_by == "day":
        next_local = local_naive + timedelta(days=1)
        key = local_naive.strftime("%Y-%m-%d")
        label = local_naive.strftime("%d/%m/%Y")
    elif group_by == "week":
        next_local = local_naive + timedelta(days=7)
        iso = local_naive.isocalendar()
        key = f"{iso.year}-W{iso.week:02d}"
        label = f"S{iso.week:02d}/{iso.year}"
    elif group_by == "month":
        if local_naive.month == 12:
            next_local = local_naive.replace(year=local_naive.year + 1, month=1, day=1)
        else:
            next_local = local_naive.replace(month=local_naive.month + 1, day=1)
        key = f"{local_naive.year:04d}-{local_naive.month:02d}"
        label = f"{_MONTH_ABBR[local_naive.month - 1]}/{local_naive.year}"
    elif group_by == "quarter":
        q = (local_naive.month - 1) // 3 + 1
        if q == 4:
            next_local = local_naive.replace(year=local_naive.year + 1, month=1, day=1)
        else:
            next_local = local_naive.replace(month=local_naive.month + 3, day=1)
        key = f"{local_naive.year:04d}-Q{q}"
        label = f"T{q}/{local_naive.year}"
    else:
        return "all", "Período inteiro", req_start, req_end

    bucket_start = local_naive.replace(tzinfo=tz).astimezone(timezone.utc)
    bucket_end = next_local.replace(tzinfo=tz).astimezone(timezone.utc)
    return key, label, bucket_start, bucket_end


def _linear_quantile(sorted_vals: Sequence[float], prob: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        raise ValueError("Quantile requires at least one value.")
    pos = (n - 1) * prob
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(sorted_vals[lo])
    weight = pos - lo
    return float(sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * weight)


def _downsample_outliers(sorted_outliers: Sequence[float], limit: int) -> tuple[list[float], bool]:
    total = len(sorted_outliers)
    if limit <= 0:
        return [], total > 0
    if total <= limit:
        return list(sorted_outliers), False
    if limit == 1:
        return [float(sorted_outliers[0])], True
    indices = sorted(
        {
            round(i * (total - 1) / (limit - 1))
            for i in range(limit)
        }
    )
    return [float(sorted_outliers[idx]) for idx in indices], True


def _build_python_bucket(
    values: Sequence[float],
    *,
    key: str,
    label: str,
    bucket_start: datetime,
    bucket_end: datetime,
    max_outliers: int,
) -> BoxPlotBucket:
    sorted_vals = sorted(float(v) for v in values)
    cnt = len(sorted_vals)
    q1 = _linear_quantile(sorted_vals, 0.25)
    median = _linear_quantile(sorted_vals, 0.50)
    q3 = _linear_quantile(sorted_vals, 0.75)
    iqr = max(0.0, q3 - q1)
    lf = q1 - 1.5 * iqr
    uf = q3 + 1.5 * iqr
    inliers = [v for v in sorted_vals if lf <= v <= uf]
    all_outliers = [v for v in sorted_vals if v < lf or v > uf]
    lower_whisker = inliers[0] if inliers else q1
    upper_whisker = inliers[-1] if inliers else q3
    mean = sum(sorted_vals) / cnt
    stddev = (
        math.sqrt(sum((v - mean) ** 2 for v in sorted_vals) / (cnt - 1))
        if cnt >= 2
        else None
    )
    sampled_outliers, truncated = _downsample_outliers(all_outliers, max_outliers)
    outlier_pct = round((len(all_outliers) / cnt) * 100.0, 4) if cnt > 0 else 0.0
    return BoxPlotBucket(
        key=key,
        label=label,
        bucket_start=bucket_start,
        bucket_end=bucket_end,
        count=cnt,
        min=sorted_vals[0],
        lower_whisker=lower_whisker,
        q1=q1,
        median=median,
        q3=q3,
        upper_whisker=upper_whisker,
        max=sorted_vals[-1],
        mean=mean,
        stddev=stddev,
        iqr=iqr,
        lower_fence=lf,
        upper_fence=uf,
        outlier_count=len(all_outliers),
        outlier_percentage=outlier_pct,
        outliers=sampled_outliers,
        outliers_truncated=truncated,
    )


def _build_toolkit_buckets(
    rows: Sequence[Any],
    request: BoxPlotRequest,
    tz: ZoneInfo,
) -> list[BoxPlotBucket]:
    buckets: list[BoxPlotBucket] = []
    for row in rows:
        (
            grp,
            cnt_raw,
            mn,
            mx,
            q1,
            median,
            q3,
            mean,
            sd,
            p01,
            p05,
            p95,
            p99,
            iqr,
            lf,
            uf,
            low_rank,
            high_rank,
        ) = row
        cnt = int(cnt_raw)
        mn_f = _finite_float(mn)
        mx_f = _finite_float(mx)
        q1_f = _finite_float(q1)
        med_f = _finite_float(median)
        q3_f = _finite_float(q3)
        iqr_raw = _finite_float(iqr)
        lf_f = _finite_float(lf)
        uf_f = _finite_float(uf)
        if (
            mn_f is None
            or mx_f is None
            or q1_f is None
            or med_f is None
            or q3_f is None
            or iqr_raw is None
            or lf_f is None
            or uf_f is None
        ):
            continue
        iqr_f = max(0.0, iqr_raw)

        has_low = mn_f < lf_f
        has_high = mx_f > uf_f
        lower_whisker = min(q1_f, max(mn_f, lf_f)) if has_low else mn_f
        upper_whisker = max(q3_f, min(mx_f, uf_f)) if has_high else mx_f

        low_rank_f = _finite_float(low_rank)
        high_rank_f = _finite_float(high_rank)
        low_frac = max(0.0, low_rank_f if low_rank_f is not None else 0.0) if has_low else 0.0
        high_frac = max(0.0, 1.0 - (high_rank_f if high_rank_f is not None else 1.0)) if has_high else 0.0
        if not has_low and not has_high:
            outlier_count = 0
        else:
            min_expected = int(has_low) + int(has_high)
            outlier_count = min(cnt, max(min_expected, round(cnt * (low_frac + high_frac))))

        p01_f = _finite_float(p01)
        p05_f = _finite_float(p05)
        p95_f = _finite_float(p95)
        p99_f = _finite_float(p99)
        candidates: list[float] = []
        if has_low:
            for val in (mn_f, p01_f, p05_f):
                if val is not None and val < lf_f:
                    candidates.append(val)
        if has_high:
            for val in (p95_f, p99_f, mx_f):
                if val is not None and val > uf_f:
                    candidates.append(val)
        unique_candidates = sorted(set(candidates))
        outliers, truncated_by_limit = _downsample_outliers(
            unique_candidates, request.max_outliers_per_bucket
        )
        outliers_truncated = truncated_by_limit or (outlier_count > len(outliers))
        outlier_pct = round((outlier_count / cnt) * 100.0, 4) if cnt > 0 else 0.0

        key, label, b_start, b_end = _bucket_bounds_and_labels(
            grp, request.group_by, tz, request.start_time, request.end_time
        )
        buckets.append(
            BoxPlotBucket(
                key=key,
                label=label,
                bucket_start=b_start,
                bucket_end=b_end,
                count=cnt,
                min=mn_f,
                lower_whisker=lower_whisker,
                q1=q1_f,
                median=med_f,
                q3=q3_f,
                upper_whisker=upper_whisker,
                max=mx_f,
                mean=_finite_float(mean),
                stddev=_finite_float(sd),
                iqr=iqr_f,
                lower_fence=lf_f,
                upper_fence=uf_f,
                outlier_count=outlier_count,
                outlier_percentage=outlier_pct,
                outliers=outliers,
                outliers_truncated=outliers_truncated,
            )
        )
    return buckets


class BoxPlotService:
    """Computes Box Plot statistical buckets directly from TimescaleDB or SQLite/SIP."""

    def __init__(self, db: Session) -> None:
        self.db = db
        self.repo = PiTagRepository(db)

    def _dedup_tag_ids(self, raw_ids: Sequence[int]) -> list[int]:
        deduped: list[int] = []
        seen: set[int] = set()
        for tid in raw_ids:
            if tid not in seen:
                seen.add(tid)
                deduped.append(tid)
        if len(deduped) > settings.pi_query_max_tags:
            raise QueryLimitExceededError(
                "Quantidade de tags excede o limite configurado.",
                details={"requested": len(deduped), "limit": settings.pi_query_max_tags},
            )
        return deduped

    def _execute_sql(self, sql: Any, params: dict[str, Any]) -> Any:
        self.db.execute(text("SET LOCAL statement_timeout = '60000'"))
        try:
            return self.db.execute(sql, params)
        except DBAPIError as exc:
            msg = str(exc).lower()
            sqlstate = getattr(getattr(exc, "orig", None), "sqlstate", None)
            if "statement timeout" in msg or "canceling statement" in msg or sqlstate == "57014":
                raise QueryLimitExceededError(
                    "A consulta de Box Plot excedeu o tempo limite. Reduza o período ou simplifique os filtros."
                ) from exc
            raise

    def _resolve_combined_multirange(
        self,
        rule_ctes: list[str],
        cf_mr_names: list[str],
        params: dict[str, Any],
    ) -> tuple[str, int]:
        mr_intersect = " * ".join(f"{name}.mr" for name in cf_mr_names)
        mr_from = " CROSS JOIN ".join(cf_mr_names)
        ctes_sql = ", ".join(rule_ctes)
        sql = text(
            f"""
            WITH {ctes_sql},
            cf_combined AS (SELECT ({mr_intersect}) AS mr FROM {mr_from})
            SELECT
                CAST(mr AS text) AS mr_text,
                (SELECT count(*)::int FROM unnest(mr)) AS range_count
            FROM cf_combined
            """
        )
        row = self._execute_sql(sql, params).first()
        if not row:
            return "{}", 0
        return row[0] or "{}", int(row[1] or 0)

    def _cagg_available(self) -> bool:
        if self.db.bind is None or self.db.bind.dialect.name != "postgresql":
            return False
        return bool(
            self.db.execute(
                text("SELECT to_regclass('public.pi_recorded_stats_daily') IS NOT NULL")
            ).scalar_one()
        )

    def _compute_from_cagg(
        self,
        tag_id: int,
        request: BoxPlotRequest,
        tz: ZoneInfo,
        tz_name: str,
    ) -> list[BoxPlotBucket]:
        trunc_unit = _VALID_GROUP_TRUNC[request.group_by]
        if trunc_unit is None:
            grp_select = "NULL::timestamp AS grp"
            grp_group = "1"
        else:
            grp_select = f"date_trunc('{trunc_unit}', bucket AT TIME ZONE :tz) AS grp"
            grp_group = f"date_trunc('{trunc_unit}', bucket AT TIME ZONE :tz)"

        sql = text(
            f"""
            WITH agg AS (
                SELECT
                    {grp_select},
                    sum(sample_count)::bigint AS cnt,
                    min(min_value) AS mn,
                    max(max_value) AS mx,
                    rollup(pct_agg) AS pct,
                    rollup(stats_agg) AS st
                FROM pi_recorded_stats_daily
                WHERE tag_id = :tag_id
                  AND bucket >= time_bucket(INTERVAL '1 day', CAST(:start AS timestamptz))
                  AND bucket < CAST(:end AS timestamptz)
                GROUP BY {grp_group}
            ),
            stats AS (
                SELECT
                    grp,
                    cnt,
                    mn,
                    mx,
                    pct,
                    approx_percentile(0.25, pct) AS q1,
                    approx_percentile(0.50, pct) AS median,
                    approx_percentile(0.75, pct) AS q3,
                    average(st) AS mean,
                    stddev(st) AS sd,
                    approx_percentile(0.01, pct) AS p01,
                    approx_percentile(0.05, pct) AS p05,
                    approx_percentile(0.95, pct) AS p95,
                    approx_percentile(0.99, pct) AS p99
                FROM agg
                WHERE cnt > 0
            ),
            fences AS (
                SELECT
                    *,
                    GREATEST(0.0::double precision, q3 - q1) AS iqr
                FROM stats
            )
            SELECT
                grp,
                cnt,
                mn,
                mx,
                q1,
                median,
                q3,
                mean,
                sd,
                p01,
                p05,
                p95,
                p99,
                iqr,
                q1 - 1.5 * iqr AS lf,
                q3 + 1.5 * iqr AS uf,
                CASE
                    WHEN mn < (q1 - 1.5 * iqr)
                    THEN approx_percentile_rank(q1 - 1.5 * iqr, pct)
                    ELSE 0.0
                END AS low_rank,
                CASE
                    WHEN mx > (q3 + 1.5 * iqr)
                    THEN approx_percentile_rank(q3 + 1.5 * iqr, pct)
                    ELSE 1.0
                END AS high_rank
            FROM fences
            ORDER BY grp ASC NULLS FIRST
            """
        )

        rows = self._execute_sql(
            sql,
            {
                "tag_id": tag_id,
                "start": request.start_time,
                "end": request.end_time,
                "tz": tz_name,
            },
        ).fetchall()

        return _build_toolkit_buckets(rows, request, tz)

    def _compute_from_raw_sql(
        self,
        tag_id: int,
        tag_section_id: Optional[int],
        request: BoxPlotRequest,
        tz: ZoneInfo,
        tz_name: str,
        filter_sql: str,
        filter_params: dict[str, Any],
        shared_intervals: Optional[_SharedReferenceIntervals] = None,
    ) -> list[BoxPlotBucket]:
        trunc_unit = _VALID_GROUP_TRUNC[request.group_by]
        if trunc_unit is None:
            grp_select = "NULL::timestamp AS grp"
            grp_group = "1"
        else:
            grp_select = f"date_trunc('{trunc_unit}', s.ts AT TIME ZONE :tz) AS grp"
            grp_group = f"date_trunc('{trunc_unit}', s.ts AT TIME ZONE :tz)"

        quality_sql = build_quality_sql("s", request.quality_filter, request.ignore_bad_quality)
        rule_ctes, cf_mr_names, rule_wheres, rule_params = build_filter_rule_sql(
            tag_id,
            tag_section_id,
            request.filter_rules or [],
            tz_name,
            alias="s",
            reference_intervals=(
                partial(shared_intervals.resolve, request.start_time, request.end_time)
                if shared_intervals is not None
                else None
            ),
        )

        params: dict[str, Any] = {
            "tag_id": tag_id,
            "mode": "RECORDED",
            "start": request.start_time,
            "end": request.end_time,
            "tz": tz_name,
            **filter_params,
            **rule_params,
        }

        rules_where_sql = "\n              ".join(rule_wheres)
        finite_sql = (
            "AND s.value_double != 'NaN'::double precision\n"
            "              AND abs(s.value_double) != 'Infinity'::double precision"
        )

        if cf_mr_names:
            mr_text, range_count = self._resolve_combined_multirange(rule_ctes, cf_mr_names, params)
            if range_count == 0 or mr_text == "{}":
                return []
            params["cf_combined_mr"] = mr_text
            if range_count <= _BOXPLOT_LATERAL_MAX_RANGES:
                agg_source_sql = f"""
                FROM unnest(CAST(:cf_combined_mr AS tstzmultirange)) AS iv(bounds)
                JOIN LATERAL (
                    SELECT s.ts, s.value_double
                    FROM pi_samples_timescale AS s
                    WHERE s.tag_id = :tag_id
                      AND s.source_mode = :mode
                      AND s.ts >= lower(iv.bounds)
                      AND s.ts < upper(iv.bounds)
                      AND s.value_type IN ('double', 'float', 'int')
                      AND s.value_double IS NOT NULL
                      {finite_sql}
                      {quality_sql}
                      {filter_sql}
                      {rules_where_sql}
                ) AS s ON TRUE
                """
            else:
                agg_source_sql = f"""
                FROM pi_samples_timescale AS s
                WHERE s.tag_id = :tag_id
                  AND s.source_mode = :mode
                  AND s.ts >= CAST(:start AS timestamptz)
                  AND s.ts < CAST(:end AS timestamptz)
                  AND s.ts <@ CAST(:cf_combined_mr AS tstzmultirange)
                  AND s.value_type IN ('double', 'float', 'int')
                  AND s.value_double IS NOT NULL
                  {finite_sql}
                  {quality_sql}
                  {filter_sql}
                  {rules_where_sql}
                """
        else:
            agg_source_sql = f"""
                FROM pi_samples_timescale AS s
                WHERE s.tag_id = :tag_id
                  AND s.source_mode = :mode
                  AND s.ts >= CAST(:start AS timestamptz)
                  AND s.ts < CAST(:end AS timestamptz)
                  AND s.value_type IN ('double', 'float', 'int')
                  AND s.value_double IS NOT NULL
                  {finite_sql}
                  {quality_sql}
                  {filter_sql}
                  {rules_where_sql}
            """

        sql = text(
            f"""
            WITH agg AS (
                SELECT
                    {grp_select},
                    count(*)::bigint AS cnt,
                    min(s.value_double) AS mn,
                    max(s.value_double) AS mx,
                    percentile_agg(s.value_double) AS pct,
                    stats_agg(s.value_double) AS st
                {agg_source_sql}
                GROUP BY {grp_group}
            ),
            stats AS (
                SELECT
                    grp,
                    cnt,
                    mn,
                    mx,
                    pct,
                    approx_percentile(0.25, pct) AS q1,
                    approx_percentile(0.50, pct) AS median,
                    approx_percentile(0.75, pct) AS q3,
                    average(st) AS mean,
                    stddev(st) AS sd,
                    approx_percentile(0.01, pct) AS p01,
                    approx_percentile(0.05, pct) AS p05,
                    approx_percentile(0.95, pct) AS p95,
                    approx_percentile(0.99, pct) AS p99
                FROM agg
                WHERE cnt > 0
            ),
            fences AS (
                SELECT
                    *,
                    GREATEST(0.0::double precision, q3 - q1) AS iqr
                FROM stats
            )
            SELECT
                grp,
                cnt,
                mn,
                mx,
                q1,
                median,
                q3,
                mean,
                sd,
                p01,
                p05,
                p95,
                p99,
                iqr,
                q1 - 1.5 * iqr AS lf,
                q3 + 1.5 * iqr AS uf,
                CASE
                    WHEN mn < (q1 - 1.5 * iqr)
                    THEN approx_percentile_rank(q1 - 1.5 * iqr, pct)
                    ELSE 0.0
                END AS low_rank,
                CASE
                    WHEN mx > (q3 + 1.5 * iqr)
                    THEN approx_percentile_rank(q3 + 1.5 * iqr, pct)
                    ELSE 1.0
                END AS high_rank
            FROM fences
            ORDER BY grp ASC NULLS FIRST
            """
        )

        rows = self._execute_sql(sql, params).fetchall()
        return _build_toolkit_buckets(rows, request, tz)

    def _group_python_samples(
        self,
        samples: Sequence[tuple[datetime, float]],
        request: BoxPlotRequest,
        tz: ZoneInfo,
    ) -> list[BoxPlotBucket]:
        grouped: dict[Optional[datetime], list[float]] = {}
        for ts, val in samples:
            ts_utc = ts.replace(tzinfo=timezone.utc) if ts.tzinfo is None else ts.astimezone(timezone.utc)
            grp = None if request.group_by == "none" else _truncate_local(ts_utc.astimezone(tz), request.group_by)
            grouped.setdefault(grp, []).append(float(val))

        buckets: list[BoxPlotBucket] = []
        for grp in sorted(grouped.keys(), key=lambda d: datetime.min if d is None else d):
            vals = grouped[grp]
            key, label, b_start, b_end = _bucket_bounds_and_labels(
                grp, request.group_by, tz, request.start_time, request.end_time
            )
            buckets.append(
                _build_python_bucket(
                    vals,
                    key=key,
                    label=label,
                    bucket_start=b_start,
                    bucket_end=b_end,
                    max_outliers=request.max_outliers_per_bucket,
                )
            )
        return buckets

    def _compute_python_pi(
        self,
        tag_id: int,
        tag_section_id: Optional[int],
        request: BoxPlotRequest,
        tz: ZoneInfo,
        tz_name: str,
        filter_sql: str,
        filter_params: dict[str, Any],
    ) -> list[BoxPlotBucket]:
        exclude_bad, exclude_quest, exclude_sub = quality_flags_tuple(
            request.quality_filter, request.ignore_bad_quality
        )

        if filter_sql:
            quality_sql = build_quality_sql("s", request.quality_filter, request.ignore_bad_quality)
            params: dict[str, Any] = {
                "tag_id": tag_id,
                "mode": "RECORDED",
                "start": request.start_time,
                "end": request.end_time,
                **filter_params,
            }
            rows = self.db.execute(
                text(
                    f"""
                    SELECT s.ts, s.value_double
                    FROM pi_samples_timescale AS s
                    WHERE s.tag_id = :tag_id
                      AND s.source_mode = :mode
                      AND s.ts >= :start AND s.ts < :end
                      AND s.value_type IN ('double', 'float', 'int')
                      AND s.value_double IS NOT NULL
                      {quality_sql}
                      {filter_sql}
                    ORDER BY s.ts ASC
                    """
                ),
                params,
            ).fetchall()
            samples = [
                (r[0] if isinstance(r[0], datetime) else datetime.fromisoformat(str(r[0])), float(r[1]))
                for r in rows
            ]
        else:
            stmt = (
                select(PiSample.ts, PiSample.value_double)
                .where(
                    PiSample.tag_id == tag_id,
                    PiSample.source_mode == "RECORDED",
                    PiSample.ts >= request.start_time,
                    PiSample.ts < request.end_time,
                    PiSample.value_type.in_(("double", "float", "int")),
                    PiSample.value_double.is_not(None),
                )
                .order_by(PiSample.ts.asc())
            )
            if exclude_bad:
                stmt = stmt.where(PiSample.good.is_(True))
            if exclude_quest:
                stmt = stmt.where(PiSample.questionable.is_(False))
            if exclude_sub:
                stmt = stmt.where(PiSample.substituted.is_(False))
            rows = self.db.execute(stmt).fetchall()
            samples = [(r[0], float(r[1])) for r in rows]

        samples = filter_python_items(
            self.db,
            tag_id,
            tag_section_id,
            samples,
            get_ts=lambda item: item[0],
            get_val=lambda item: item[1],
            rules=request.filter_rules or [],
            start=request.start_time,
            end=request.end_time,
            default_tz=tz_name,
        )
        return self._group_python_samples(samples, request, tz)

    def _compute_sip(
        self,
        tag_id: int,
        request: BoxPlotRequest,
        tz: ZoneInfo,
    ) -> tuple[str, str, Optional[str], list[BoxPlotBucket]]:
        source = self.db.get(SipSource, -tag_id)
        if source is None or not source.active:
            raise NotFoundError("Fonte SIP não encontrada.", details={"source_id": -tag_id})
        if request.section_id is not None and source.section_id not in (None, request.section_id):
            raise ValidationError("A fonte SIP não pertence à seção selecionada.")
        if has_coverage(self.db, source, request.start_time, request.end_time):
            rows = stored_rows(
                self.db, source.id, request.start_time, request.end_time, settings.sip_oracle_max_rows
            )
        else:
            rows, _ = SipOracleService().fetch_rows(
                period_sql(source.sql_text),
                source.timestamp_column,
                source.value_column,
                request.start_time,
                request.end_time,
            )
        numeric_samples: list[tuple[datetime, float]] = []
        for ts, val in rows:
            if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
                numeric_samples.append((ts, float(val)))
        return (
            f"SIP:{source.id}",
            source.name,
            None,
            self._group_python_samples(numeric_samples, request, tz),
        )

    def compute(self, request: BoxPlotRequest) -> BoxPlotResponse:
        started = time.perf_counter()
        if request.start_time >= request.end_time:
            raise TimeRangeInvalidError(
                "A data inicial deve ser menor que a data final.",
                details={
                    "start_time": request.start_time.isoformat(),
                    "end_time": request.end_time.isoformat(),
                },
            )

        tag_ids = self._dedup_tag_ids(request.tag_ids)
        tz_name, tz = resolve_timezone(request.timezone)

        pi_tags: dict[int, PiTag] = {}
        for tid in tag_ids:
            if tid > 0:
                tag = self.repo.get(tid)
                if not tag:
                    raise NotFoundError("Tag local nao encontrada.", details={"pi_tag_id": tid})
                if not tag.active:
                    raise TagInactiveError(details={"pi_tag_id": tid})
                pi_tags[tid] = tag

        ts_helper = DatabaseTimeSeriesService(self.db)
        active_filters = [
            f for f in (request.analysis_filters or []) if ts_helper._is_filter_active(f)
        ]
        active_rules = list(request.filter_rules or [])
        if (active_filters or active_rules) and any(tid < 0 for tid in tag_ids):
            raise ValidationError("Filtros de análise não são suportados para fontes SIP.")

        filter_sql = ""
        filter_params: dict[str, Any] = {}
        if active_filters:
            filter_sql, filter_params = ts_helper._build_dynamic_filters(
                request.section_id, active_filters, mode="RECORDED"
            )

        postgres = self.db.bind is not None and self.db.bind.dialect.name == "postgresql"
        use_cagg = (
            postgres
            and self._cagg_available()
            and quality_matches_cagg(request.quality_filter, request.ignore_bad_quality)
            and not active_filters
            and not active_rules
            and (request.end_time - request.start_time) >= timedelta(days=2)
        )
        shared_intervals = (
            _SharedReferenceIntervals.for_tags(self.db, list(pi_tags.values()), active_rules)
            if postgres and active_rules and not use_cagg and pi_tags
            else None
        )

        sources_used: set[BoxPlotSource] = set()
        used_approx = False
        series_list: list[BoxPlotSeries] = []
        total_samples = 0

        for tid in tag_ids:
            if tid < 0:
                tag_name, display_name, unit, buckets = self._compute_sip(tid, request, tz)
                sources_used.add("sqlite_fallback" if not postgres else "raw_sql")
            else:
                tag = pi_tags[tid]
                tag_name = tag.pi_tag_name
                display_name = tag.display_name or tag.pi_tag_name
                unit = tag.engineering_unit or (
                    tag.variable_type.default_unit if tag.variable_type else None
                )
                if use_cagg:
                    buckets = self._compute_from_cagg(tid, request, tz, tz_name)
                    sources_used.add("cagg_daily")
                    used_approx = True
                elif postgres:
                    buckets = self._compute_from_raw_sql(
                        tid,
                        tag.section_id,
                        request,
                        tz,
                        tz_name,
                        filter_sql,
                        filter_params,
                        shared_intervals=shared_intervals,
                    )
                    sources_used.add("raw_sql")
                    used_approx = True
                else:
                    buckets = self._compute_python_pi(
                        tid, tag.section_id, request, tz, tz_name, filter_sql, filter_params
                    )
                    sources_used.add("sqlite_fallback")

            total_samples += sum(b.count for b in buckets)
            series_list.append(
                BoxPlotSeries(
                    tag_id=tid,
                    tag_name=tag_name,
                    display_name=display_name,
                    unit=unit,
                    buckets=buckets,
                )
            )

        if len(sources_used) == 1:
            final_source: BoxPlotSource = next(iter(sources_used))
        elif sources_used:
            final_source = "mixed"
        else:
            final_source = "cagg_daily" if use_cagg else ("raw_sql" if postgres else "sqlite_fallback")

        duration_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return BoxPlotResponse(
            start_time=request.start_time,
            end_time=request.end_time,
            group_by=request.group_by,
            timezone=tz_name,
            series=series_list,
            query_execution=BoxPlotExecutionMetadata(
                source=final_source,
                duration_ms=duration_ms,
                used_approximate_percentiles=used_approx,
                total_samples=total_samples,
            ),
        )
