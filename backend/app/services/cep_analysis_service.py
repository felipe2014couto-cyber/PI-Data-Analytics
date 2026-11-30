"""CEP Analysis Service — orchestrates the full CEP analysis workflow.

This service coordinates:
1. Loading materialized data (already done by endpoint)
2. Deduplicating PI tags
3. Resolving WebIds
4. Fetching RECORDED events (for compliance calculation)
5. Reusing or including RECORDED events for API response
6. Calculating compliance via cep_calculator
7. Building the final result
8. Transitions to terminal state

The service does NOT load from database — it receives materialized data.
The service does NOT register tasks in QueryRegistry — the endpoint does that.
"""
from __future__ import annotations

import asyncio
import logging
import math
from datetime import UTC, datetime
from zoneinfo import ZoneInfo
from typing import Awaitable, Callable

from app.core.config import settings
from app.integrations.pi.errors import PiIntegrationError
from app.integrations.pi.provider import PiDataProvider, PiValue
from app.schemas.cep_analysis import (
    CepAnalysisRequest,
    CepAnalysisMetadata,
    CepAnalysisResult,
    CepAnalysisSummary,
    CepDiagnostic,
    CepRecordedPoint,
    CepRecordedSeries,
    CepVariableResult,
    CepNonConformingPoint,
    CepVariableSeries,
    CepVariableSeriesPoint,
    MaterializedAnalysisData,
    MaterializedTag,
    MaterializedVariable,
)
from app.services.cep_calculator import (
    CepStatus,
    calculate_compliance,
    summarize_specification_metrics,
)
from app.services.cep_pi_adapter import pi_value_to_cep_sample
from app.services.cep_query_store import CepQueryStore
from app.services.query_registry import QueryRegistry

logger = logging.getLogger("pi_analytics_data.service.cep_analysis")


