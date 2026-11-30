"""Pure CEP calculator — no database, no PI Web API, no state.

Input types mirror the PiValue dataclass from the PI integration layer
but are defined here as plain dataclasses to keep the calculator independent.
"""
from __future__ import annotations

import bisect
import math
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Dict, List, Optional, Set, Tuple


# ---------------------------------------------------------------------------
# Input data structures
# ---------------------------------------------------------------------------

class PointQuality:
    """Quality flags for a single data point, matching PI semantics."""

    __slots__ = ("good", "questionable", "substituted")

    def __init__(
        self,
        good: bool = True,
        questionable: bool = False,
        substituted: bool = False,
    ) -> None:
        self.good = good
        self.questionable = questionable
        self.substituted = substituted

    def __repr__(self) -> str:
        return (
            f"PointQuality(good={self.good}, questionable={self.questionable}, "
            f"substituted={self.substituted})"
        )


@dataclass(slots=True)
class CepSample:
    """A single timestamped sample with value and quality."""
    timestamp: datetime
    value: Optional[float]
    quality: PointQuality = field(default_factory=PointQuality)


# ---------------------------------------------------------------------------
# Output data structures
# ---------------------------------------------------------------------------

class CepStatus(str, Enum):
    CONFORME = "CONFORME"
    FORA_DO_LIMITE_INFERIOR = "FORA_DO_LIMITE_INFERIOR"
    FORA_DO_LIMITE_SUPERIOR = "FORA_DO_LIMITE_SUPERIOR"
    SEM_DADOS = "SEM_DADOS"


class ImputationMethod(str, Enum):
    NEIGHBOR_MEAN = "NEIGHBOR_MEAN"


@dataclass(slots=True)
class RecoveredValue:
    """Result of applying quality validation and imputation to a raw sample."""
    timestamp: datetime
    raw_value: Optional[float]
    effective_value: Optional[float]
    is_valid: bool
    source_substituted: bool  # original PI Substituted flag
    imputed: bool
    imputation_method: Optional[ImputationMethod] = None
    sem_dados_reason: Optional[str] = None


@dataclass(slots=True)
class CepCalculatedPoint:
    """A fully calculated compliance point."""
    timestamp: datetime
    status: CepStatus
    reading_effective: Optional[float]
    lower_effective: Optional[float]
    upper_effective: Optional[float]
    target_effective: Optional[float]
    reading_source_substituted: bool
    reading_imputed: bool
    lower_source_substituted: bool
    lower_imputed: bool
    upper_source_substituted: bool
    upper_imputed: bool
    target_source_substituted: bool
    target_imputed: bool
    sem_dados_reason: Optional[str] = None


@dataclass
class CepConformitySummary:
    """Aggregated conformity summary for a set of calculated points."""
    total_classifiable: int
    conformant: int
    non_conformant_below: int
    non_conformant_above: int
    no_data: int
    total_imputed: int
    conformity_pct: Optional[float]  # None if total_classifiable == 0


@dataclass
class OutOfLimitPeriod:
    """A contiguous period where the variable was outside limits."""
    start_time: datetime
    end_time: datetime
    status: CepStatus  # FORA_DO_LIMITE_INFERIOR or FORA_DO_LIMITE_SUPERIOR


# ---------------------------------------------------------------------------
# Input validation
# ---------------------------------------------------------------------------

class CepInputError(ValueError):
    """Raised when input data violates CEP calculator constraints."""


def _check_timestamp_consistency(samples: List[CepSample], label: str) -> None:
    """Validate timestamps in a series: no duplicates, no mixed tz awareness."""
    if not samples:
        return

    has_tz = samples[0].timestamp.tzinfo is not None
    for s in samples:
        s_has_tz = s.timestamp.tzinfo is not None
        if s_has_tz != has_tz:
            raise CepInputError(
                f"Serie '{label}' mistura timestamps naive e timezone-aware."
            )

    seen: Set[datetime] = set()
    for s in samples:
        if s.timestamp in seen:
            raise CepInputError(
                f"Timestamp duplicado na serie '{label}': {s.timestamp.isoformat()}"
            )
        seen.add(s.timestamp)


