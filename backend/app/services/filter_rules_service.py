"""Canonical filter-rule engine shared across BoxPlot, TimeSeries, and CSV export."""
from __future__ import annotations

from bisect import bisect_right
import fnmatch
import math
import re
from datetime import datetime, time as dt_time, timezone
from typing import Any, Callable, Optional, Sequence, TypeVar
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.postgres import PiSample
from app.schemas.filters import FilterRuleRequest, QualityFilterRequest

T = TypeVar("T")
ReferenceIntervalResolver = Callable[[int, int, str, str, dict[str, Any]], Optional[str]]

_WEEKDAY_TO_ISODOW: dict[str, int] = {
    "monday": 1,
    "tuesday": 2,
    "wednesday": 3,
    "thursday": 4,
    "friday": 5,
    "saturday": 6,
    "sunday": 7,
}
_HHMM_RE = re.compile(r"^(\d{1,2}):(\d{2})$")


def resolve_timezone(tz_name: str) -> tuple[str, ZoneInfo]:
    try:
        return tz_name, ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError):
        return "UTC", ZoneInfo("UTC")


def parse_hhmm(raw: Optional[str]) -> Optional[tuple[str, dt_time]]:
    if not raw:
        return None
    m = _HHMM_RE.match(raw.strip())
    if not m:
        return None
    hour, minute = int(m.group(1)), int(m.group(2))
    if hour < 0 or hour > 23 or minute < 0 or minute > 59:
        return None
    return f"{hour:02d}:{minute:02d}:00", dt_time(hour=hour, minute=minute)


def escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def wildcard_to_like(pattern: str) -> str:
    escaped = escape_like(pattern)
    return escaped.replace("*", "%").replace("?", "_")


def resolve_rule_tag_id(
    rule: FilterRuleRequest,
    tag_section_id: Optional[int],
) -> Optional[int]:
    if rule.section_tag_map and tag_section_id is not None and tag_section_id in rule.section_tag_map:
        return rule.section_tag_map[tag_section_id]
    return rule.tag_id


def quality_flags_tuple(
    quality_filter: Optional[QualityFilterRequest],
    ignore_bad_quality: bool,
) -> tuple[bool, bool, bool]:
    if quality_filter is not None:
        return (
            quality_filter.exclude_bad,
            quality_filter.exclude_questionable,
            quality_filter.exclude_substituted,
        )
    if ignore_bad_quality:
        return (True, True, True)
    return (False, False, False)


def quality_matches_cagg(
    quality_filter: Optional[QualityFilterRequest],
    ignore_bad_quality: bool,
) -> bool:
    return quality_flags_tuple(quality_filter, ignore_bad_quality) == (True, True, True)


def build_quality_sql(
    alias: str,
    quality_filter: Optional[QualityFilterRequest],
    ignore_bad_quality: bool,
) -> str:
    exclude_bad, exclude_quest, exclude_sub = quality_flags_tuple(
        quality_filter, ignore_bad_quality
    )
    clauses: list[str] = []
    if exclude_bad:
        clauses.append(f"{alias}.good IS TRUE")
    if exclude_quest:
        clauses.append(f"{alias}.questionable IS FALSE")
    if exclude_sub:
        clauses.append(f"{alias}.substituted IS FALSE")
    return ("AND " + " AND ".join(clauses)) if clauses else ""


def match_numeric_python(
    val: Any,
    operator: Optional[str],
    rule_val: Any,
    second_val: Optional[float],
) -> bool:
    if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(float(val)):
        return False
    if not isinstance(rule_val, (int, float)) or isinstance(rule_val, bool):
        return True
    v = float(val)
    rv = float(rule_val)
    sv = float(second_val) if second_val is not None else rv
    if operator == "equal":
        return v == rv
    if operator == "notEqual":
        return v != rv
    if operator == "greaterThan":
        return v > rv
    if operator == "greaterThanOrEqual":
        return v >= rv
    if operator == "lessThan":
        return v < rv
    if operator == "lessThanOrEqual":
        return v <= rv
    if operator == "between":
        return rv <= v <= sv
    if operator == "outside":
        return v < rv or v > sv
    return True


