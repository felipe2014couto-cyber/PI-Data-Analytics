"""Pure CEP calculator — no database, no PI Web API, no state.

Input types mirror the PiValue dataclass from the PI integration layer
but are defined here as plain dataclasses to keep the calculator independent.
"""
from __future__ import annotations

import bisect
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Dict, List, Optional, Set, Tuple

import numpy as np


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


@dataclass(slots=True)
class CepTimeSpan:
    """Contiguous evaluated interval with its compliance classification."""
    start_time: datetime
    end_time: datetime
    is_conformant: bool


@dataclass
class CepTimeWeightedSummary:
    """Time-weighted conformity summary measured in elapsed seconds."""
    conformant_seconds: float
    non_conformant_below_seconds: float
    non_conformant_above_seconds: float
    no_data_seconds: float
    evaluated_seconds: float
    unevaluated_seconds: float
    conformity_pct: Optional[float]
    ooc_pct: Optional[float]
    mean_error: Optional[float]
    no_data_reasons_seconds: Dict[str, float]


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


# ---------------------------------------------------------------------------
# NumPy vectorized helpers
# ---------------------------------------------------------------------------

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)
_EPOCH_NAIVE = datetime(1970, 1, 1)
_ONE_US = timedelta(microseconds=1)
_REASON_LABELS: Tuple[str, ...] = (
    "",
    "Good=False",
    "Questionable=True",
    "value is None",
    "value is not numeric finite",
    "value is -999",
)


def _ts_to_us(ts: datetime, epoch: datetime) -> int:
    return (ts - epoch) // _ONE_US


def _us_to_dt(us: int, epoch: datetime, out_tz) -> datetime:
    dt = epoch + timedelta(microseconds=int(us))
    if out_tz is not None and out_tz is not timezone.utc:
        return dt.astimezone(out_tz)
    return dt