def _check_cross_series_tz(
    reading: List[CepSample],
    lower: List[CepSample],
    upper: List[CepSample],
    target: Optional[List[CepSample]],
) -> None:
    """Ensure all non-empty series share the same tz-awareness category.

    Raises CepInputError if some series are naive and others are aware.
    """
    series_map = {
        "leitura": reading,
        "limite_inferior": lower,
        "limite_superior": upper,
    }
    if target:
        series_map["alvo"] = target

    first_tz: Optional[bool] = None
    first_label: Optional[str] = None
    for label, series in series_map.items():
        if not series:
            continue
        has_tz = series[0].timestamp.tzinfo is not None
        if first_tz is None:
            first_tz = has_tz
            first_label = label
        elif has_tz != first_tz:
            expected = "timezone-aware" if first_tz else "naive"
            got = "timezone-aware" if has_tz else "naive"
            raise CepInputError(
                f"Mistura de timestamps entre series: '{first_label}' "
                f"usa timestamps {expected}, mas '{label}' usa {got}."
            )


def _sort_samples(samples: List[CepSample]) -> List[CepSample]:
    """Return a new list sorted by timestamp (stable sort)."""
    return sorted(samples, key=lambda s: s.timestamp)


def _validate_and_sort_samples(samples: List[CepSample], label: str) -> List[CepSample]:
    """Check tz consistency, uniqueness, and sort by timestamp in one fast pass when already ordered."""
    if not samples:
        return []
    first_ts = samples[0].timestamp
    has_tz = first_ts.tzinfo is not None
    prev_ts = first_ts
    strictly_increasing = True
    for s in samples[1:]:
        ts = s.timestamp
        if (ts.tzinfo is not None) != has_tz:
            raise CepInputError(
                f"Serie '{label}' mistura timestamps naive e timezone-aware."
            )
        if strictly_increasing and not (ts > prev_ts):
            strictly_increasing = False
        prev_ts = ts
    if strictly_increasing:
        return samples
    seen: Set[datetime] = set()
    for s in samples:
        ts = s.timestamp
        if ts in seen:
            raise CepInputError(
                f"Timestamp duplicado na serie '{label}': {ts.isoformat()}"
            )
        seen.add(ts)
    return sorted(samples, key=lambda s: s.timestamp)


# ---------------------------------------------------------------------------
# Core validation helpers
# ---------------------------------------------------------------------------

def _is_numeric_finite(value: object) -> bool:
    """Return True if value is a finite number (int or float), not NaN, not inf."""
    if isinstance(value, bool):
        return False  # booleans are not considered numeric for CEP
    if isinstance(value, (int, float)):
        return math.isfinite(value)
    return False


def _is_bad_value(value: Optional[float], quality: PointQuality) -> Tuple[bool, Optional[str]]:
    """Determine if a point is unusable. Returns (is_bad, reason)."""
    if quality.good is False:
        return True, "Good=False"
    if quality.questionable is True:
        return True, "Questionable=True"
    if value is None:
        return True, "value is None"
    if not _is_numeric_finite(value):
        return True, "value is not numeric finite"
    if value == -999.0:
        return True, "value is -999"
    return False, None


# ---------------------------------------------------------------------------
# RECORDED quality handling
# ---------------------------------------------------------------------------

