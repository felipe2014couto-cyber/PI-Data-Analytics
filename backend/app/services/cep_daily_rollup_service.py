"""Incremental daily CEP summary rollups for multi-day snapshots."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import delete, inspect, select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.core.config import settings
from app.core.logging import logger
from app.database.session import SessionLocal
from app.models.cep_panel_snapshot import CepDailyRollup
from app.schemas.cep_analysis import (
    CepAnalysisRequest,
    CepVariableSeries,
    CepVariableSeriesPoint,
    MaterializedAnalysisData,
)
from app.services.cep_analysis_service import CepAnalysisService
from app.services.cep_plot_service import build_cep_plot
from app.services.cep_query_store import CepQueryStore
from app.services.query_registry import QueryRegistry

ROLLUP_VERSION = 1
PANEL_TIMEZONE = ZoneInfo("America/Sao_Paulo")
CLOSED_DAY_GRACE = timedelta(minutes=3)
DAILY_SPEED_TARGET_POINTS = 300
MERGED_SPEED_TARGET_POINTS = 2000


def compute_equipment_config_hash(materialized: MaterializedAnalysisData) -> str:
    """Compute a deterministic hash covering equipment CEP config for cache invalidation."""
    vars_payload = sorted(
        [
            [
                var.id,
                var.code,
                var.name,
                var.section_id,
                var.variable_type_id,
                var.reading_tag_id,
                var.lower_limit_tag_id,
                var.upper_limit_tag_id,
                var.target_tag_id,
                var.operating_tag_id,
                var.operating_operator,
                var.operating_value,
                var.um_tag_id,
                list(var.um_exclusions),
                var.production_reference,
            ]
            for var in materialized.variables
        ],
        key=lambda item: item[0],
    )
    raw = json.dumps(
        {
            "version": ROLLUP_VERSION,
            "equipment_id": materialized.request.equipment_id,
            "analysis_base": materialized.request.analysis_base,
            "use_registered_tag_limits": materialized.request.use_registered_tag_limits,
            "variables": vars_payload,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def split_period_into_blocks(
    start: datetime,
    end: datetime,
    now_utc: datetime,
    tz: ZoneInfo = PANEL_TIMEZONE,
) -> tuple[list[tuple[date, datetime, datetime]], list[tuple[datetime, datetime]]]:
    """Split [start, end) into closed local calendar days and partial edge slices.

    A local day [00:00, 00:00+1d) is considered closed only if it lies completely
    inside [start, end) and ended at least ``CLOSED_DAY_GRACE`` before ``now_utc``.
    """
    start_utc = start.astimezone(UTC)
    end_utc = end.astimezone(UTC)
    if end_utc <= start_utc:
        return [], []

    closed_cutoff = min(end_utc, now_utc.astimezone(UTC) - CLOSED_DAY_GRACE)
    start_local = start_utc.astimezone(tz)
    end_local = end_utc.astimezone(tz)

    closed_days: list[tuple[date, datetime, datetime]] = []
    partial_slices: list[tuple[datetime, datetime]] = []

    cursor_date = start_local.date()
    first_midnight_local = datetime.combine(cursor_date, datetime.min.time(), tzinfo=tz)
    if start_local > first_midnight_local:
        cursor_date = cursor_date + timedelta(days=1)

    end_date = end_local.date()
    while cursor_date <= end_date:
        day_start_utc = datetime.combine(cursor_date, datetime.min.time(), tzinfo=tz).astimezone(UTC)
        day_end_utc = datetime.combine(cursor_date + timedelta(days=1), datetime.min.time(), tzinfo=tz).astimezone(UTC)
        if day_start_utc >= start_utc and day_end_utc <= closed_cutoff:
            closed_days.append((cursor_date, day_start_utc, day_end_utc))
        cursor_date = cursor_date + timedelta(days=1)

    if not closed_days:
        return [], [(start_utc, end_utc)]

    first_closed_start = closed_days[0][1]
    last_closed_end = closed_days[-1][2]
    if start_utc < first_closed_start:
        partial_slices.append((start_utc, first_closed_start))
    if last_closed_end < end_utc:
        partial_slices.append((last_closed_end, end_utc))

    return closed_days, partial_slices


def extract_block_payload(
    result_dict: dict[str, Any],
    speed_plot: dict[str, Any] | None,
) -> dict[str, Any]:
    """Extract an additive, compact block representation from a single window result."""
    variables = []
    for var in result_dict.get("variables") or []:
        spec = var.get("specification_metrics") or {}
        eval_sec = float(var.get("evaluated_seconds") or 0.0)
        eval_pts = int(var.get("evaluated_points") or 0)
        mean_err = spec.get("mean_error")
        weight = eval_sec if eval_sec > 0.0 else float(eval_pts)
        weighted_error_sum = float(mean_err) * weight if (mean_err is not None and weight > 0.0) else 0.0
        variables.append({
            "variable_id": var["variable_id"],
            "code": var["code"],
            "name": var["name"],
            "equipment_id": var["equipment_id"],
            "section_id": var["section_id"],
            "variable_type_id": var["variable_type_id"],
            "reading_tag_id": var.get("reading_tag_id"),
            "reading_tag_name": var.get("reading_tag_name"),
            "lower_limit_tag_id": var.get("lower_limit_tag_id"),
            "lower_limit_tag_name": var.get("lower_limit_tag_name"),
            "upper_limit_tag_id": var.get("upper_limit_tag_id"),
            "upper_limit_tag_name": var.get("upper_limit_tag_name"),
            "has_configured_limits": bool(var.get("has_configured_limits", True)),
            "reading_samples_count": int(var.get("reading_samples_count") or 0),
            "lower_limit_samples_count": int(var.get("lower_limit_samples_count") or 0),
            "upper_limit_samples_count": int(var.get("upper_limit_samples_count") or 0),
            "lower_seed_found": bool(var.get("lower_seed_found", False)),
            "upper_seed_found": bool(var.get("upper_seed_found", False)),
            "total_points": int(var.get("total_points") or 0),
            "conformant": int(var.get("conformant") or 0),
            "non_conformant": int(var.get("non_conformant") or 0),
            "no_data": int(var.get("no_data") or 0),
            "evaluated_points": eval_pts,
            "unevaluated_points": int(var.get("unevaluated_points") or 0),
            "conformant_seconds": float(var.get("conformant_seconds") or 0.0),
            "non_conformant_seconds": float(var.get("non_conformant_seconds") or 0.0),
            "evaluated_seconds": eval_sec,
            "unevaluated_seconds": float(var.get("unevaluated_seconds") or 0.0),
            "weighted_error_sum": weighted_error_sum,
            "error_weight": weight,
            "no_data_reasons": dict(var.get("no_data_reasons") or {}),
            "capability_segments": list(spec.get("capability_segments") or []),
            "status": var.get("status", "no_data"),
        })

    meta = result_dict.get("metadata") or {}
    return {
        "analysis_base": result_dict.get("analysis_base", "cyclic"),
        "variables": variables,
        "diagnostics": list(result_dict.get("diagnostics") or []),
        "dashboard_metrics": result_dict.get("dashboard_metrics"),
        "metadata": {
            "pi_request_count": int(meta.get("pi_request_count") or 0),
            "pi_points_received": int(meta.get("pi_points_received") or 0),
            "tags_processed": int(meta.get("tags_processed") or 0),
            "tags_failed": int(meta.get("tags_failed") or 0),
            "webid_resolved": int(meta.get("webid_resolved") or 0),
        },
        "speed": speed_plot,
    }


def merge_block_payloads(
    blocks: list[dict[str, Any]],
    period_start: datetime,
    period_end: datetime,
    query_id: str,
    elapsed_ms: int = 0,
) -> dict[str, Any]:
    """Merge chronological block payloads into a standard panel snapshot dictionary."""
    if not blocks:
        raise ValueError("Cannot merge empty block list")

    merged_vars: dict[int, dict[str, Any]] = {}
    var_order: list[int] = []
    shift_totals: dict[str, list[float]] = {"TM": [0.0, 0.0], "TT": [0.0, 0.0], "TN": [0.0, 0.0]}
    unit_totals: dict[str, list[float]] = {}
    prod_totals: dict[str, int] | None = None
    base_unit_totals: dict[str, dict[str, float]] = {}
    diag_seen: set[tuple[Any, ...]] = set()
    diagnostics: list[dict[str, Any]] = []

    pi_request_count = 0
    pi_points_received = 0
    tags_processed = 0
    tags_failed = 0
    webid_resolved = 0

    speed_meta: dict[str, Any] | None = None
    speed_points: list[dict[str, Any]] = []
    speed_source_count = 0
    speed_eval_count = 0

    for block in blocks:
        for var in block.get("variables") or []:
            vid = int(var["variable_id"])
            acc = merged_vars.get(vid)
            if acc is None:
                acc = {
                    "variable_id": vid,
                    "code": var["code"],
                    "name": var["name"],
                    "equipment_id": var["equipment_id"],
                    "section_id": var["section_id"],
                    "variable_type_id": var["variable_type_id"],
                    "reading_tag_id": var.get("reading_tag_id"),
                    "reading_tag_name": var.get("reading_tag_name"),
                    "lower_limit_tag_id": var.get("lower_limit_tag_id"),
                    "lower_limit_tag_name": var.get("lower_limit_tag_name"),
                    "upper_limit_tag_id": var.get("upper_limit_tag_id"),
                    "upper_limit_tag_name": var.get("upper_limit_tag_name"),
                    "has_configured_limits": bool(var.get("has_configured_limits", True)),
                    "reading_samples_count": 0,
                    "lower_limit_samples_count": 0,
                    "upper_limit_samples_count": 0,
                    "lower_seed_found": False,
                    "upper_seed_found": False,
                    "total_points": 0,
                    "conformant": 0,
                    "non_conformant": 0,
                    "no_data": 0,
                    "evaluated_points": 0,
                    "unevaluated_points": 0,
                    "conformant_seconds": 0.0,
                    "non_conformant_seconds": 0.0,
                    "evaluated_seconds": 0.0,
                    "unevaluated_seconds": 0.0,
                    "weighted_error_sum": 0.0,
                    "error_weight": 0.0,
                    "no_data_reasons": {},
                    "capability_segments": [],
                    "has_error": False,
                    "has_processed": False,
                }
                merged_vars[vid] = acc
                var_order.append(vid)

            acc["reading_samples_count"] += int(var.get("reading_samples_count") or 0)
            acc["lower_limit_samples_count"] += int(var.get("lower_limit_samples_count") or 0)
            acc["upper_limit_samples_count"] += int(var.get("upper_limit_samples_count") or 0)
            acc["lower_seed_found"] = acc["lower_seed_found"] or bool(var.get("lower_seed_found", False))
            acc["upper_seed_found"] = acc["upper_seed_found"] or bool(var.get("upper_seed_found", False))
            acc["total_points"] += int(var.get("total_points") or 0)
            acc["conformant"] += int(var.get("conformant") or 0)
            acc["non_conformant"] += int(var.get("non_conformant") or 0)
            acc["no_data"] += int(var.get("no_data") or 0)
            acc["evaluated_points"] += int(var.get("evaluated_points") or 0)
            acc["unevaluated_points"] += int(var.get("unevaluated_points") or 0)
            acc["conformant_seconds"] += float(var.get("conformant_seconds") or 0.0)
            acc["non_conformant_seconds"] += float(var.get("non_conformant_seconds") or 0.0)
            acc["evaluated_seconds"] += float(var.get("evaluated_seconds") or 0.0)
            acc["unevaluated_seconds"] += float(var.get("unevaluated_seconds") or 0.0)
            acc["weighted_error_sum"] += float(var.get("weighted_error_sum") or 0.0)
            acc["error_weight"] += float(var.get("error_weight") or 0.0)
            if var.get("status") == "error":
                acc["has_error"] = True
            elif var.get("status") == "processed":
                acc["has_processed"] = True

            reasons = acc["no_data_reasons"]
            for r_key, r_val in (var.get("no_data_reasons") or {}).items():
                reasons[r_key] = reasons.get(r_key, 0) + int(r_val)
            segs = var.get("capability_segments") or []
            if segs:
                acc["capability_segments"].extend(segs)

        dm = block.get("dashboard_metrics")
        if isinstance(dm, dict):
            for entry in dm.get("by_shift") or []:
                lbl = entry.get("label")
                if lbl in shift_totals:
                    shift_totals[lbl][0] += float(entry.get("conformant") or 0.0)
                    shift_totals[lbl][1] += float(entry.get("evaluated") or 0.0)
            for entry in dm.get("by_unit") or []:
                lbl = entry.get("label")
                if lbl is not None:
                    u = unit_totals.setdefault(lbl, [0.0, 0.0])
                    u[0] += float(entry.get("conformant") or 0.0)
                    u[1] += float(entry.get("evaluated") or 0.0)
            pbs = dm.get("production_by_shift")
            if isinstance(pbs, dict):
                if prod_totals is None:
                    prod_totals = {"TM": 0, "TT": 0, "TN": 0}
                for s_key in ("TM", "TT", "TN"):
                    prod_totals[s_key] += int(pbs.get(s_key) or 0)
            buv = dm.get("base_unit_by_variable") or {}
            for vid_str, counts in buv.items():
                bu_acc = base_unit_totals.setdefault(str(vid_str), {"conformity_sum": 0.0, "evaluated": 0})
                bu_acc["conformity_sum"] += float(counts.get("conformity_sum") or 0.0)
                bu_acc["evaluated"] += int(counts.get("evaluated") or 0)

        for diag in block.get("diagnostics") or []:
            d_key = (
                diag.get("tag_id"),
                diag.get("tag_name"),
                diag.get("error_code"),
                diag.get("message"),
            )
            if d_key not in diag_seen:
                diag_seen.add(d_key)
                diagnostics.append(diag)

        meta = block.get("metadata") or {}
        pi_request_count = max(pi_request_count, int(meta.get("pi_request_count") or 0))
        pi_points_received += int(meta.get("pi_points_received") or 0)
        tags_processed = max(tags_processed, int(meta.get("tags_processed") or 0))
        tags_failed = max(tags_failed, int(meta.get("tags_failed") or 0))
        webid_resolved = max(webid_resolved, int(meta.get("webid_resolved") or 0))

        sp = block.get("speed")
        if isinstance(sp, dict):
            if speed_meta is None:
                speed_meta = {
                    "variable_id": sp["variable_id"],
                    "variable_name": sp["variable_name"],
                    "analysis_tag": sp["analysis_tag"],
                    "lower_limit": sp.get("lower_limit"),
                    "upper_limit": sp.get("upper_limit"),
                }
            pts = sp.get("points") or []
            if pts:
                speed_points.extend(pts)
            speed_source_count += int(sp.get("source_point_count") or len(pts))
            speed_eval_count += int(sp.get("source_evaluated_point_count") or 0)

    final_variables: list[dict[str, Any]] = []
    for vid in var_order:
        acc = merged_vars[vid]
        eval_sec = acc["evaluated_seconds"]
        uneval_sec = acc["unevaluated_seconds"]
        conf_sec = acc["conformant_seconds"]
        non_conf_sec = acc["non_conformant_seconds"]
        eval_pts = acc["evaluated_points"]
        total_pts = acc["total_points"]
        conf_pts = acc["conformant"]
        non_conf_pts = acc["non_conformant"]

        if acc["has_error"] and not acc["has_processed"]:
            status = "error"
            conformity_pct = None
        elif eval_sec > 0.0:
            status = "processed"
            conformity_pct = conf_sec / eval_sec * 100.0
        elif uneval_sec > 0.0:
            status = "no_data"
            conformity_pct = None
        elif eval_pts > 0:
            status = "processed"
            conformity_pct = conf_pts / eval_pts * 100.0
        else:
            status = "no_data"
            conformity_pct = None

        if eval_sec > 0.0:
            ooc_pct = 100.0 * non_conf_sec / eval_sec
        elif eval_pts > 0:
            ooc_pct = 100.0 * non_conf_pts / eval_pts
        else:
            ooc_pct = None

        err_weight = acc["error_weight"]
        mean_error = (acc["weighted_error_sum"] / err_weight) if err_weight > 0.0 else None

        total_sec = eval_sec + uneval_sec
        if total_sec > 0.0:
            coverage_pct = eval_sec / total_sec * 100.0
        elif total_pts > 0:
            coverage_pct = eval_pts / total_pts * 100.0
        else:
            coverage_pct = None

        final_variables.append({
            "variable_id": acc["variable_id"],
            "code": acc["code"],
            "name": acc["name"],
            "equipment_id": acc["equipment_id"],
            "section_id": acc["section_id"],
            "variable_type_id": acc["variable_type_id"],
            "reading_tag_id": acc["reading_tag_id"],
            "reading_tag_name": acc["reading_tag_name"],
            "lower_limit_tag_id": acc["lower_limit_tag_id"],
            "lower_limit_tag_name": acc["lower_limit_tag_name"],
            "upper_limit_tag_id": acc["upper_limit_tag_id"],
            "upper_limit_tag_name": acc["upper_limit_tag_name"],
            "reading_samples_count": acc["reading_samples_count"],
            "lower_limit_samples_count": acc["lower_limit_samples_count"],
            "upper_limit_samples_count": acc["upper_limit_samples_count"],
            "lower_seed_found": acc["lower_seed_found"],
            "upper_seed_found": acc["upper_seed_found"],
            "has_configured_limits": acc["has_configured_limits"],
            "specification_metrics": {
                "ooc_pct": ooc_pct,
                "mean_error": mean_error,
                "capability_segments": acc["capability_segments"],
            },
            "conformity_pct": conformity_pct,
            "total_points": total_pts,
            "conformant": conf_pts,
            "non_conformant": non_conf_pts,
            "no_data": acc["no_data"],
            "evaluated_points": eval_pts,
            "unevaluated_points": acc["unevaluated_points"],
            "evaluation_coverage_pct": coverage_pct,
            "conformant_seconds": conf_sec,
            "non_conformant_seconds": non_conf_sec,
            "evaluated_seconds": eval_sec,
            "unevaluated_seconds": uneval_sec,
            "no_data_reasons": acc["no_data_reasons"],
            "status": status,
        })

    processed_vars = [v for v in final_variables if v["status"] == "processed"]
    conformant_vars = sum(
        1 for v in processed_vars
        if (v["non_conformant_seconds"] == 0.0 if v["evaluated_seconds"] > 0.0 else v["non_conformant"] == 0)
    )
    non_conformant_vars = sum(
        1 for v in processed_vars
        if (v["non_conformant_seconds"] > 0.0 if v["evaluated_seconds"] > 0.0 else v["non_conformant"] > 0)
    )
    no_data_vars = sum(1 for v in final_variables if v["status"] == "no_data")
    failed_vars = sum(1 for v in final_variables if v["status"] == "error")

    eligible_conf_sec = sum(v["conformant_seconds"] for v in processed_vars)
    eligible_total_sec = sum(v["evaluated_seconds"] for v in processed_vars)
    if eligible_total_sec > 0.0:
        overall_pct = eligible_conf_sec / eligible_total_sec * 100.0
    else:
        eligible_conf = sum(v["conformant"] for v in processed_vars)
        eligible_tot = sum(v["conformant"] + v["non_conformant"] for v in processed_vars)
        overall_pct = (eligible_conf / eligible_tot * 100.0) if eligible_tot > 0 else None

    total_eval = sum(v["evaluated_points"] for v in final_variables)
    total_uneval = sum(v["unevaluated_points"] for v in final_variables)
    total_eval_sec = sum(v["evaluated_seconds"] for v in final_variables)
    total_uneval_sec = sum(v["unevaluated_seconds"] for v in final_variables)
    total_sec = total_eval_sec + total_uneval_sec
    if total_sec > 0.0:
        summary_cov_pct = total_eval_sec / total_sec * 100.0
    else:
        total_pts_sum = total_eval + total_uneval
        summary_cov_pct = (total_eval / total_pts_sum * 100.0) if total_pts_sum > 0 else None

    has_useful = any(v["status"] == "processed" for v in final_variables)
    has_error = any(v["status"] == "error" for v in final_variables)
    if not has_error:
        analysis_status = "completed"
    elif has_useful:
        analysis_status = "partial"
    else:
        analysis_status = "failed"

    dashboard_metrics = {
        "by_shift": [{"label": k, "conformant": v[0], "evaluated": v[1]} for k, v in shift_totals.items()],
        "by_unit": [{"label": k, "conformant": v[0], "evaluated": v[1]} for k, v in unit_totals.items()],
        "production_by_shift": prod_totals,
        "base_unit_by_variable": base_unit_totals,
    }

    merged_speed: dict[str, Any] | None = None
    if speed_meta is not None:
        parsed_pts = sorted(
            [CepVariableSeriesPoint.model_validate(pt) for pt in speed_points],
            key=lambda p: p.timestamp,
        )
        series_obj = CepVariableSeries(
            variable_id=speed_meta["variable_id"],
            variable_name=speed_meta["variable_name"],
            analysis_tag=speed_meta["analysis_tag"],
            lower_limit=speed_meta.get("lower_limit"),
            upper_limit=speed_meta.get("upper_limit"),
            points=parsed_pts,
        )
        built = build_cep_plot(series_obj, period_start, period_end, MERGED_SPEED_TARGET_POINTS)
        merged_speed = built.model_dump(mode="json", exclude={"non_conforming_points", "plot_context_points"})
        merged_speed["source_point_count"] = speed_source_count
        merged_speed["source_evaluated_point_count"] = speed_eval_count
        merged_speed["aggregated"] = len(merged_speed.get("points") or []) < speed_source_count

    analysis_base = blocks[0].get("analysis_base", "cyclic")
    return {
        "result": {
            "query_id": query_id,
            "query_status": "completed" if analysis_status != "failed" else "failed",
            "analysis_base": analysis_base,
            "summary": {
                "analysis_status": analysis_status,
                "overall_pct": overall_pct,
                "total_variables": len(final_variables),
                "conformant_variables": conformant_vars,
                "non_conformant_variables": non_conformant_vars,
                "no_data_variables": no_data_vars,
                "failed_variables": failed_vars,
                "evaluated_points": total_eval,
                "unevaluated_points": total_uneval,
                "evaluation_coverage_pct": summary_cov_pct,
                "evaluated_seconds": total_eval_sec,
                "unevaluated_seconds": total_uneval_sec,
                "period_start": period_start.isoformat(),
                "period_end": period_end.isoformat(),
            },
            "variables": final_variables,
            "diagnostics": diagnostics,
            "metadata": {
                "pi_request_count": pi_request_count,
                "pi_points_received": pi_points_received,
                "points_returned": sum(v["total_points"] for v in final_variables),
                "webid_cache_hits": None,
                "webid_cache_misses": None,
                "duration_ms": elapsed_ms,
                "tags_processed": tags_processed,
                "tags_failed": tags_failed,
                "webid_resolved": webid_resolved,
                "recorded_total_point_limit": 0,
                "recorded_returned_point_count": 0,
                "recorded_total_limit_reached": False,
                "recorded_tags_not_acquired": [],
                "recorded_reading_tags_not_acquired": [],
                "recorded_auxiliary_tags_not_acquired": [],
            },
            "dashboard_metrics": dashboard_metrics,
            "progress_percent": 100,
            "completed_variables": len(final_variables),
            "total_variables": len(final_variables),
        },
        "speed": merged_speed,
    }


async def _compute_block(
    base_materialized: MaterializedAnalysisData,
    provider,
    block_start: datetime,
    block_end: datetime,
    *,
    speed_target_points: int = DAILY_SPEED_TARGET_POINTS,
) -> dict[str, Any] | None:
    slice_request = base_materialized.request.model_copy(
        update={
            "start_time": block_start,
            "end_time": block_end,
            "align_recent_coverage": False,
        }
    )
    slice_materialized = MaterializedAnalysisData(
        request=slice_request,
        variables=base_materialized.variables,
        tag_variable_map=base_materialized.tag_variable_map,
        unique_tags=base_materialized.unique_tags,
    )
    store, registry = CepQueryStore(), QueryRegistry()
    query_id = str(uuid.uuid4())
    entry = await store.register(
        query_id,
        slice_request,
        len(slice_materialized.variables),
        len(slice_materialized.unique_tags) + len(slice_materialized.variables) + 3,
    )
    entry.ready_event.set()
    await CepAnalysisService(provider).run_analysis(
        query_id, slice_materialized, store, registry, panel_snapshot=True
    )
    entry = await store.get(query_id)
    if entry is None or entry.query_status != "completed" or entry.result is None:
        return None

    speed = next(iter(entry.variable_series.values()), None)
    speed_dict = None
    if speed is not None:
        built = await asyncio.to_thread(build_cep_plot, speed, block_start, block_end, speed_target_points)
        speed_dict = built.model_dump(mode="json", exclude={"non_conforming_points", "plot_context_points"})
    result_dict = entry.result.model_dump(mode="json", exclude={"recorded_series"})
    return extract_block_payload(result_dict, speed_dict)


def _load_cached_daily_rollups(
    equipment_id: int,
    day_dates: list[date],
    config_hash: str,
    session_factory,
) -> dict[date, dict[str, Any]]:
    if not day_dates:
        return {}
    with session_factory() as db:
        rows = db.scalars(
            select(CepDailyRollup).where(
                CepDailyRollup.equipment_id == equipment_id,
                CepDailyRollup.day_date.in_(day_dates),
                CepDailyRollup.config_hash == config_hash,
            )
        ).all()
        return {row.day_date: row.payload for row in rows}


def _upsert_daily_rollup(
    equipment_id: int,
    day_date: date,
    config_hash: str,
    period_start: datetime,
    period_end: datetime,
    payload: dict[str, Any],
    session_factory,
) -> None:
    now_utc = datetime.now(UTC)
    with session_factory() as db:
        dialect = db.bind.dialect.name if db.bind is not None else ""
        if dialect == "postgresql":
            stmt = pg_insert(CepDailyRollup).values(
                equipment_id=equipment_id,
                day_date=day_date,
                config_hash=config_hash,
                period_start=period_start,
                period_end=period_end,
                calculated_at=now_utc,
                payload=payload,
            ).on_conflict_do_update(
                index_elements=[CepDailyRollup.equipment_id, CepDailyRollup.day_date],
                set_={
                    "config_hash": config_hash,
                    "period_start": period_start,
                    "period_end": period_end,
                    "calculated_at": now_utc,
                    "payload": payload,
                },
            )
            db.execute(stmt)
        else:
            existing = db.get(CepDailyRollup, (equipment_id, day_date))
            if existing is None:
                db.add(CepDailyRollup(
                    equipment_id=equipment_id,
                    day_date=day_date,
                    config_hash=config_hash,
                    period_start=period_start,
                    period_end=period_end,
                    calculated_at=now_utc,
                    payload=payload,
                ))
            else:
                existing.config_hash = config_hash
                existing.period_start = period_start
                existing.period_end = period_end
                existing.calculated_at = now_utc
                existing.payload = payload
        db.commit()


async def calculate_incremental_snapshot(
    equipment_id: int,
    hours: int,
    end: datetime,
    start: datetime | None = None,
    *,
    session_factory=None,
) -> dict[str, Any] | None:
    """Calculate a multi-day snapshot using persisted daily rollups + live partial edge slices."""
    from app.api.cep import prepare_analysis

    t0 = time.monotonic()
    sf = session_factory or SessionLocal
    request = CepAnalysisRequest(
        equipment_id=equipment_id,
        start_time=start or (end - timedelta(hours=hours)),
        end_time=end,
        use_registered_tag_limits=True,
    )

    def prepare():
        with sf() as db:
            return prepare_analysis(db, request)

    materialized, provider = await asyncio.to_thread(prepare)
    config_hash = compute_equipment_config_hash(materialized)
    closed_days, partial_slices = split_period_into_blocks(
        request.start_time, request.end_time, datetime.now(UTC), PANEL_TIMEZONE,
    )

    cached = await asyncio.to_thread(
        _load_cached_daily_rollups,
        equipment_id,
        [d for d, _, _ in closed_days],
        config_hash,
        sf,
    )

    timed_blocks: list[tuple[datetime, dict[str, Any]]] = []
    hits = 0
    misses = 0

    for day_date, d_start, d_end in closed_days:
        block = cached.get(day_date)
        if block is None:
            misses += 1
            block = await _compute_block(materialized, provider, d_start, d_end)
            if block is None:
                return None
            await asyncio.to_thread(
                _upsert_daily_rollup,
                equipment_id,
                day_date,
                config_hash,
                d_start,
                d_end,
                block,
                sf,
            )
        else:
            hits += 1
        timed_blocks.append((d_start, block))

    for p_start, p_end in partial_slices:
        block = await _compute_block(materialized, provider, p_start, p_end)
        if block is None:
            return None
        timed_blocks.append((p_start, block))

    timed_blocks.sort(key=lambda item: item[0])
    ordered_blocks = [b for _, b in timed_blocks]
    elapsed_ms = int((time.monotonic() - t0) * 1000)

    logger.info(
        "CEP incremental snapshot equipment=%s hours=%s closed_hits=%d closed_misses=%d partials=%d duration_ms=%d",
        equipment_id, hours, hits, misses, len(partial_slices), elapsed_ms,
    )
    return await asyncio.to_thread(
        merge_block_payloads,
        ordered_blocks,
        request.start_time,
        request.end_time,
        str(uuid.uuid4()),
        elapsed_ms,
    )


def prune_expired_daily_rollups(
    retention_days: int | None = None,
    now_utc: datetime | None = None,
    *,
    session_factory=None,
) -> int:
    """Delete daily CEP rollup rows older than ``retention_days`` local calendar days."""
    days = settings.cep_daily_rollup_retention_days if retention_days is None else retention_days
    if days <= 0:
        return 0
    ref_utc = (now_utc or datetime.now(UTC)).astimezone(UTC)
    cutoff_date = ref_utc.astimezone(PANEL_TIMEZONE).date() - timedelta(days=days)
    sf = session_factory or SessionLocal
    with sf() as db:
        if db.bind is not None and not inspect(db.bind).has_table(CepDailyRollup.__tablename__):
            return 0
        res = db.execute(delete(CepDailyRollup).where(CepDailyRollup.day_date < cutoff_date))
        db.commit()
        deleted = int(res.rowcount or 0)
    if deleted > 0:
        logger.info("CEP daily rollups pruned: deleted=%d cutoff_date=%s", deleted, cutoff_date.isoformat())
    return deleted