def match_text_python(
    val: Any,
    operator: Optional[str],
    rule_val: Any,
    case_sensitive: bool,
) -> bool:
    if not isinstance(val, str) or not isinstance(rule_val, str) or not rule_val.strip():
        return False
    text_val = val if case_sensitive else val.lower()
    target = rule_val if case_sensitive else rule_val.lower()
    if operator == "equal":
        return text_val == target
    if operator == "notEqual":
        return text_val != target
    if operator == "contains":
        return target in text_val
    if operator == "startsWith":
        return text_val.startswith(target)
    if operator == "endsWith":
        return text_val.endswith(target)
    if operator == "wildcard":
        parts = [part.strip() for part in target.split(";") if part.strip()]
        return any(fnmatch.fnmatchcase(text_val, part) for part in parts)
    return True


def match_exclude_python(
    val: Any,
    value_type: Optional[str],
    rule_val: Any,
    case_sensitive: bool,
) -> bool:
    if value_type == "number":
        if not isinstance(val, (int, float)) or isinstance(val, bool):
            return False
        if isinstance(rule_val, (int, float)) and not isinstance(rule_val, bool):
            return float(val) != float(rule_val)
        return True
    if value_type == "boolean":
        if not isinstance(val, bool):
            return False
        return val != bool(rule_val)
    if value_type == "string":
        if not isinstance(val, str) or not isinstance(rule_val, str):
            return False
        return (val != rule_val) if case_sensitive else (val.lower() != rule_val.lower())
    return True


def _numeric_sql_condition(
    alias: str,
    idx: int,
    rule: FilterRuleRequest,
    params: dict[str, Any],
) -> Optional[str]:
    if not isinstance(rule.value, (int, float)) or isinstance(rule.value, bool):
        return None
    val = float(rule.value)
    op = rule.operator
    p1 = f"fr_num_v1_{idx}"
    params[p1] = val
    col = f"{alias}.value_double"
    base_guard = f"{alias}.value_type IN ('double', 'float', 'int') AND {col} IS NOT NULL"

    if op == "equal":
        expr = f"{col} = :{p1}"
    elif op == "notEqual":
        expr = f"{col} <> :{p1}"
    elif op == "greaterThan":
        expr = f"{col} > :{p1}"
    elif op == "greaterThanOrEqual":
        expr = f"{col} >= :{p1}"
    elif op == "lessThan":
        expr = f"{col} < :{p1}"
    elif op == "lessThanOrEqual":
        expr = f"{col} <= :{p1}"
    elif op in ("between", "outside"):
        if rule.second_value is None or not math.isfinite(float(rule.second_value)):
            return None
        p2 = f"fr_num_v2_{idx}"
        params[p2] = float(rule.second_value)
        if op == "between":
            expr = f"{col} BETWEEN :{p1} AND :{p2}"
        else:
            expr = f"({col} < :{p1} OR {col} > :{p2})"
    else:
        return None

    return f"({base_guard} AND {expr})"


def _text_sql_condition(
    alias: str,
    idx: int,
    rule: FilterRuleRequest,
    params: dict[str, Any],
) -> Optional[str]:
    if not isinstance(rule.value, str) or not rule.value.strip():
        return None
    raw = rule.value
    op = rule.operator
    p = f"fr_txt_{idx}"
    col = f"{alias}.value_text"
    guard = f"{col} IS NOT NULL"
    like_kw = "LIKE" if rule.case_sensitive else "ILIKE"

    if op == "equal":
        params[p] = raw
        cmp_sql = f"{col} = :{p}" if rule.case_sensitive else f"LOWER({col}) = LOWER(:{p})"
        return f"({guard} AND {cmp_sql})"
    if op == "notEqual":
        params[p] = raw
        cmp_sql = f"{col} <> :{p}" if rule.case_sensitive else f"LOWER({col}) <> LOWER(:{p})"
        return f"({guard} AND {cmp_sql})"
    if op == "wildcard":
        parts = [part.strip() for part in raw.split(";") if part.strip()]
        if not parts:
            return None
        sub_clauses: list[str] = []
        for k, part in enumerate(parts):
            pk = f"{p}_{k}"
            params[pk] = wildcard_to_like(part)
            sub_clauses.append(f"{col} {like_kw} :{pk} ESCAPE '\\'")
        return f"({guard} AND ({' OR '.join(sub_clauses)}))"

    if op == "contains":
        params[p] = f"%{escape_like(raw)}%"
    elif op == "startsWith":
        params[p] = f"{escape_like(raw)}%"
    elif op == "endsWith":
        params[p] = f"%{escape_like(raw)}"
    else:
        return None

    return f"({guard} AND {col} {like_kw} :{p} ESCAPE '\\')"