def _validate_recorded_samples(
    samples: List[CepSample],
) -> List[RecoveredValue]:
    """Preserve valid archive values and leave bad RECORDED values unusable.

    No synthetic replacement is created for a bad value or a missing archive
    event. The historical field names remain for stored-result compatibility;
    ``imputed`` is always false.
    """
    results: List[RecoveredValue] = []
    append = results.append
    isfinite = math.isfinite
    for s in samples:
        q = s.quality
        val = s.value
        if q.good is False:
            is_bad, reason = True, "Good=False"
        elif q.questionable is True:
            is_bad, reason = True, "Questionable=True"
        elif val is None:
            is_bad, reason = True, "value is None"
        elif type(val) is float:
            if not isfinite(val):
                is_bad, reason = True, "value is not numeric finite"
            elif val == -999.0:
                is_bad, reason = True, "value is -999"
            else:
                is_bad, reason = False, None
        elif not _is_numeric_finite(val):
            is_bad, reason = True, "value is not numeric finite"
        elif val == -999.0:
            is_bad, reason = True, "value is -999"
        else:
            is_bad, reason = False, None
        append(RecoveredValue(
            timestamp=s.timestamp,
            raw_value=val,
            effective_value=None if is_bad else val,
            is_valid=not is_bad,
            source_substituted=q.substituted,
            imputed=False,
            sem_dados_reason=reason,
        ))
    return results


# ---------------------------------------------------------------------------
# Single-point classification
# ---------------------------------------------------------------------------

def classify_point(
    reading: Optional[float],
    lower: Optional[float],
    upper: Optional[float],
) -> CepStatus:
    """Classify a single point given effective values.

    Rules:
    - If lower > upper → SEM_DADOS
    - If lower <= reading <= upper → CONFORME
    - If reading < lower → FORA_DO_LIMITE_INFERIOR
    - If reading > upper → FORA_DO_LIMITE_SUPERIOR
    - If any value is None → SEM_DADOS
    """
    if reading is None or lower is None or upper is None:
        return CepStatus.SEM_DADOS
    if lower > upper:
        return CepStatus.SEM_DADOS
    if reading < lower:
        return CepStatus.FORA_DO_LIMITE_INFERIOR
    if reading > upper:
        return CepStatus.FORA_DO_LIMITE_SUPERIOR
    return CepStatus.CONFORME


# ---------------------------------------------------------------------------
# Main calculation entry point
# ---------------------------------------------------------------------------