class CepAnalysisService:
    """Orchestrates CEP analysis."""

    def __init__(self, provider: PiDataProvider) -> None:
        self._provider = provider

    async def run_analysis(
        self,
        query_id: str,
        materialized_data: MaterializedAnalysisData,
        store: CepQueryStore,
        registry: QueryRegistry,
        *,
        panel_snapshot: bool = False,
    ) -> None:
        """Execute CEP analysis for an already-registered operation.

        The operation must be registered in the store before calling this method.
        The task must be registered in QueryRegistry by the caller (endpoint).
        The ready_event must be set after QueryRegistry registration.
        """
        try:
            # 1. Wait for the endpoint to finish QueryRegistry registration
            entry = await store.get(query_id)
            if entry is None:
                return
            await entry.ready_event.wait()

            # 2. Transition to running
            if not await store.set_running(query_id):
                return  # Already terminal
            analysis_started_at = datetime.now(UTC)

            # 3. Deduplicate tags — use the already-materialized unique tags
            unique_tags = materialized_data.unique_tags
            tag_variable_map = materialized_data.tag_variable_map

            # 4. Resolve WebIds
            web_ids, acquisition_diagnostics = await self._resolve_web_ids(unique_tags)
            await store.set_progress(query_id, 0, completed_work_units=1)

            reading_tag_ids = {var.reading_tag_id for var in materialized_data.variables}
            operating_tag_ids = {var.operating_tag_id for var in materialized_data.variables if var.operating_tag_id is not None}
            limit_and_target_ids = set()
            for var in materialized_data.variables:
                if var.lower_limit_tag_id:
                    limit_and_target_ids.add(var.lower_limit_tag_id)
                if var.upper_limit_tag_id:
                    limit_and_target_ids.add(var.upper_limit_tag_id)
                if var.target_tag_id:
                    limit_and_target_ids.add(var.target_tag_id)

            tag_count = len(unique_tags)
            acquired = 0

            async def acquisition_progress():
                nonlocal acquired
                acquired += 1
                await store.set_progress(query_id, 0, completed_work_units=1 + min(tag_count, acquired))

            # Each completed tag advances the real progress while the event
            # loop stays available to HTTP status requests.
            recorded_data, recorded_diagnostics = await self._fetch_recorded_for_analysis(
                web_ids, materialized_data.request.start_time,
                materialized_data.request.end_time,
                limit_tag_ids=limit_and_target_ids | operating_tag_ids | {
                    var.um_tag_id for var in materialized_data.variables if var.um_tag_id is not None
                },
                on_progress=acquisition_progress,
            )
            acquisition_diagnostics.extend(recorded_diagnostics)
            await store.set_progress(query_id, 0, completed_work_units=1 + tag_count)

            # 6. Calculate compliance for each variable
            variable_results = []
            non_conforming_points: dict[int, list[CepNonConformingPoint]] = {}
            calculated_points_by_var: dict[int, list[CepCalculatedPoint]] = {}
            tag_names = {tag.id: tag.pi_tag_name for tag in unique_tags}
            tag_types = {tag.id: tag.data_type for tag in unique_tags}
            collect_metrics = finish_metrics = None
            if panel_snapshot:
                from app.services.cep_panel_scheduler import is_speed

                collect_metrics, finish_metrics = await asyncio.to_thread(
                    self._dashboard_metrics_collector, materialized_data, recorded_data,
                )
            operating_cache: dict[tuple[int, str, str, bool], list[tuple[datetime, bool]]] = {}
            for var in materialized_data.variables:
                operating_transitions = None
                if var.operating_tag_id is not None and var.operating_operator and var.operating_value is not None:
                    operating_numeric = tag_types.get(var.operating_tag_id) == "NUMERIC"
                    op_key = (var.operating_tag_id, var.operating_operator, var.operating_value, operating_numeric)
                    operating_transitions = operating_cache.get(op_key)
                    if operating_transitions is None:
                        operating_transitions = await asyncio.to_thread(
                            self._compile_operating_transitions,
                            recorded_data.get(str(var.operating_tag_id), []),
                            var.operating_operator,
                            var.operating_value,
                            operating_numeric,
                        )
                        operating_cache[op_key] = operating_transitions
                else:
                    operating_numeric = False
                result, occurrences, calc_points = await asyncio.to_thread(
                    self._calculate_variable_compliance,
                    var, recorded_data, tag_variable_map,
                    tag_names=tag_names,
                    start_time=materialized_data.request.start_time,
                    end_time=materialized_data.request.end_time,
                    operating_numeric=operating_numeric,
                    operating_transitions=operating_transitions,
                )
                variable_results.append(result)
                if collect_metrics is not None:
                    await asyncio.to_thread(collect_metrics, var, calc_points)
                if not panel_snapshot or is_speed(result):
                    non_conforming_points[var.id] = occurrences
                    calculated_points_by_var[var.id] = calc_points
                del calc_points, occurrences
                await store.set_progress(
                    query_id,
                    len(variable_results),
                    completed_work_units=1 + tag_count + len(variable_results),
                )
                # Let the status endpoint/polling observe this completed unit
                # before the next variable starts.
                await asyncio.sleep(0)

            # 7. Fetch Recorded if requested
            recorded_series: list[CepRecordedSeries] = []
            recorded_metadata: dict[str, object] = {}
            if materialized_data.request.include_recorded:
                recorded_series, recorded_metadata = await self._fetch_recorded(
                    unique_tags, materialized_data.request.start_time,
                    materialized_data.request.end_time, tag_variable_map, web_ids,
                    reading_tag_ids=reading_tag_ids,
                )
                await store.set_progress(
                    query_id,
                    len(variable_results),
                    completed_work_units=2 + tag_count + len(variable_results),
                )

            # 8. Build result
            analysis_result = self._build_result(
                query_id, materialized_data, variable_results,
                recorded_series, recorded_metadata, acquisition_diagnostics,
                recorded_data, len(web_ids), analysis_started_at,
            )

            if materialized_data.request.use_registered_tag_limits or materialized_data.request.analysis_base == "unit":
                if finish_metrics is not None:
                    analysis_result.dashboard_metrics = await asyncio.to_thread(finish_metrics)
                else:
                    analysis_result.dashboard_metrics = await asyncio.to_thread(
                        self._dashboard_metrics, materialized_data, recorded_data, calculated_points_by_var,
                    )
                if materialized_data.request.analysis_base == "unit":
                    self._apply_unit_summary(analysis_result)


            work = 2 + tag_count + len(variable_results) + int(materialized_data.request.include_recorded)
            await store.set_progress(query_id, len(variable_results), completed_work_units=work)
            variable_series = {}
            series_variables = materialized_data.variables
            if panel_snapshot:
                from app.models.section import Section
                speed_results = [result for result in variable_results if is_speed(result)]
                # Prefer the same furnace speed as the interactive panel.
                if speed_results:
                    from sqlalchemy import select, func
                    from app.database.session import SessionLocal

                    def furnace_id():
                        with SessionLocal() as db:
                            return db.scalar(select(Section.id).where(
                                Section.equipment_id == materialized_data.request.equipment_id,
                                func.upper(Section.code) == "FORNO", Section.active.is_(True),
                            ))

                    oven = await asyncio.to_thread(furnace_id)
                    speed = next((result for result in speed_results if result.section_id == oven), speed_results[0])
                    series_variables = [var for var in series_variables if var.id == speed.variable_id]
                else:
                    series_variables = []
            for index, variable in enumerate(series_variables, 1):
                built = await asyncio.to_thread(
                    self._build_variable_series,
                    [variable], materialized_data.unique_tags, recorded_data,
                    non_conforming_points,
                    {variable.id: calculated_points_by_var.pop(variable.id)},
                )
                variable_series.update(built)
                await store.set_progress(query_id, len(variable_results), completed_work_units=work + index)

            # 9. Transition to terminal state
            status = self._determine_status(variable_results)
            await store.set_result(query_id, analysis_result, status, variable_series)

        except asyncio.CancelledError:
            # Technical cancellation from QueryRegistry
            # Do NOT convert failed to cancelled
            entry = await store.get(query_id)
            if entry is not None and entry.query_status not in (
                "completed", "failed", "cancelled"
            ):
                await store.set_cancelled(query_id)
            raise
        except Exception as exc:
            # Unhandled exceptions → failed
            logger.exception("CEP analysis failed for %s", query_id)
            failed_entry = await store.get(query_id)
            error_result = self._build_error_result(
                query_id,
                exc,
                failed_entry.progress_percent if failed_entry else 0,
                failed_entry.completed_variables if failed_entry else 0,
                failed_entry.total_variables if failed_entry else 0,
                failed_entry.request if failed_entry else materialized_data.request,
            )
            await store.set_result(query_id, error_result, "failed")
        finally:
            # Always unregister from QueryRegistry (idempotent)
            await registry.unregister(query_id)

    # -- Deduplication --

    def _deduplicate_tags(
        self, variables: list[MaterializedVariable]
    ) -> list[int]:
        """Collect unique tag IDs from all variables."""
        seen: set[int] = set()
        for var in variables:
            for tag_id in [var.reading_tag_id, var.lower_limit_tag_id,
                           var.upper_limit_tag_id, var.target_tag_id]:
                if tag_id is not None:
                    seen.add(tag_id)
        return sorted(seen)

    # -- WebId resolution --

    async def _resolve_web_ids(
        self, unique_tags: list[MaterializedTag]
    ) -> tuple[dict[int, str], list[CepDiagnostic]]:
        """Resolve cached and missing WebIds for the materialized PI tags."""
        result: dict[int, str] = {}
        diagnostics: list[CepDiagnostic] = []
        for tag in unique_tags:
            if tag.pi_web_id:
                result[tag.id] = tag.pi_web_id
                continue

            try:
                point = await self._provider.resolve_point(
                    f"\\\\{tag.pi_server}\\{tag.pi_tag_name}"
                )
            except PiIntegrationError as exc:
                logger.warning("WebId resolution failed for tag %s: %s", tag.pi_tag_name, exc)
                diagnostics.append(CepDiagnostic(
                    tag_id=tag.id,
                    tag_name=tag.pi_tag_name,
                    variable_ids=[],
                    error_code="WEBID_RESOLUTION_FAILED",
                    message="Não foi possível resolver a tag no PI Web API.",
                ))
                continue

            if point is None:
                diagnostics.append(CepDiagnostic(
                    tag_id=tag.id,
                    tag_name=tag.pi_tag_name,
                    variable_ids=[],
                    error_code="TAG_NOT_FOUND",
                    message="Tag não encontrada no PI Web API.",
                ))
                continue

            result[tag.id] = point.web_id
        return result, diagnostics

    # -- RECORDED fetch --

    async def _fetch_recorded_for_analysis(
        self,
        web_ids: dict[int, str],
        start_time: datetime,
        end_time: datetime,
        limit_tag_ids: set[int] | None = None,
        on_progress: Callable[[], Awaitable[None]] | None = None,
    ) -> tuple[dict[str, list[PiValue]], list[CepDiagnostic]]:
        """Fetch RECORDED events. Limits and targets include Outside seed boundary."""
        if not web_ids:
            return {}, []

        limit_tag_ids = limit_tag_ids or set()
        reading_web_ids = [web_id for tag_id, web_id in web_ids.items() if tag_id not in limit_tag_ids]
        limit_web_ids = [web_id for tag_id, web_id in web_ids.items() if tag_id in limit_tag_ids]

        tag_ids_by_web_id: dict[str, list[int]] = {}
        for tag_id, web_id in web_ids.items():
            tag_ids_by_web_id.setdefault(web_id, []).append(tag_id)
        mapped: dict[str, list[PiValue]] = {str(tag_id): [] for tag_id in web_ids}

        # Progress-aware calls read one tag at a time, rather than hiding all
        # acquisition work inside a batch before reporting the first update.
        if on_progress:
            for web_id in dict.fromkeys(reading_web_ids):
                try:
                    response = await self._provider.get_recorded_values(web_id, start_time, end_time)
                    for tag_id in tag_ids_by_web_id.get(web_id, []):
                        if tag_id not in limit_tag_ids:
                            mapped[str(tag_id)] = response.values
                except PiIntegrationError:
                    logger.warning("RECORDED acquisition failed for %s", web_id, exc_info=True)
                await on_progress()
        # Retain the batch contract for callers without progress tracking.
        elif reading_web_ids:
            try:
                responses = await self._provider.get_recorded_values_batch(
                    web_ids=list(set(reading_web_ids)),
                    start_time=start_time,
                    end_time=end_time,
                )
                for response in responses:
                    for tag_id in tag_ids_by_web_id.get(response.web_id, []):
                        if tag_id not in limit_tag_ids:
                            mapped[str(tag_id)] = response.values
            except PiIntegrationError as exc:
                logger.warning("RECORDED batch fetch failed: %s", exc)
                return {}, [
                    CepDiagnostic(
                        tag_id=tag_id,
                        tag_name="",
                        variable_ids=[],
                        error_code="PI_RECORDED_FAILED",
                        message="Falha ao adquirir eventos RECORDED no PI Web API.",
                    )
                    for tag_id in web_ids
                ]

        # 2. Fetch limit and target tags with Outside boundary (acquires active seed before start_time)
        if limit_web_ids:
            for l_web_id in set(limit_web_ids):
                try:
                    resp = await self._provider.get_recorded_values_boundary(
                        web_id=l_web_id,
                        start_time=start_time,
                        end_time=end_time,
                        boundary_type="Outside",
                    )
                    for tag_id in tag_ids_by_web_id.get(l_web_id, []):
                        if tag_id in limit_tag_ids:
                            mapped[str(tag_id)] = resp.values
                except (NotImplementedError, AttributeError):
                    try:
                        resp = await self._provider.get_recorded_values(
                            web_id=l_web_id,
                            start_time=start_time,
                            end_time=end_time,
                        )
                        for tag_id in tag_ids_by_web_id.get(l_web_id, []):
                            if tag_id in limit_tag_ids:
                                mapped[str(tag_id)] = resp.values
                    except Exception as exc:
                        logger.warning("Fallback limit fetch failed for %s: %s", l_web_id, exc)
                except Exception as exc:
                    logger.warning("Limit boundary fetch failed for %s: %s", l_web_id, exc)

                if on_progress:
                    await on_progress()

        diagnostics: list[CepDiagnostic] = []
        for tag_id_text, values in mapped.items():
            if not values:
                diagnostics.append(CepDiagnostic(
                    tag_id=int(tag_id_text),
                    tag_name="",
                    variable_ids=[],
                    error_code="NO_HISTORY_IN_PERIOD",
                    message="A tag não possui histórico no período informado.",
                ))
        return mapped, diagnostics

    def _exclude_machine_stopped(
        self,
        recorded_data: dict[str, list[PiValue]],
        reading_tag_ids: set[int] | None = None,
    ) -> dict[str, list[PiValue]]:
        """Remove -999 samples from reading tags before calculation.

        Limit tags retain their samples (including -999) so quality validation
        detects periods without active limits as SEM_DADOS rather than falling
        back to stale historical limits.
        """
        return {
            tag_id: [
                point for point in points
                if not (
                    (reading_tag_ids is None or (tag_id.isdigit() and int(tag_id) in reading_tag_ids))
                    and self._is_machine_stopped(point)
                )
            ]
            for tag_id, points in recorded_data.items()
        }

    @classmethod
    def _compile_operating_transitions(
        cls, states: list[PiValue], operation: str, expected: str, numeric: bool,
    ) -> list[tuple[datetime, bool]]:
        from operator import eq, ge, gt, le, lt, ne

        if not states:
            return []

        if numeric:
            reference = float(expected)
            compare = {"eq": eq, "ne": ne, "gt": gt, "gte": ge, "lt": lt, "lte": le}[operation]

            def matches(value: object) -> bool:
                return (isinstance(value, (int, float)) and not isinstance(value, bool)
                        and math.isfinite(value) and compare(value, reference))
        else:
            reference_text = expected.casefold()

            def matches(value: object) -> bool:
                if not isinstance(value, str):
                    return False
                normalized = value.casefold()
                return reference_text in normalized if operation == "contains" else normalized == reference_text

        is_sorted = True
        prev_ts = states[0].timestamp
        for point in states[1:]:
            if point.timestamp < prev_ts:
                is_sorted = False
                break
            prev_ts = point.timestamp
        ordered_states = states if is_sorted else sorted(states, key=lambda point: point.timestamp)

        transitions: list[tuple[datetime, bool]] = []
        prev_op = False
        for state in ordered_states:
            val = state.value
            stopped = type(val) is float and val == -999.0 or (type(val) is int and val == -999)
            op = (
                state.good
                and not state.questionable
                and not stopped
                and matches(val)
            )
            if op != prev_op:
                transitions.append((state.timestamp, op))
                prev_op = op
        return transitions

    @classmethod
    def _operating_readings(
        cls, readings: list[PiValue], states: list[PiValue],
        operation: str, expected: str, numeric: bool,
        transitions: list[tuple[datetime, bool]] | None = None,
    ) -> list[PiValue]:
        if not readings:
            return []
        compiled = (
            transitions
            if transitions is not None
            else cls._compile_operating_transitions(states, operation, expected, numeric)
        )
        if not compiled:
            return []

        is_sorted = True
        prev_ts = readings[0].timestamp
        for point in readings[1:]:
            if point.timestamp < prev_ts:
                is_sorted = False
                break
            prev_ts = point.timestamp
        ordered_readings = readings if is_sorted else sorted(readings, key=lambda point: point.timestamp)

        n_trans = len(compiled)
        idx = 0
        is_operating = False
        eligible: list[PiValue] = []
        append = eligible.append
        for reading in ordered_readings:
            r_ts = reading.timestamp
            while idx < n_trans and compiled[idx][0] <= r_ts:
                is_operating = compiled[idx][1]
                idx += 1
            if is_operating:
                append(reading)
        return eligible

    @staticmethod
    def _is_machine_stopped(point: PiValue) -> bool:
        return (
            not isinstance(point.value, bool)
            and isinstance(point.value, (int, float))
            and point.value == -999
        )

    # -- Recorded fetch --

    async def _fetch_recorded(
        self,
        unique_tags: list[MaterializedTag],
        start_time: datetime,
        end_time: datetime,
        tag_variable_map: dict[int, list[int]],
        web_ids: dict[int, str],
        reading_tag_ids: set[int] | None = None,
    ) -> tuple[list[CepRecordedSeries], dict[str, object]]:
        """Fetch Recorded data respecting individual and aggregate limits."""
        individual_limit = settings.pi_cep_recorded_max_points_per_tag
        aggregate_limit = settings.pi_cep_recorded_max_total_points

        reading_ids = reading_tag_ids or set()
        reading_tags = sorted(
            [t for t in unique_tags if t.id in reading_ids],
            key=lambda t: t.pi_tag_name,
        )
        auxiliary_tags = sorted(
            [t for t in unique_tags if t.id not in reading_ids],
            key=lambda t: t.pi_tag_name,
        )
        sorted_tags = reading_tags + auxiliary_tags
        remaining_aggregate = aggregate_limit

        recorded_series: list[CepRecordedSeries] = []
        not_acquired: list[str] = []
        reading_not_acquired: list[str] = []
        auxiliary_not_acquired: list[str] = []
        total_returned = 0
        any_aggregate_truncation = False

        for tag in sorted_tags:
            is_reading = tag.id in reading_ids
            if remaining_aggregate <= 0:
                not_acquired.append(tag.pi_tag_name)
                if is_reading:
                    reading_not_acquired.append(tag.pi_tag_name)
                else:
                    auxiliary_not_acquired.append(tag.pi_tag_name)
                continue

            web_id = web_ids.get(tag.id)
            if not web_id:
                not_acquired.append(tag.pi_tag_name)
                if is_reading:
                    reading_not_acquired.append(tag.pi_tag_name)
                else:
                    auxiliary_not_acquired.append(tag.pi_tag_name)
                continue

            budget = min(individual_limit, remaining_aggregate)

            # Reverse query: start_time=fim, end_time=início
            try:
                raw_values = await self._provider.get_recorded_values(
                    web_id=web_id,
                    start_time=end_time,
                    end_time=start_time,
                    max_count=budget + 1,
                )
                points_desc = raw_values.values
            except PiIntegrationError as exc:
                logger.warning("Recorded fetch failed for tag %s: %s", tag.pi_tag_name, exc)
                not_acquired.append(tag.pi_tag_name)
                if is_reading:
                    reading_not_acquired.append(tag.pi_tag_name)
                else:
                    auxiliary_not_acquired.append(tag.pi_tag_name)
                continue

            # Determine truncation
            individual_bound = individual_limit <= remaining_aggregate
            aggregate_bound = remaining_aggregate <= individual_limit

            if len(points_desc) > budget:
                truncated = True
                source_point_count = None
                selected_desc = points_desc[:budget]
                selected = sorted(selected_desc, key=lambda p: p.timestamp)

                if individual_bound and aggregate_bound:
                    # Both limits hit — both confirmed
                    any_aggregate_truncation = True
                elif aggregate_bound:
                    any_aggregate_truncation = True
                # individual_bound alone doesn't trigger aggregate flag

                remaining_aggregate -= budget
            elif len(points_desc) > 0:
                truncated = False
                source_point_count = len(points_desc)
                selected = sorted(points_desc, key=lambda p: p.timestamp)
                remaining_aggregate -= len(points_desc)
            else:
                truncated = False
                source_point_count = 0
                selected = []

            total_returned += len(selected)

            series = CepRecordedSeries(
                tag_id=tag.id,
                tag_name=tag.pi_tag_name,
                variable_ids=tag_variable_map.get(tag.id, []),
                points=[self._to_recorded_point(p) for p in selected],
                truncated=truncated,
                source_point_count=source_point_count,
            )
            recorded_series.append(series)

        metadata = {
            "recorded_total_point_limit": aggregate_limit,
            "recorded_returned_point_count": total_returned,
            "recorded_total_limit_reached": any_aggregate_truncation,
            "recorded_tags_not_acquired": not_acquired,
            "recorded_reading_tags_not_acquired": reading_not_acquired,
            "recorded_auxiliary_tags_not_acquired": auxiliary_not_acquired,
        }

        return recorded_series, metadata

    def _to_recorded_point(self, pv: PiValue) -> CepRecordedPoint:
        """Convert a PiValue to a CepRecordedPoint."""
        return CepRecordedPoint(
            timestamp=pv.timestamp,
            value=pv.value if isinstance(pv.value, (int, float)) else None,
            good=pv.good,
            questionable=pv.questionable,
            substituted=pv.substituted,
        )

    # -- Compliance calculation --

    def _calculate_variable_compliance(
        self,
        var: MaterializedVariable,
        recorded_data: dict[str, list[PiValue]],
        tag_variable_map: dict[int, list[int]],
        tag_names: dict[int, str] | None = None,
        start_time: datetime | None = None,
        end_time: datetime | None = None,
        operating_numeric: bool = False,
        operating_transitions: list[tuple[datetime, bool]] | None = None,
    ) -> tuple[CepVariableResult, list[CepNonConformingPoint], list[CepCalculatedPoint]]:
        """Calculate compliance for a single variable."""
        tag_names = tag_names or {}
        reading_values = recorded_data.get(str(var.reading_tag_id), [])
        if end_time is not None:
            reading_values = [
                point for point in reading_values
                if (start_time is None or start_time <= point.timestamp) and point.timestamp < end_time and not self._is_machine_stopped(point)
            ]
        if var.operating_tag_id is not None and var.operating_operator and var.operating_value is not None:
            reading_values = self._operating_readings(
                reading_values, recorded_data.get(str(var.operating_tag_id), []),
                var.operating_operator, var.operating_value, operating_numeric,
                transitions=operating_transitions,
            )
        lower_values = recorded_data.get(str(var.lower_limit_tag_id), []) if var.lower_limit_tag_id else []
        upper_values = recorded_data.get(str(var.upper_limit_tag_id), []) if var.upper_limit_tag_id else []
        target_values = recorded_data.get(str(var.target_tag_id), []) if var.target_tag_id else []

        reading_samples_count = len(reading_values)
        lower_limit_samples_count = len(lower_values)
        upper_limit_samples_count = len(upper_values)
        has_configured_limits = bool(var.lower_limit_tag_id and var.upper_limit_tag_id)

        lower_seed_found = False
        upper_seed_found = False
        if start_time is not None:
            lower_seed_found = any(v.timestamp < start_time for v in lower_values)
            upper_seed_found = any(v.timestamp < start_time for v in upper_values)

        # Convert to CepSample
        reading_samples = [pi_value_to_cep_sample(v) for v in reading_values]
        lower_samples = [pi_value_to_cep_sample(v) for v in lower_values]
        upper_samples = [pi_value_to_cep_sample(v) for v in upper_values]
        target_samples = [pi_value_to_cep_sample(v) for v in target_values] if target_values else None

        try:
            _points, summary = calculate_compliance(
                reading_samples, lower_samples, upper_samples, target_samples
            )
        except Exception as exc:
            logger.warning("Compliance calculation failed for variable %s: %s", var.id, exc)
            return CepVariableResult(
                variable_id=var.id,
                code=var.code,
                name=var.name,
                equipment_id=var.equipment_id,
                section_id=var.section_id,
                variable_type_id=var.variable_type_id,
                reading_tag_id=var.reading_tag_id,
                reading_tag_name=tag_names.get(var.reading_tag_id),
                lower_limit_tag_id=var.lower_limit_tag_id,
                lower_limit_tag_name=tag_names.get(var.lower_limit_tag_id) if var.lower_limit_tag_id else None,
                upper_limit_tag_id=var.upper_limit_tag_id,
                upper_limit_tag_name=tag_names.get(var.upper_limit_tag_id) if var.upper_limit_tag_id else None,
                reading_samples_count=reading_samples_count,
                lower_limit_samples_count=lower_limit_samples_count,
                upper_limit_samples_count=upper_limit_samples_count,
                lower_seed_found=lower_seed_found,
                upper_seed_found=upper_seed_found,
                has_configured_limits=has_configured_limits,
                status="error",
            ), [], []

        total_classifiable = summary.total_classifiable
        no_data_count = summary.no_data

        no_data_reasons: dict[str, int] = {}
        if no_data_count > 0:
            from collections import Counter

            sem_dados = CepStatus.SEM_DADOS
            raw_reasons = Counter(
                p.sem_dados_reason for p in _points
                if p.status is sem_dados and p.sem_dados_reason
            )
            for reason, count in raw_reasons.items():
                if reason == "lower limit unavailable" and has_configured_limits and lower_limit_samples_count == 0 and not lower_seed_found:
                    mapped_reason = "limite cadastrado mas sem amostras locais (limite inferior)"
                elif reason == "upper limit unavailable" and has_configured_limits and upper_limit_samples_count == 0 and not upper_seed_found:
                    mapped_reason = "limite cadastrado mas sem amostras locais (limite superior)"
                elif reason == "lower limit unavailable" and not var.lower_limit_tag_id:
                    mapped_reason = "limite inferior não cadastrado"
                elif reason == "upper limit unavailable" and not var.upper_limit_tag_id:
                    mapped_reason = "limite superior não cadastrado"
                else:
                    mapped_reason = reason
                no_data_reasons[mapped_reason] = no_data_reasons.get(mapped_reason, 0) + count

        if total_classifiable == 0 and no_data_count == 0:
            status = "no_data"
            conformity_pct = None
            if reading_samples_count == 0:
                no_data_reasons["sem amostras locais da tag de processo"] = 0
            elif not has_configured_limits:
                no_data_reasons["limites não cadastrados"] = 0
        elif total_classifiable == 0:
            status = "no_data"
            conformity_pct = None
        else:
            status = "processed"
            conformity_pct = summary.conformity_pct

        non_conformant = summary.non_conformant_below + summary.non_conformant_above
        if non_conformant > 0:
            below_status = CepStatus.FORA_DO_LIMITE_INFERIOR
            above_status = CepStatus.FORA_DO_LIMITE_SUPERIOR
            occurrences = [
                CepNonConformingPoint(
                    timestamp=point.timestamp,
                    value=point.reading_effective,
                    lower_limit=point.lower_effective,
                    upper_limit=point.upper_effective,
                )
                for point in _points
                if (point.status is below_status or point.status is above_status)
                and point.reading_effective is not None
            ]
        else:
            occurrences = []

        total_points = summary.total_classifiable + summary.no_data
        evaluated_points = summary.total_classifiable
        unevaluated_points = summary.no_data
        coverage_pct = (evaluated_points / total_points * 100.0) if total_points > 0 else None

        return CepVariableResult(
            variable_id=var.id,
            code=var.code,
            name=var.name,
            equipment_id=var.equipment_id,
            section_id=var.section_id,
            variable_type_id=var.variable_type_id,
            reading_tag_id=var.reading_tag_id,
            reading_tag_name=tag_names.get(var.reading_tag_id),
            lower_limit_tag_id=var.lower_limit_tag_id,
            lower_limit_tag_name=tag_names.get(var.lower_limit_tag_id) if var.lower_limit_tag_id else None,
            upper_limit_tag_id=var.upper_limit_tag_id,
            upper_limit_tag_name=tag_names.get(var.upper_limit_tag_id) if var.upper_limit_tag_id else None,
            reading_samples_count=reading_samples_count,
            lower_limit_samples_count=lower_limit_samples_count,
            upper_limit_samples_count=upper_limit_samples_count,
            lower_seed_found=lower_seed_found,
            upper_seed_found=upper_seed_found,
            has_configured_limits=has_configured_limits,
            specification_metrics=summarize_specification_metrics(_points),
            conformity_pct=conformity_pct,
            total_points=total_points,
            conformant=summary.conformant,
            non_conformant=non_conformant,
            no_data=summary.no_data,
            evaluated_points=evaluated_points,
            unevaluated_points=unevaluated_points,
            evaluation_coverage_pct=coverage_pct,
            no_data_reasons=no_data_reasons,
            status=status,
        ), occurrences, _points

    @classmethod
    def _dashboard_metrics(cls, materialized, recorded_data, calculated_points):
        collect, finish = cls._dashboard_metrics_collector(materialized, recorded_data)
        for var in materialized.variables:
            collect(var, calculated_points.get(var.id, []))
        return finish()

    @classmethod
    def _dashboard_metrics_collector(cls, materialized, recorded_data):
        timezone = ZoneInfo("America/Sao_Paulo")
        utc_tz = UTC
        shifts = {"TM": [0, 0], "TT": [0, 0], "TN": [0, 0]}
        units: dict[str, list[int]] = {}
        base_unit_by_variable = {}

        req_start = materialized.request.start_time
        req_end = materialized.request.end_time
        start_off = req_start.astimezone(timezone).utcoffset()
        end_off = req_end.astimezone(timezone).utcoffset()
        mid_off = (req_start + (req_end - req_start) / 2).astimezone(timezone).utcoffset()
        fixed_offset_hours = (
            int(start_off.total_seconds() // 3600)
            if start_off is not None and start_off == end_off == mid_off and start_off.total_seconds() % 3600 == 0
            else None
        )

        if fixed_offset_hours is not None:
            def shift_at(timestamp):
                if timestamp.tzinfo is utc_tz:
                    hour = (timestamp.hour + fixed_offset_hours) % 24
                else:
                    hour = timestamp.astimezone(timezone).hour
                return "TM" if 7 <= hour < 15 else "TT" if 15 <= hour < 23 else "TN"
        else:
            def shift_at(timestamp):
                hour = timestamp.astimezone(timezone).hour
                return "TM" if 7 <= hour < 15 else "TT" if 15 <= hour < 23 else "TN"

        exclusions_by_tag = {var.um_tag_id: var.um_exclusions for var in materialized.variables}

        def unit_at_event(event, tag_id):
            if (not event.good or event.questionable or event.substituted
                    or cls._is_machine_stopped(event) or not isinstance(event.value, str)):
                return None
            value = event.value.strip()
            if not value or value == "-999" or any(
                fragment in value.casefold() for fragment in exclusions_by_tag.get(tag_id, ())
            ):
                return None
            return value

        unit_events = {
            tag_id: [(event.timestamp, unit_at_event(event, tag_id)) for event in events]
            for tag_id, events in (
                (tag_id, recorded_data.get(str(tag_id), []))
                for tag_id in {var.um_tag_id for var in materialized.variables if var.um_tag_id is not None}
            )
        }
        sem_dados = CepStatus.SEM_DADOS
        conforme = CepStatus.CONFORME
        tm_counts = shifts["TM"]
        tt_counts = shifts["TT"]
        tn_counts = shifts["TN"]

        def collect(var, points):
            variable_units: dict[str, list[int]] = {}
            events_list = unit_events.get(var.um_tag_id, [])
            n_events = len(events_list)
            ev_idx = 0
            unit = None
            has_unit_events = n_events > 0
            if fixed_offset_hours is not None:
                for point in points:
                    p_status = point.status
                    if p_status is sem_dados:
                        continue
                    is_conf = 1 if p_status is conforme else 0
                    ts = point.timestamp
                    hour = (ts.hour + fixed_offset_hours) % 24 if ts.tzinfo is utc_tz else ts.astimezone(timezone).hour
                    s_counts = tm_counts if 7 <= hour < 15 else tt_counts if 15 <= hour < 23 else tn_counts
                    s_counts[0] += is_conf
                    s_counts[1] += 1
                    if has_unit_events:
                        while ev_idx < n_events and events_list[ev_idx][0] <= ts:
                            unit = events_list[ev_idx][1]
                            ev_idx += 1
                        if unit is not None:
                            u_counts = units.get(unit)
                            if u_counts is None:
                                u_counts = [0, 0]
                                units[unit] = u_counts
                            u_counts[0] += is_conf
                            u_counts[1] += 1
                            vu_counts = variable_units.get(unit)
                            if vu_counts is None:
                                vu_counts = [0, 0]
                                variable_units[unit] = vu_counts
                            vu_counts[0] += is_conf
                            vu_counts[1] += 1
            else:
                for point in points:
                    p_status = point.status
                    if p_status is sem_dados:
                        continue
                    is_conf = 1 if p_status is conforme else 0
                    ts = point.timestamp
                    s_counts = shifts[shift_at(ts)]
                    s_counts[0] += is_conf
                    s_counts[1] += 1
                    if has_unit_events:
                        while ev_idx < n_events and events_list[ev_idx][0] <= ts:
                            unit = events_list[ev_idx][1]
                            ev_idx += 1
                        if unit is not None:
                            for groups in (units, variable_units):
                                counts = groups.setdefault(unit, [0, 0])
                                counts[0] += is_conf
                                counts[1] += 1
            base_unit_by_variable[str(var.id)] = {
                "conformity_sum": sum(conforming / total for conforming, total in variable_units.values()),
                "evaluated": len(variable_units),
            }

        def finish():
            production = None
            source_ids = {var.um_tag_id for var in materialized.variables if var.production_reference and var.um_tag_id}
            if len(source_ids) == 1:
                events = unit_events.get(next(iter(source_ids)), [])
                if events:
                    production = {shift: 0 for shift in shifts}
                    previous = None
                    counted_units = set()
                    for timestamp, unit in events:
                        if timestamp >= materialized.request.start_time and unit and unit != previous and unit not in counted_units:
                            production[shift_at(timestamp)] += 1
                            counted_units.add(unit)
                        previous = unit

            def summarize(groups):
                return [{"label": label, "conformant": counts[0], "evaluated": counts[1]}
                        for label, counts in groups.items()]

            return {"by_shift": summarize(shifts), "by_unit": summarize(units), "production_by_shift": production,
                    "base_unit_by_variable": base_unit_by_variable}

        return collect, finish

    @staticmethod
    def _apply_unit_summary(result: CepAnalysisResult) -> None:
        by_variable = (result.dashboard_metrics or {}).get("base_unit_by_variable", {})
        conformant = non_conformant = no_data = evaluated_units = 0
        conformity_sum = 0.0

        for variable in result.variables:
            if variable.status == "error":
                continue
            counts = by_variable.get(str(variable.variable_id), {})
            count = counts.get("evaluated", 0)
            if not count:
                variable.status = "no_data"
                variable.conformity_pct = None
                no_data += 1
                continue
            total = counts["conformity_sum"]
            variable.conformity_pct = 100 * total / count
            evaluated_units += count
            conformity_sum += total
            if total == count:
                conformant += 1
            else:
                non_conformant += 1

        result.summary.overall_pct = 100 * conformity_sum / evaluated_units if evaluated_units else None
        result.summary.conformant_variables = conformant
        result.summary.non_conformant_variables = non_conformant
        result.summary.no_data_variables = no_data

    def _build_variable_series(
        self,
        variables: list[MaterializedVariable],
        tags: list[MaterializedTag],
        recorded_data: dict[str, list[PiValue]],
        non_conforming_points: dict[int, list[CepNonConformingPoint]],
        calculated_points: dict[int, list[CepCalculatedPoint]] | None = None,
    ) -> dict[int, CepVariableSeries]:
        """Build chart data using effective limits calculated at each RECORDED reading timestamp."""
        tag_names = {tag.id: tag.pi_tag_name for tag in tags}
        series_by_variable: dict[int, CepVariableSeries] = {}
        for var in variables:
            calc_points = (calculated_points or {}).get(var.id, [])
            points = []
            lower_values = []
            upper_values = []
            for cp in calc_points:
                points.append(CepVariableSeriesPoint(
                    timestamp=cp.timestamp,
                    value=cp.reading_effective,
                    lower_limit=cp.lower_effective,
                    upper_limit=cp.upper_effective,
                ))
                if cp.lower_effective is not None:
                    lower_values.append(cp.lower_effective)
                if cp.upper_effective is not None:
                    upper_values.append(cp.upper_effective)

            series_by_variable[var.id] = CepVariableSeries(
                variable_id=var.id,
                variable_name=var.name,
                analysis_tag=tag_names.get(var.reading_tag_id, ""),
                lower_limit=lower_values[0] if lower_values and all(value == lower_values[0] for value in lower_values) else None,
                upper_limit=upper_values[0] if upper_values and all(value == upper_values[0] for value in upper_values) else None,
                points=points,
                non_conforming_points=non_conforming_points.get(var.id, []),
            )
        return series_by_variable

    # -- Result building --

    def _build_result(
        self,
        query_id: str,
        materialized_data: MaterializedAnalysisData,
        variable_results: list[CepVariableResult],
        recorded_series: list[CepRecordedSeries],
        recorded_metadata: dict[str, object],
        acquisition_diagnostics: list[CepDiagnostic],
        recorded_data: dict[str, list[PiValue]],
        resolved_webid_count: int,
        analysis_started_at: datetime,
    ) -> CepAnalysisResult:
        """Build the final analysis result."""
        # Summary
        total = len(variable_results)
        conformant = sum(1 for v in variable_results if v.status == "processed" and v.non_conformant == 0)
        non_conformant = sum(1 for v in variable_results if v.status == "processed" and v.non_conformant > 0)
        no_data = sum(1 for v in variable_results if v.status == "no_data")
        failed = sum(1 for v in variable_results if v.status == "error")

        # overall_pct
        eligible_conformant = sum(v.conformant for v in variable_results if v.status == "processed")
        eligible_total = sum(v.conformant + v.non_conformant for v in variable_results if v.status == "processed")
        overall_pct = (eligible_conformant / eligible_total * 100) if eligible_total > 0 else None

        # evaluation coverage
        total_eval = sum(v.evaluated_points for v in variable_results)
        total_uneval = sum(v.unevaluated_points for v in variable_results)
        total_pts = total_eval + total_uneval
        summary_cov_pct = (total_eval / total_pts * 100.0) if total_pts > 0 else None

        # analysis_status
        has_useful = any(v.status == "processed" for v in variable_results)
        has_error = any(v.status == "error" for v in variable_results)
        if not has_error:
            analysis_status = "completed"
        elif has_useful:
            analysis_status = "partial"
        else:
            analysis_status = "failed"

        summary = CepAnalysisSummary(
            analysis_status=analysis_status,  # type: ignore[arg-type]
            overall_pct=overall_pct,
            total_variables=total,
            conformant_variables=conformant,
            non_conformant_variables=non_conformant,
            no_data_variables=no_data,
            failed_variables=failed,
            evaluated_points=total_eval,
            unevaluated_points=total_uneval,
            evaluation_coverage_pct=summary_cov_pct,
            period_start=materialized_data.request.start_time,
            period_end=materialized_data.request.end_time,
        )

        # Diagnostics
        diagnostics = self._build_diagnostics(variable_results, recorded_metadata)
        tag_names = {tag.id: tag.pi_tag_name for tag in materialized_data.unique_tags}
        tag_variable_map = materialized_data.tag_variable_map
        for diagnostic in acquisition_diagnostics:
            diagnostics.append(diagnostic.model_copy(update={
                "tag_name": diagnostic.tag_name or tag_names.get(diagnostic.tag_id, ""),
                "variable_ids": diagnostic.variable_ids or tag_variable_map.get(diagnostic.tag_id, []),
            }))

        # Metadata
        rec_limit = recorded_metadata.get("recorded_total_point_limit", 0)
        rec_returned = recorded_metadata.get("recorded_returned_point_count", 0)
        rec_reached = recorded_metadata.get("recorded_total_limit_reached", False)
        rec_not_acquired = recorded_metadata.get("recorded_tags_not_acquired", [])
        rec_reading_not_acquired = recorded_metadata.get("recorded_reading_tags_not_acquired", [])
        rec_auxiliary_not_acquired = recorded_metadata.get("recorded_auxiliary_tags_not_acquired", [])

        metadata = CepAnalysisMetadata(
            pi_request_count=resolved_webid_count,
            pi_points_received=sum(len(points) for points in recorded_data.values()),
            points_returned=sum(v.total_points for v in variable_results),
            tags_processed=resolved_webid_count,
            tags_failed=sum(
                1
                for d in diagnostics
                if d.error_code in {"TAG_NOT_FOUND", "WEBID_RESOLUTION_FAILED", "PI_RECORDED_FAILED"}
            ),
            webid_resolved=resolved_webid_count,
            duration_ms=int((datetime.now(UTC) - analysis_started_at).total_seconds() * 1000),
            recorded_total_point_limit=rec_limit if isinstance(rec_limit, int) else 0,
            recorded_returned_point_count=rec_returned if isinstance(rec_returned, int) else 0,
            recorded_total_limit_reached=rec_reached if isinstance(rec_reached, bool) else False,
            recorded_tags_not_acquired=rec_not_acquired if isinstance(rec_not_acquired, list) else [],
            recorded_reading_tags_not_acquired=rec_reading_not_acquired if isinstance(rec_reading_not_acquired, list) else [],
            recorded_auxiliary_tags_not_acquired=rec_auxiliary_not_acquired if isinstance(rec_auxiliary_not_acquired, list) else [],
        )

        # Build result
        result = CepAnalysisResult(
            query_id=query_id,
            query_status="completed" if analysis_status != "failed" else "failed",
            analysis_base=materialized_data.request.analysis_base,
            summary=summary,
            variables=variable_results,
            diagnostics=diagnostics,
            recorded_series=recorded_series if materialized_data.request.include_recorded else None,
            metadata=metadata,
        )

        return result

    def _build_diagnostics(
        self,
        variable_results: list[CepVariableResult],
        recorded_metadata: dict[str, object],
    ) -> list[CepDiagnostic]:
        """Build diagnostics for failed variables and recorded limits."""
        diagnostics: list[CepDiagnostic] = []

        # Diagnostics for error variables
        for var in variable_results:
            if var.status == "error":
                diagnostics.append(CepDiagnostic(
                    tag_id=0,
                    tag_name="",
                    variable_ids=[var.variable_id],
                    error_code="VARIABLE_CALCULATION_ERROR",
                    message=f"Falha no cálculo da variável {var.code}.",
                ))

        # Diagnostics for recorded total limit
        if recorded_metadata.get("recorded_total_limit_reached"):
            not_acquired = recorded_metadata.get("recorded_tags_not_acquired", [])
            if isinstance(not_acquired, list):
                for tag_name in not_acquired:
                    diagnostics.append(CepDiagnostic(
                        tag_id=0,
                        tag_name=str(tag_name),
                        variable_ids=[],
                        error_code="CEP_RECORDED_TOTAL_LIMIT_REACHED",
                        message=f"Tag {tag_name} não adquirida devido ao limite agregado de pontos Recorded.",
                    ))

        return diagnostics

    def _determine_status(
        self, variable_results: list[CepVariableResult]
    ) -> str:
        """Determine the terminal query status."""
        has_useful = any(v.status == "processed" for v in variable_results)
        has_error = any(v.status == "error" for v in variable_results)

        if has_useful or not has_error:
            return "completed"
        return "failed"

    def _build_error_result(
        self, query_id: str, exc: Exception,
        progress_percent: int = 0,
        completed_variables: int = 0,
        total_variables: int = 0,
        request: CepAnalysisRequest | None = None,
    ) -> CepAnalysisResult:
        """Build a safe error result without exposing SQL or stored samples."""
        now = datetime.now(UTC)
        summary = CepAnalysisSummary(
            analysis_status="failed",
            total_variables=total_variables,
            failed_variables=total_variables,
            period_start=request.start_time if request else now,
            period_end=request.end_time if request else now,
        )
        return CepAnalysisResult(
            query_id=query_id,
            query_status="failed",
            analysis_base=request.analysis_base if request else "cyclic",
            summary=summary,
            variables=[],
            diagnostics=[
                CepDiagnostic(
                    tag_id=0,
                    tag_name="",
                    variable_ids=[],
                    error_code="INTERNAL_ERROR",
                    message="Não foi possível concluir ou salvar a análise. Consulte os logs do servidor e execute novamente.",
                )
            ],
            metadata=CepAnalysisMetadata(),
            progress_percent=progress_percent,
            completed_variables=completed_variables,
            total_variables=total_variables,
        )