def _exclude_sql_condition(
    alias: str,
    idx: int,
    rule: FilterRuleRequest,
    params: dict[str, Any],
) -> Optional[str]:
    p = f"fr_exc_{idx}"
    if rule.value_type == "number":
        if not isinstance(rule.value, (int, float)) or isinstance(rule.value, bool):
            return None
        params[p] = float(rule.value)
        return (
            f"({alias}.value_type IN ('double', 'float', 'int') "
            f"AND {alias}.value_double IS NOT NULL AND {alias}.value_double <> :{p})"
        )
    if rule.value_type == "boolean":
        if not isinstance(rule.value, bool):
            return None
        params[p] = bool(rule.value)
        return f"({alias}.value_boolean IS NOT NULL AND {alias}.value_boolean <> :{p})"
    if rule.value_type == "string":
        if not isinstance(rule.value, str) or not rule.value.strip():
            return None
        params[p] = rule.value
        if rule.case_sensitive:
            return f"({alias}.value_text IS NOT NULL AND {alias}.value_text <> :{p})"
        return f"({alias}.value_text IS NOT NULL AND LOWER({alias}.value_text) <> LOWER(:{p}))"
    return None


def build_filter_rule_sql(
    tag_id: int,
    tag_section_id: Optional[int],
    rules: Sequence[FilterRuleRequest],
    default_tz: str,
    *,
    alias: str = "s",
    continuity: Optional[list[str]] = None,
    reference_intervals: Optional[ReferenceIntervalResolver] = None,
) -> tuple[list[str], list[str], list[str], dict[str, Any]]:
    """Build cross-tag tstzmultirange CTEs, WHERE clauses, and bound SQL parameters."""
    ctes: list[str] = []
    cf_mr_names: list[str] = []
    where_clauses: list[str] = []
    params: dict[str, Any] = {}

    for idx, rule in enumerate(rules):
        if rule.kind == "weekday":
            days = sorted({
                _WEEKDAY_TO_ISODOW[d]
                for d in (rule.days or [])
                if d in _WEEKDAY_TO_ISODOW
            })
            if not days:
                continue
            tz_str, _ = resolve_timezone(rule.timezone or default_tz)
            tz_param = f"fr_wd_tz_{idx}"
            params[tz_param] = tz_str
            days_sql = ", ".join(str(d) for d in days)
            where_clauses.append(
                f"AND EXTRACT(ISODOW FROM {alias}.ts AT TIME ZONE :{tz_param}) IN ({days_sql})"
            )
            if continuity is not None and len(days) < 7:
                current = f"({alias}.ts AT TIME ZONE :{tz_param})::date"
                previous = f"({alias}.previous_ts AT TIME ZONE :{tz_param})::date"
                continuity.append(
                    f"({current} - {previous} < 7 AND NOT EXISTS ("
                    f"SELECT 1 FROM generate_series(1, LEAST(6, {current} - {previous})) AS d(offset_days) "
                    f"WHERE EXTRACT(ISODOW FROM {previous} + d.offset_days) NOT IN ({days_sql})))"
                )
            continue

        if rule.kind == "timeRange":
            st_parsed = parse_hhmm(rule.start_time)
            et_parsed = parse_hhmm(rule.end_time)
            if not st_parsed or not et_parsed:
                continue
            st_str, st_obj = st_parsed
            et_str, et_obj = et_parsed
            tz_str, _ = resolve_timezone(rule.timezone or default_tz)
            tz_p = f"fr_tr_tz_{idx}"
            st_p = f"fr_tr_st_{idx}"
            et_p = f"fr_tr_et_{idx}"
            params[tz_p] = tz_str
            params[st_p] = st_str
            params[et_p] = et_str
            t_expr = f"({alias}.ts AT TIME ZONE :{tz_p})::time"
            if st_obj <= et_obj:
                where_clauses.append(
                    f"AND ({t_expr} >= CAST(:{st_p} AS time) AND {t_expr} <= CAST(:{et_p} AS time))"
                )
            else:
                where_clauses.append(
                    f"AND ({t_expr} >= CAST(:{st_p} AS time) OR {t_expr} <= CAST(:{et_p} AS time))"
                )
            if continuity is not None:
                # Assign the early hours of an overnight window to its start date.
                current = f"({alias}.ts AT TIME ZONE :{tz_p})"
                previous = f"({alias}.previous_ts AT TIME ZONE :{tz_p})"
                if st_obj > et_obj:
                    current_day = f"{current}::date - CAST({current}::time <= CAST(:{et_p} AS time) AS integer)"
                    previous_day = f"{previous}::date - CAST({previous}::time <= CAST(:{et_p} AS time) AS integer)"
                else:
                    current_day = f"{current}::date"
                    previous_day = f"{previous}::date"
                continuity.append(f"({current_day} = {previous_day})")
            continue

        resolved_tag_id = resolve_rule_tag_id(rule, tag_section_id)
        if resolved_tag_id is None:
            continue

        is_same_tag = resolved_tag_id == tag_id
        target_alias = alias if is_same_tag else "c"
        if rule.kind == "numeric":
            cond = _numeric_sql_condition(target_alias, idx, rule, params)
        elif rule.kind == "text":
            cond = _text_sql_condition(target_alias, idx, rule, params)
        elif rule.kind == "excludeValue":
            cond = _exclude_sql_condition(target_alias, idx, rule, params)
        else:
            cond = None

        if not cond:
            continue

        if is_same_tag:
            where_clauses.append(f"AND {cond}")
        else:
            cf_tag_param = f"cf_tag_{idx}"
            params[cf_tag_param] = resolved_tag_id
            reference_cte = f"""
                cf_{idx}_raw AS (
                    (
                        SELECT c.ts, COALESCE({cond}, FALSE) AS matches
                        FROM pi_samples_timescale AS c
                        WHERE c.tag_id = :{cf_tag_param}
                          AND c.source_mode = 'RECORDED'
                          AND c.ts < CAST(:start AS timestamptz)
                        ORDER BY c.ts DESC
                        LIMIT 1
                    )
                    UNION ALL
                    (
                        SELECT c.ts, COALESCE({cond}, FALSE) AS matches
                        FROM pi_samples_timescale AS c
                        WHERE c.tag_id = :{cf_tag_param}
                          AND c.source_mode = 'RECORDED'
                          AND c.ts >= CAST(:start AS timestamptz)
                          AND c.ts < CAST(:end AS timestamptz)
                    )
                ),
                cf_{idx}_trans AS (
                    SELECT
                        ts,
                        matches,
                        LAG(matches) OVER (ORDER BY ts ASC) AS prev_matches
                    FROM cf_{idx}_raw
                ),
                cf_{idx}_edges AS (
                    SELECT
                        ts,
                        matches,
                        LEAD(ts) OVER (ORDER BY ts ASC) AS next_ts
                    FROM cf_{idx}_trans
                    WHERE prev_matches IS DISTINCT FROM matches
                ),
                cf_{idx}_mr AS (
                    SELECT
                        COALESCE(
                            range_agg(
                                tstzrange(
                                    GREATEST(ts, CAST(:start AS timestamptz)),
                                    COALESCE(next_ts, CAST(:end AS timestamptz)),
                                    '[)'
                                )
                            ),
                            '{{}}'::tstzmultirange
                        ) AS mr
                    FROM cf_{idx}_edges
                    WHERE matches IS TRUE
                      AND COALESCE(next_ts, CAST(:end AS timestamptz)) > GREATEST(ts, CAST(:start AS timestamptz))
                )
                """
            range_name = f"cf_{idx}_mr"
            intervals = (
                reference_intervals(idx, resolved_tag_id, reference_cte, range_name, params)
                if reference_intervals is not None else None
            )
            if intervals is None:
                ctes.append(reference_cte)
            else:
                range_param = f"cf_intervals_{idx}"
                params[range_param] = intervals
                ctes.append(f"{range_name} AS (SELECT CAST(:{range_param} AS tstzmultirange) AS mr)")
            cf_mr_names.append(range_name)

    return ctes, cf_mr_names, where_clauses, params