def _samples_to_arrays(
    samples: List[CepSample],
    epoch: datetime,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Convert sorted, validated CepSamples into contiguous NumPy arrays.

    Returns (ts_us, eff_val, is_valid, machine_stopped, reason_code).
    """
    n = len(samples)
    if n == 0:
        empty_i64 = np.empty(0, dtype=np.int64)
        empty_f64 = np.empty(0, dtype=np.float64)
        empty_b = np.empty(0, dtype=np.bool_)
        empty_i8 = np.empty(0, dtype=np.int8)
        return empty_i64, empty_f64, empty_b, empty_b, empty_i8

    ts_list: List[int] = [0] * n
    eff_list: List[float] = [math.nan] * n
    valid_list: List[bool] = [False] * n
    stopped_list: List[bool] = [False] * n
    reason_list: List[int] = [0] * n

    isfinite = math.isfinite
    one_us = _ONE_US
    for idx, s in enumerate(samples):
        ts_list[idx] = (s.timestamp - epoch) // one_us
        q = s.quality
        val = s.value
        val_type = type(val)
        is_num = (val_type is float or val_type is int)
        if is_num and val == -999.0:
            stopped_list[idx] = True

        if q.good is False:
            reason_list[idx] = 1
        elif q.questionable is True:
            reason_list[idx] = 2
        elif val is None:
            reason_list[idx] = 3
        elif val_type is float:
            if not isfinite(val):
                reason_list[idx] = 4
            elif val == -999.0:
                reason_list[idx] = 5
            else:
                eff_list[idx] = val
                valid_list[idx] = True
        elif val_type is int:
            fval = float(val)
            if fval == -999.0:
                reason_list[idx] = 5
            else:
                eff_list[idx] = fval
                valid_list[idx] = True
        else:
            reason_list[idx] = 4

    return (
        np.array(ts_list, dtype=np.int64),
        np.array(eff_list, dtype=np.float64),
        np.array(valid_list, dtype=np.bool_),
        np.array(stopped_list, dtype=np.bool_),
        np.array(reason_list, dtype=np.int8),
    )


def _transitions_to_arrays(
    transitions: Optional[List[Tuple[datetime, bool]]],
    epoch: datetime,
) -> Tuple[np.ndarray, np.ndarray]:
    if not transitions:
        return np.empty(0, dtype=np.int64), np.empty(0, dtype=np.bool_)
    one_us = _ONE_US
    ts_arr = np.array([(ts - epoch) // one_us for ts, _ in transitions], dtype=np.int64)
    val_arr = np.array([bool(state) for _, state in transitions], dtype=np.bool_)
    return ts_arr, val_arr


def calculate_compliance_fast_summary(
    reading_samples: List[CepSample],
    lower_samples: List[CepSample],
    upper_samples: List[CepSample],
) -> Tuple[CepConformitySummary, dict, Dict[str, int]]:
    """Vectorized NumPy compliance + specification metrics without per-point objects."""
    _check_cross_series_tz(reading_samples, lower_samples, upper_samples, None)

    reading_sorted = _validate_and_sort_samples(reading_samples, "leitura")
    lower_sorted = _validate_and_sort_samples(lower_samples, "limite_inferior")
    upper_sorted = _validate_and_sort_samples(upper_samples, "limite_superior")

    n_r = len(reading_sorted)
    if n_r == 0:
        return (
            CepConformitySummary(
                total_classifiable=0,
                conformant=0,
                non_conformant_below=0,
                non_conformant_above=0,
                no_data=0,
                total_imputed=0,
                conformity_pct=None,
            ),
            {"ooc_pct": None, "mean_error": None, "capability_segments": []},
            {},
        )

    epoch = _EPOCH_UTC if reading_sorted[0].timestamp.tzinfo is not None else _EPOCH_NAIVE
    r_ts, r_eff, r_valid, _, r_reason = _samples_to_arrays(reading_sorted, epoch)
    lo_ts, lo_eff, lo_valid_src, _, lo_reason_src = _samples_to_arrays(lower_sorted, epoch)
    up_ts, up_eff, up_valid_src, _, up_reason_src = _samples_to_arrays(upper_sorted, epoch)

    if lo_ts.size > 0:
        lo_idx = np.searchsorted(lo_ts, r_ts, side="right") - 1
        lo_present = lo_idx >= 0
        lo_safe = np.maximum(lo_idx, 0)
        lo_val = np.where(lo_present, lo_eff[lo_safe], math.nan)
        lo_valid = lo_present & lo_valid_src[lo_safe]
        lo_reason = np.where(lo_present, lo_reason_src[lo_safe], 0)
    else:
        lo_val = np.full(n_r, math.nan, dtype=np.float64)
        lo_valid = np.zeros(n_r, dtype=np.bool_)
        lo_reason = np.zeros(n_r, dtype=np.int8)

    if up_ts.size > 0:
        up_idx = np.searchsorted(up_ts, r_ts, side="right") - 1
        up_present = up_idx >= 0
        up_safe = np.maximum(up_idx, 0)
        up_val = np.where(up_present, up_eff[up_safe], math.nan)
        up_valid = up_present & up_valid_src[up_safe]
        up_reason = np.where(up_present, up_reason_src[up_safe], 0)
    else:
        up_val = np.full(n_r, math.nan, dtype=np.float64)
        up_valid = np.zeros(n_r, dtype=np.bool_)
        up_reason = np.zeros(n_r, dtype=np.int8)

    inverted = lo_valid & up_valid & (lo_val > up_val)
    valid_all = r_valid & lo_valid & up_valid & (~inverted)
    below_mask = valid_all & (r_eff < lo_val)
    above_mask = valid_all & (r_eff > up_val)
    conf_mask = valid_all & (~below_mask) & (~above_mask)
    no_data_mask = ~valid_all

    conformant = int(np.count_nonzero(conf_mask))
    below = int(np.count_nonzero(below_mask))
    above = int(np.count_nonzero(above_mask))
    no_data = int(np.count_nonzero(no_data_mask))
    total_classifiable = conformant + below + above
    pct = (conformant / total_classifiable * 100.0) if total_classifiable else None

    no_data_reason_counts: Dict[str, int] = {}
    if no_data > 0:
        nd_idx = np.flatnonzero(no_data_mask)
        nd_r_valid = r_valid[nd_idx]
        nd_r_reason = r_reason[nd_idx]
        nd_lo_valid = lo_valid[nd_idx]
        nd_lo_reason = lo_reason[nd_idx]
        nd_up_valid = up_valid[nd_idx]
        nd_up_reason = up_reason[nd_idx]
        reasons_labels = _REASON_LABELS
        for k in range(nd_idx.size):
            if not nd_r_valid[k]:
                rc = int(nd_r_reason[k])
                reason = reasons_labels[rc] if rc else "reading unavailable"
            elif not nd_lo_valid[k]:
                lc = int(nd_lo_reason[k])
                reason = reasons_labels[lc] if lc else "lower limit unavailable"
            elif not nd_up_valid[k]:
                uc = int(nd_up_reason[k])
                reason = reasons_labels[uc] if uc else "upper limit unavailable"
            else:
                reason = "lower limit > upper limit"
            no_data_reason_counts[reason] = no_data_reason_counts.get(reason, 0) + 1

    # Specification metrics (exact match with summarize_specification_metrics)
    if total_classifiable == 0:
        spec_metrics = {"ooc_pct": None, "mean_error": None, "capability_segments": []}
    else:
        eval_idx = np.flatnonzero(valid_all)
        ev_r = r_eff[eval_idx]
        ev_lo = lo_val[eval_idx]
        ev_up = up_val[eval_idx]
        outside = below + above
        error_sum = float(np.sum(ev_r - (ev_lo * 0.5 + ev_up * 0.5)))

        # Track any point where limits are unavailable or changed across points
        lim_unavail = (~lo_valid) | (~up_valid)
        lim_change = np.zeros(n_r, dtype=np.bool_)
        if n_r > 1:
            lim_change[1:] = (
                lim_unavail[1:]
                | (lo_val[1:] != lo_val[:-1])
                | (up_val[1:] != up_val[:-1])
            )
        lim_change_cumsum = np.cumsum(lim_change, dtype=np.int64)

        segments = []
        if eval_idx.size >= 30:
            if eval_idx.size > 1:
                seg_break = (
                    (ev_lo[1:] != ev_lo[:-1])
                    | (ev_up[1:] != ev_up[:-1])
                    | (lim_change_cumsum[eval_idx[1:]] != lim_change_cumsum[eval_idx[:-1]])
                )
                break_pos = np.flatnonzero(seg_break) + 1
                starts = np.concatenate((np.array([0], dtype=np.int64), break_pos))
                ends = np.concatenate((break_pos, np.array([eval_idx.size], dtype=np.int64)))
            else:
                starts = np.array([0], dtype=np.int64)
                ends = np.array([1], dtype=np.int64)

            for s_pos, e_pos in zip(starts.tolist(), ends.tolist()):
                count = e_pos - s_pos
                if count < 30:
                    continue
                lower_seg = float(ev_lo[s_pos])
                upper_seg = float(ev_up[s_pos])
                if lower_seg >= upper_seg:
                    continue
                seg_vals = ev_r[s_pos:e_pos]
                if float(np.ptp(seg_vals)) == 0.0:
                    continue
                mean_seg = float(np.mean(seg_vals))
                diffs = seg_vals - mean_seg
                m2 = float(np.dot(diffs, diffs))
                if m2 <= 0.0:
                    continue
                sigma = math.sqrt(m2 / (count - 1))
                cp = (upper_seg - lower_seg) / (6.0 * sigma)
                cpk = min(upper_seg - mean_seg, mean_seg - lower_seg) / (3.0 * sigma)
                if math.isfinite(cp) and math.isfinite(cpk):
                    segments.append({
                        "start": reading_sorted[int(eval_idx[s_pos])].timestamp,
                        "end": reading_sorted[int(eval_idx[e_pos - 1])].timestamp,
                        "lower": lower_seg,
                        "upper": upper_seg,
                        "samples": count,
                        "cp": cp,
                        "cpk": cpk,
                    })

        spec_metrics = {
            "ooc_pct": 100 * outside / total_classifiable,
            "mean_error": error_sum / total_classifiable if math.isfinite(error_sum) else None,
            "capability_segments": segments,
        }

    return (
        CepConformitySummary(
            total_classifiable=total_classifiable,
            conformant=conformant,
            non_conformant_below=below,
            non_conformant_above=above,
            no_data=no_data,
            total_imputed=0,
            conformity_pct=pct,
        ),
        spec_metrics,
        no_data_reason_counts,
    )


def calculate_time_weighted_compliance(
    reading_samples: List[CepSample],
    lower_samples: List[CepSample],
    upper_samples: List[CepSample],
    start_time: datetime,
    end_time: datetime,
    operating_transitions: Optional[List[Tuple[datetime, bool]]] = None,
    um_transitions: Optional[List[Tuple[datetime, bool]]] = None,
) -> Tuple[List[CepTimeSpan], CepTimeWeightedSummary]:
    """Calculate time-weighted CEP compliance using step/LOCF holds over [start_time, end_time)."""
    if end_time <= start_time:
        return [], CepTimeWeightedSummary(
            conformant_seconds=0.0,
            non_conformant_below_seconds=0.0,
            non_conformant_above_seconds=0.0,
            no_data_seconds=0.0,
            evaluated_seconds=0.0,
            unevaluated_seconds=0.0,
            conformity_pct=None,
            ooc_pct=None,
            mean_error=None,
            no_data_reasons_seconds={},
        )

    _check_cross_series_tz(reading_samples, lower_samples, upper_samples, None)

    reading_sorted = _validate_and_sort_samples(reading_samples, "leitura")
    lower_sorted = _validate_and_sort_samples(lower_samples, "limite_inferior")
    upper_sorted = _validate_and_sort_samples(upper_samples, "limite_superior")

    out_tz = start_time.tzinfo
    epoch = _EPOCH_UTC if out_tz is not None else _EPOCH_NAIVE
    one_us = _ONE_US
    start_us = (start_time - epoch) // one_us
    end_us = (end_time - epoch) // one_us

    r_ts, r_eff, r_valid_src, r_stopped_src, r_reason_src = _samples_to_arrays(reading_sorted, epoch)
    lo_ts, lo_eff, lo_valid_src, _, lo_reason_src = _samples_to_arrays(lower_sorted, epoch)
    up_ts, up_eff, up_valid_src, _, up_reason_src = _samples_to_arrays(upper_sorted, epoch)
    op_ts, op_val_src = _transitions_to_arrays(operating_transitions, epoch)
    um_ts, um_val_src = _transitions_to_arrays(um_transitions, epoch)

    # Unified timeline over (start_us, end_us) plus boundary endpoints
    chunks = [np.array([start_us, end_us], dtype=np.int64)]
    for arr_ts in (r_ts, lo_ts, up_ts, op_ts, um_ts):
        if arr_ts.size > 0:
            left = int(np.searchsorted(arr_ts, start_us, side="right"))
            right = int(np.searchsorted(arr_ts, end_us, side="left"))
            if right > left:
                chunks.append(arr_ts[left:right])

    grid_ts = np.unique(np.concatenate(chunks))
    grid_starts = grid_ts[:-1]
    grid_ends = grid_ts[1:]
    n_iv = grid_starts.size
    dt = (grid_ends - grid_starts).astype(np.float64) * 1e-6

    # As-of join on grid_starts for each stream
    if op_ts.size > 0:
        op_idx = np.searchsorted(op_ts, grid_starts, side="right") - 1
        op_cur = np.where(op_idx >= 0, op_val_src[np.maximum(op_idx, 0)], False)
    else:
        op_default = operating_transitions is None
        op_cur = np.full(n_iv, op_default, dtype=np.bool_)

    if um_ts.size > 0:
        um_idx = np.searchsorted(um_ts, grid_starts, side="right") - 1
        um_cur = np.where(um_idx >= 0, um_val_src[np.maximum(um_idx, 0)], True)
    else:
        um_cur = np.ones(n_iv, dtype=np.bool_)

    if r_ts.size > 0:
        r_idx = np.searchsorted(r_ts, grid_starts, side="right") - 1
        has_r = r_idx >= 0
        r_safe = np.maximum(r_idx, 0)
        r_val = np.where(has_r, r_eff[r_safe], math.nan)
        r_valid = has_r & r_valid_src[r_safe]
        r_stopped = has_r & r_stopped_src[r_safe]
        r_reason = np.where(has_r, r_reason_src[r_safe], 0)
    else:
        has_r = np.zeros(n_iv, dtype=np.bool_)
        r_val = np.full(n_iv, math.nan, dtype=np.float64)
        r_valid = np.zeros(n_iv, dtype=np.bool_)
        r_stopped = np.zeros(n_iv, dtype=np.bool_)
        r_reason = np.zeros(n_iv, dtype=np.int8)

    if lo_ts.size > 0:
        lo_idx = np.searchsorted(lo_ts, grid_starts, side="right") - 1
        lo_has = lo_idx >= 0
        lo_safe = np.maximum(lo_idx, 0)
        lo_val = np.where(lo_has, lo_eff[lo_safe], math.nan)
        lo_valid = lo_has & lo_valid_src[lo_safe]
        lo_reason = np.where(lo_has, lo_reason_src[lo_safe], 0)
    else:
        lo_val = np.full(n_iv, math.nan, dtype=np.float64)
        lo_valid = np.zeros(n_iv, dtype=np.bool_)
        lo_reason = np.zeros(n_iv, dtype=np.int8)

    if up_ts.size > 0:
        up_idx = np.searchsorted(up_ts, grid_starts, side="right") - 1
        up_has = up_idx >= 0
        up_safe = np.maximum(up_idx, 0)
        up_val = np.where(up_has, up_eff[up_safe], math.nan)
        up_valid = up_has & up_valid_src[up_safe]
        up_reason = np.where(up_has, up_reason_src[up_safe], 0)
    else:
        up_val = np.full(n_iv, math.nan, dtype=np.float64)
        up_valid = np.zeros(n_iv, dtype=np.bool_)
        up_reason = np.zeros(n_iv, dtype=np.int8)

    active = (dt > 0.0) & op_cur & um_cur & has_r & (~r_stopped)
    inverted = lo_valid & up_valid & (lo_val > up_val)
    valid_all = active & r_valid & lo_valid & up_valid & (~inverted)
    below_mask = valid_all & (r_val < lo_val)
    above_mask = valid_all & (r_val > up_val)
    conf_mask = valid_all & (~below_mask) & (~above_mask)
    no_data_mask = active & (~valid_all)

    conformant_seconds = float(np.sum(dt[conf_mask])) if np.any(conf_mask) else 0.0
    below_seconds = float(np.sum(dt[below_mask])) if np.any(below_mask) else 0.0
    above_seconds = float(np.sum(dt[above_mask])) if np.any(above_mask) else 0.0
    no_data_seconds = float(np.sum(dt[no_data_mask])) if np.any(no_data_mask) else 0.0

    if np.any(valid_all):
        mid = lo_val[valid_all] * 0.5 + up_val[valid_all] * 0.5
        weighted_error_sum = float(np.sum(dt[valid_all] * (r_val[valid_all] - mid)))
    else:
        weighted_error_sum = 0.0

    no_data_reasons_seconds: Dict[str, float] = {}
    if np.any(no_data_mask):
        nd_idx = np.flatnonzero(no_data_mask)
        nd_dt = dt[nd_idx]
        nd_r_valid = r_valid[nd_idx]
        nd_r_reason = r_reason[nd_idx]
        nd_lo_valid = lo_valid[nd_idx]
        nd_lo_reason = lo_reason[nd_idx]
        nd_up_valid = up_valid[nd_idx]
        nd_up_reason = up_reason[nd_idx]
        reasons_labels = _REASON_LABELS
        for k in range(nd_idx.size):
            if not nd_r_valid[k]:
                rc = int(nd_r_reason[k])
                reason = reasons_labels[rc] if rc else "reading unavailable"
            elif not nd_lo_valid[k]:
                lc = int(nd_lo_reason[k])
                reason = reasons_labels[lc] if lc else "lower limit unavailable"
            elif not nd_up_valid[k]:
                uc = int(nd_up_reason[k])
                reason = reasons_labels[uc] if uc else "upper limit unavailable"
            else:
                reason = "lower limit > upper limit"
            no_data_reasons_seconds[reason] = no_data_reasons_seconds.get(reason, 0.0) + float(nd_dt[k])

    # Coalesce contiguous evaluated intervals into CepTimeSpan objects
    spans: List[CepTimeSpan] = []
    if n_iv > 0 and np.any(valid_all):
        # State: -1 = unevaluated/no_data, 0 = non-conformant, 1 = conformant
        state = np.full(n_iv, -1, dtype=np.int8)
        state[below_mask | above_mask] = 0
        state[conf_mask] = 1
        change_idx = np.flatnonzero(state[1:] != state[:-1]) + 1
        run_starts = np.concatenate((np.array([0], dtype=np.int64), change_idx))
        run_ends = np.concatenate((change_idx - 1, np.array([n_iv - 1], dtype=np.int64)))
        run_states = state[run_starts]
        keep = np.flatnonzero(run_states >= 0)
        spans_append = spans.append
        for k in keep.tolist():
            st_code = int(run_states[k])
            s_us = int(grid_starts[run_starts[k]])
            e_us = int(grid_ends[run_ends[k]])
            spans_append(CepTimeSpan(
                start_time=_us_to_dt(s_us, epoch, out_tz),
                end_time=_us_to_dt(e_us, epoch, out_tz),
                is_conformant=(st_code == 1),
            ))

    non_conformant_seconds = below_seconds + above_seconds
    evaluated_seconds = conformant_seconds + non_conformant_seconds
    conformity_pct = (conformant_seconds / evaluated_seconds * 100.0) if evaluated_seconds > 0.0 else None
    ooc_pct = (non_conformant_seconds / evaluated_seconds * 100.0) if evaluated_seconds > 0.0 else None
    mean_error = (
        weighted_error_sum / evaluated_seconds
        if evaluated_seconds > 0.0 and math.isfinite(weighted_error_sum)
        else None
    )
    return spans, CepTimeWeightedSummary(
        conformant_seconds=conformant_seconds,
        non_conformant_below_seconds=below_seconds,
        non_conformant_above_seconds=above_seconds,
        no_data_seconds=no_data_seconds,
        evaluated_seconds=evaluated_seconds,
        unevaluated_seconds=no_data_seconds,
        conformity_pct=conformity_pct,
        ooc_pct=ooc_pct,
        mean_error=mean_error,
        no_data_reasons_seconds=no_data_reasons_seconds,
    )