def calculate_compliance(
    reading_samples: List[CepSample],
    lower_samples: List[CepSample],
    upper_samples: List[CepSample],
    target_samples: Optional[List[CepSample]] = None,
) -> Tuple[List[CepCalculatedPoint], CepConformitySummary]:
    """Calculate CEP compliance for aligned time series.

    Alignment strategy: the reading series is the main timeline.
    For each reading timestamp, associate the valid limit active at that
    instant (most recent event with timestamp <= reading_ts). Step/LOCF
    semantics are preserved for fixed and time-varying limits.

    Input rules:
    - All timestamps within a series must be unique.
    - All timestamps within a series must be consistently naive or aware.
    - Inputs are sorted internally before processing.
    """
    # --- Cross-series timezone consistency ---
    _check_cross_series_tz(reading_samples, lower_samples, upper_samples, target_samples)

    # --- Validate timestamps and sort inputs ---
    reading_sorted = _validate_and_sort_samples(reading_samples, "leitura")
    lower_sorted = _validate_and_sort_samples(lower_samples, "limite_inferior")
    upper_sorted = _validate_and_sort_samples(upper_samples, "limite_superior")
    target_sorted = _validate_and_sort_samples(target_samples, "alvo") if target_samples else []

    # --- Validate and recover each series independently ---
    reading_recovered = _validate_recorded_samples(reading_sorted)
    lower_recovered = _validate_recorded_samples(lower_sorted)
    upper_recovered = _validate_recorded_samples(upper_sorted)
    target_recovered = _validate_recorded_samples(target_sorted) if target_sorted else []

    # --- Calculate points using reading timestamps as reference (two-pointer as-of merge) ---
    points: List[CepCalculatedPoint] = []
    append_point = points.append
    n_lo = len(lower_recovered)
    n_up = len(upper_recovered)
    n_tgt = len(target_recovered)
    lo_next = 0
    up_next = 0
    tgt_next = 0
    lo_rec: Optional[RecoveredValue] = None
    hi_rec: Optional[RecoveredValue] = None
    tgt_rec: Optional[RecoveredValue] = None

    conforme_status = CepStatus.CONFORME
    below_status = CepStatus.FORA_DO_LIMITE_INFERIOR
    above_status = CepStatus.FORA_DO_LIMITE_SUPERIOR
    sem_dados_status = CepStatus.SEM_DADOS

    conformant = 0
    below = 0
    above = 0
    no_data = 0
    imputed_count = 0

    for r_rec in reading_recovered:
        ts = r_rec.timestamp

        # As-of match: most recent limit event with timestamp <= ts
        while lo_next < n_lo and lower_recovered[lo_next].timestamp <= ts:
            lo_rec = lower_recovered[lo_next]
            lo_next += 1
        while up_next < n_up and upper_recovered[up_next].timestamp <= ts:
            hi_rec = upper_recovered[up_next]
            up_next += 1
        while tgt_next < n_tgt and target_recovered[tgt_next].timestamp <= ts:
            tgt_rec = target_recovered[tgt_next]
            tgt_next += 1

        # Determine effective values
        r_eff = r_rec.effective_value if r_rec.is_valid else None
        lo_eff = lo_rec.effective_value if lo_rec is not None and lo_rec.is_valid else None
        hi_eff = hi_rec.effective_value if hi_rec is not None and hi_rec.is_valid else None
        tgt_eff = tgt_rec.effective_value if tgt_rec is not None and tgt_rec.is_valid else None

        # Classify and accumulate summary counters inline
        sem_reason: Optional[str] = None
        if r_eff is None or lo_eff is None or hi_eff is None or lo_eff > hi_eff:
            status = sem_dados_status
            no_data += 1
            if r_eff is None:
                sem_reason = (r_rec.sem_dados_reason if not r_rec.is_valid else None) or "reading unavailable"
            elif lo_eff is None:
                sem_reason = (lo_rec.sem_dados_reason if lo_rec is not None and not lo_rec.is_valid else None) or "lower limit unavailable"
            elif hi_eff is None:
                sem_reason = (hi_rec.sem_dados_reason if hi_rec is not None and not hi_rec.is_valid else None) or "upper limit unavailable"
            else:
                sem_reason = "lower limit > upper limit"
        elif r_eff < lo_eff:
            status = below_status
            below += 1
        elif r_eff > hi_eff:
            status = above_status
            above += 1
        else:
            status = conforme_status
            conformant += 1

        r_imp = r_rec.imputed
        lo_imp = lo_rec.imputed if lo_rec is not None else False
        up_imp = hi_rec.imputed if hi_rec is not None else False
        if r_imp or lo_imp or up_imp:
            imputed_count += 1

        append_point(CepCalculatedPoint(
            timestamp=ts,
            status=status,
            reading_effective=r_eff,
            lower_effective=lo_eff,
            upper_effective=hi_eff,
            target_effective=tgt_eff,
            reading_source_substituted=r_rec.source_substituted,
            reading_imputed=r_imp,
            lower_source_substituted=lo_rec.source_substituted if lo_rec is not None else False,
            lower_imputed=lo_imp,
            upper_source_substituted=hi_rec.source_substituted if hi_rec is not None else False,
            upper_imputed=up_imp,
            target_source_substituted=tgt_rec.source_substituted if tgt_rec is not None else False,
            target_imputed=tgt_rec.imputed if tgt_rec is not None else False,
            sem_dados_reason=sem_reason,
        ))

    # --- Summary ---
    total_classifiable = conformant + below + above
    pct = (conformant / total_classifiable * 100.0) if total_classifiable else None

    summary = CepConformitySummary(
        total_classifiable=total_classifiable,
        conformant=conformant,
        non_conformant_below=below,
        non_conformant_above=above,
        no_data=no_data,
        total_imputed=imputed_count,
        conformity_pct=pct,
    )

    return points, summary