def _extract_python_sample_value(row: Any) -> Any:
    vtype = row[2]
    if vtype in ("double", "float", "int") and row[1] is not None:
        return float(row[1])
    if row[3] is not None:
        return bool(row[3])
    if row[4] is not None:
        return str(row[4])
    return row[1]


def filter_python_items(
    db: Session,
    tag_id: int,
    tag_section_id: Optional[int],
    items: Sequence[T],
    get_ts: Callable[[T], datetime],
    get_val: Callable[[T], Any],
    rules: Sequence[FilterRuleRequest],
    start: datetime,
    end: datetime,
    default_tz: str,
) -> list[T]:
    if not rules or not items:
        return list(items)

    cross_timelines: dict[int, tuple[list[datetime], list[Any]]] = {}
    for rule in rules:
        resolved_tid = resolve_rule_tag_id(rule, tag_section_id)
        if resolved_tid is not None and resolved_tid != tag_id and resolved_tid not in cross_timelines:
            seed_row = db.execute(
                select(
                    PiSample.ts,
                    PiSample.value_double,
                    PiSample.value_type,
                    PiSample.value_boolean,
                    PiSample.value_text,
                )
                .where(
                    PiSample.tag_id == resolved_tid,
                    PiSample.source_mode == "RECORDED",
                    PiSample.ts < start,
                )
                .order_by(PiSample.ts.desc())
                .limit(1)
            ).first()
            window_rows = db.execute(
                select(
                    PiSample.ts,
                    PiSample.value_double,
                    PiSample.value_type,
                    PiSample.value_boolean,
                    PiSample.value_text,
                )
                .where(
                    PiSample.tag_id == resolved_tid,
                    PiSample.source_mode == "RECORDED",
                    PiSample.ts >= start,
                    PiSample.ts < end,
                )
                .order_by(PiSample.ts.asc())
            ).fetchall()
            combined_rows = ([seed_row] if seed_row else []) + list(window_rows)
            ts_list: list[datetime] = []
            val_list: list[Any] = []
            for r in combined_rows:
                rts = r[0] if isinstance(r[0], datetime) else datetime.fromisoformat(str(r[0]))
                rts_utc = rts.replace(tzinfo=timezone.utc) if rts.tzinfo is None else rts.astimezone(timezone.utc)
                ts_list.append(rts_utc)
                val_list.append(_extract_python_sample_value(r))
            cross_timelines[resolved_tid] = (ts_list, val_list)

    kept: list[T] = []
    for item in items:
        ts = get_ts(item)
        ts_utc = ts.replace(tzinfo=timezone.utc) if ts.tzinfo is None else ts.astimezone(timezone.utc)
        val = get_val(item)
        passed = True

        for rule in rules:
            if rule.kind == "weekday":
                days = {
                    _WEEKDAY_TO_ISODOW[d]
                    for d in (rule.days or [])
                    if d in _WEEKDAY_TO_ISODOW
                }
                if days:
                    _, r_tz = resolve_timezone(rule.timezone or default_tz)
                    if ts_utc.astimezone(r_tz).isoweekday() not in days:
                        passed = False
                        break
                continue

            if rule.kind == "timeRange":
                st_parsed = parse_hhmm(rule.start_time)
                et_parsed = parse_hhmm(rule.end_time)
                if st_parsed and et_parsed:
                    _, st_obj = st_parsed
                    _, et_obj = et_parsed
                    _, r_tz = resolve_timezone(rule.timezone or default_tz)
                    local_t = ts_utc.astimezone(r_tz).time()
                    if st_obj <= et_obj:
                        if not (st_obj <= local_t <= et_obj):
                            passed = False
                            break
                    else:
                        if not (local_t >= st_obj or local_t <= et_obj):
                            passed = False
                            break
                continue

            resolved_tid = resolve_rule_tag_id(rule, tag_section_id)
            if resolved_tid is None:
                continue

            if resolved_tid == tag_id:
                target_val = val
            else:
                ts_list, val_list = cross_timelines.get(resolved_tid, ([], []))
                pos = bisect_right(ts_list, ts_utc) - 1
                if pos < 0:
                    passed = False
                    break
                target_val = val_list[pos]

            if rule.kind == "numeric":
                if not match_numeric_python(target_val, rule.operator, rule.value, rule.second_value):
                    passed = False
                    break
            elif rule.kind == "text":
                if not match_text_python(target_val, rule.operator, rule.value, rule.case_sensitive):
                    passed = False
                    break
            elif rule.kind == "excludeValue":
                if not match_exclude_python(target_val, rule.value_type, rule.value, rule.case_sensitive):
                    passed = False
                    break

        if passed:
            kept.append(item)

    return kept