# ---------------------------------------------------------------------------
# Out-of-limit period detection
# ---------------------------------------------------------------------------

def detect_out_of_limit_periods(
    points: List[CepCalculatedPoint],
) -> List[OutOfLimitPeriod]:
    """Group consecutive non-conforming points into periods.

    Rules:
    - A single out-of-limit sample forms a period.
    - SEM_DADOS breaks a period.
    - Change between BELOW and ABOVE starts a new period.
    - Compliant points close a period.
    - Periods are ordered chronologically.
    """
    if not points:
        return []

    periods: List[OutOfLimitPeriod] = []
    current_status: Optional[CepStatus] = None
    current_start: Optional[datetime] = None

    for i, p in enumerate(points):
        is_out = p.status in (CepStatus.FORA_DO_LIMITE_INFERIOR, CepStatus.FORA_DO_LIMITE_SUPERIOR)

        if is_out and p.status == current_status:
            # Continue current period
            continue

        if is_out and p.status != current_status:
            # Close previous period if any
            if current_status is not None and current_start is not None:
                end_ts = points[i - 1].timestamp
                periods.append(OutOfLimitPeriod(
                    start_time=current_start,
                    end_time=end_ts,
                    status=current_status,
                ))
            current_status = p.status
            current_start = p.timestamp

        if not is_out:
            # Close current period (conforme or sem_dados)
            if current_status is not None and current_start is not None:
                end_ts = points[i - 1].timestamp
                periods.append(OutOfLimitPeriod(
                    start_time=current_start,
                    end_time=end_ts,
                    status=current_status,
                ))
            current_status = None
            current_start = None

    # Close any open period at end
    if current_status is not None and current_start is not None and points:
        periods.append(OutOfLimitPeriod(
            start_time=current_start,
            end_time=points[-1].timestamp,
            status=current_status,
        ))

    return periods


def summarize_specification_metrics(points: List[CepCalculatedPoint]) -> dict:
    """Summarize evaluated readings against their effective PI limits."""
    import math

    evaluated = outside = 0
    error_sum = 0.0
    segments = []
    limits = None
    first = last = None
    count = 0
    mean = m2 = 0.0

    def finish_segment():
        if limits is None or count < 30 or m2 <= 0:
            return
        lower, upper = limits
        if lower >= upper:
            return
        sigma = math.sqrt(m2 / (count - 1))
        cp = (upper - lower) / (6 * sigma)
        cpk = min(upper - mean, mean - lower) / (3 * sigma)
        if math.isfinite(cp) and math.isfinite(cpk):
            segments.append({
                "start": first, "end": last, "lower": lower, "upper": upper,
                "samples": count, "cp": cp, "cpk": cpk,
            })

    sem_dados = CepStatus.SEM_DADOS
    conforme = CepStatus.CONFORME
    for point in points:
        value, lower, upper = point.reading_effective, point.lower_effective, point.upper_effective
        if point.status is sem_dados:
            if lower is None or upper is None or (lower, upper) != limits:
                finish_segment()
                limits = None
            continue
        if value is None or lower is None or upper is None:
            continue
        evaluated += 1
        outside += point.status is not conforme
        error_sum += value - (lower / 2 + upper / 2)
        if (lower, upper) != limits:
            finish_segment()
            limits = (lower, upper)
            first = point.timestamp
            count = 0
            mean = m2 = 0.0
        last = point.timestamp
        count += 1
        delta = value - mean
        mean += delta / count
        m2 += delta * (value - mean)
    finish_segment()
    return {
        "ooc_pct": 100 * outside / evaluated if evaluated else None,
        "mean_error": error_sum / evaluated if evaluated and math.isfinite(error_sum) else None,
        "capability_segments": segments,
    }
