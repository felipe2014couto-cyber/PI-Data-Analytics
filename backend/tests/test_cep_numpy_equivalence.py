from datetime import UTC, datetime, timedelta

import pytest

from app.services.cep_calculator import (
    CepSample,
    PointQuality,
    calculate_compliance,
    calculate_compliance_fast_summary,
    calculate_time_weighted_compliance,
    summarize_specification_metrics,
)


def _reference_time_weighted(
    reading_samples,
    lower_samples,
    upper_samples,
    start_time,
    end_time,
    operating_transitions=None,
    um_transitions=None,
):
    r_list = sorted(reading_samples, key=lambda s: s.timestamp)
    lo_list = sorted(lower_samples, key=lambda s: s.timestamp)
    up_list = sorted(upper_samples, key=lambda s: s.timestamp)
    op_list = operating_transitions or []
    um_list = um_transitions or []

    def classify_val(s):
        q = s.quality
        v = s.value
        if q.good is False:
            return False, None, "Good=False"
        if q.questionable is True:
            return False, None, "Questionable=True"
        if v is None:
            return False, None, "value is None"
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return False, None, "value is not numeric finite"
        import math
        if not math.isfinite(v):
            return False, None, "value is not numeric finite"
        if v == -999.0:
            return False, None, "value is -999"
        return True, float(v), None

    ri = li = ui = oi = mi = 0
    r_cur = lo_cur = up_cur = None
    op_cur = True if operating_transitions is None else False
    um_cur = True
    while ri < len(r_list) and r_list[ri].timestamp <= start_time:
        r_cur = r_list[ri]; ri += 1
    while li < len(lo_list) and lo_list[li].timestamp <= start_time:
        lo_cur = lo_list[li]; li += 1
    while ui < len(up_list) and up_list[ui].timestamp <= start_time:
        up_cur = up_list[ui]; ui += 1
    while oi < len(op_list) and op_list[oi][0] <= start_time:
        op_cur = op_list[oi][1]; oi += 1
    while mi < len(um_list) and um_list[mi][0] <= start_time:
        um_cur = um_list[mi][1]; mi += 1

    conf_s = below_s = above_s = no_data_s = w_err = 0.0
    reasons = {}
    spans = []
    cur = start_time
    while cur < end_time:
        nxt = end_time
        for arr, idx, get_ts in (
            (r_list, ri, lambda x: x.timestamp),
            (lo_list, li, lambda x: x.timestamp),
            (up_list, ui, lambda x: x.timestamp),
            (op_list, oi, lambda x: x[0]),
            (um_list, mi, lambda x: x[0]),
        ):
            if idx < len(arr) and get_ts(arr[idx]) < nxt:
                nxt = get_ts(arr[idx])
        dt = (nxt - cur).total_seconds()
        if dt > 0 and op_cur and um_cur and r_cur is not None:
            raw = r_cur.value
            if not (not isinstance(raw, bool) and isinstance(raw, (int, float)) and raw == -999.0):
                r_ok, r_v, r_rs = classify_val(r_cur)
                lo_ok, lo_v, lo_rs = classify_val(lo_cur) if lo_cur else (False, None, None)
                up_ok, up_v, up_rs = classify_val(up_cur) if up_cur else (False, None, None)
                if not r_ok or not lo_ok or not up_ok or lo_v > up_v:
                    no_data_s += dt
                    if not r_ok:
                        rs = r_rs or "reading unavailable"
                    elif not lo_ok:
                        rs = lo_rs or "lower limit unavailable"
                    elif not up_ok:
                        rs = up_rs or "upper limit unavailable"
                    else:
                        rs = "lower limit > upper limit"
                    reasons[rs] = reasons.get(rs, 0.0) + dt
                else:
                    if r_v < lo_v:
                        below_s += dt; is_c = False
                    elif r_v > up_v:
                        above_s += dt; is_c = False
                    else:
                        conf_s += dt; is_c = True
                    w_err += dt * (r_v - (lo_v * 0.5 + up_v * 0.5))
                    if spans and spans[-1][1] == cur and spans[-1][2] == is_c:
                        spans[-1] = (spans[-1][0], nxt, is_c)
                    else:
                        spans.append((cur, nxt, is_c))
        cur = nxt
        while ri < len(r_list) and r_list[ri].timestamp <= cur:
            r_cur = r_list[ri]; ri += 1
        while li < len(lo_list) and lo_list[li].timestamp <= cur:
            lo_cur = lo_list[li]; li += 1
        while ui < len(up_list) and up_list[ui].timestamp <= cur:
            up_cur = up_list[ui]; ui += 1
        while oi < len(op_list) and op_list[oi][0] <= cur:
            op_cur = op_list[oi][1]; oi += 1
        while mi < len(um_list) and um_list[mi][0] <= cur:
            um_cur = um_list[mi][1]; mi += 1
    return spans, conf_s, below_s, above_s, no_data_s, w_err, reasons


def test_numpy_fast_summary_matches_calculate_compliance_and_metrics():
    base = datetime(2026, 12, 1, 0, 0, tzinfo=UTC)
    reading = []
    for i in range(90):
        ts = base + timedelta(seconds=i * 10)
        if i in (5, 45):
            reading.append(CepSample(ts, 15.0, PointQuality(good=False)))
        elif i == 10:
            reading.append(CepSample(ts, None))
        elif i == 15:
            reading.append(CepSample(ts, -999.0))
        elif i < 40:
            reading.append(CepSample(ts, 50.0 + (i % 5) - 2.0))
        elif i < 80:
            reading.append(CepSample(ts, 60.0 + (i % 7) - 3.0))
        else:
            reading.append(CepSample(ts, 120.0))

    # Break limits once during segment, and also change limits during SEM_DADOS point 45
    lower = [
        CepSample(base - timedelta(minutes=5), 45.0),
        CepSample(base + timedelta(seconds=450), 50.0),
        CepSample(base + timedelta(seconds=800), 80.0),
    ]
    upper = [
        CepSample(base - timedelta(minutes=5), 55.0),
        CepSample(base + timedelta(seconds=450), 70.0),
        CepSample(base + timedelta(seconds=800), 70.0),  # inverted lower > upper -> SEM_DADOS
    ]

    points, expected_summary = calculate_compliance(reading, lower, upper)
    expected_metrics = summarize_specification_metrics(points)
    fast_summary, fast_metrics, fast_reasons = calculate_compliance_fast_summary(reading, lower, upper)

    assert fast_summary == expected_summary
    assert fast_metrics["ooc_pct"] == pytest.approx(expected_metrics["ooc_pct"])
    assert fast_metrics["mean_error"] == pytest.approx(expected_metrics["mean_error"])
    assert len(fast_metrics["capability_segments"]) == len(expected_metrics["capability_segments"])
    for got, exp in zip(fast_metrics["capability_segments"], expected_metrics["capability_segments"]):
        assert got["start"] == exp["start"]
        assert got["end"] == exp["end"]
        assert got["samples"] == exp["samples"]
        assert got["lower"] == exp["lower"]
        assert got["upper"] == exp["upper"]
        assert got["cp"] == pytest.approx(exp["cp"])
        assert got["cpk"] == pytest.approx(exp["cpk"])
    assert fast_reasons == {
        "Good=False": 2,
        "value is None": 1,
        "value is -999": 1,
        "lower limit > upper limit": 10,
    }


def test_numpy_time_weighted_matches_reference_across_edge_cases():
    start = datetime(2026, 12, 1, 7, 0, tzinfo=UTC)
    end = start + timedelta(minutes=10)

    reading = [
        CepSample(start - timedelta(seconds=30), 50.0),  # seed before start
        CepSample(start + timedelta(seconds=60), 40.0),  # below
        CepSample(start + timedelta(seconds=120), 65.0), # above
        CepSample(start + timedelta(seconds=180), -999.0), # machine stopped
        CepSample(start + timedelta(seconds=240), 52.0, PointQuality(questionable=True)),
        CepSample(start + timedelta(seconds=300), 51.0),
        CepSample(start + timedelta(seconds=420), -999.0, PointQuality(good=False)),
        CepSample(start + timedelta(seconds=480), 50.0),
    ]
    lower = [
        CepSample(start - timedelta(minutes=1), 45.0),
        CepSample(start + timedelta(seconds=360), 60.0),  # inverted
        CepSample(start + timedelta(seconds=480), 45.0),
    ]
    upper = [
        CepSample(start - timedelta(minutes=1), 55.0),
    ]
    op = [
        (start - timedelta(seconds=10), True),
        (start + timedelta(seconds=90), False),
        (start + timedelta(seconds=110), True),
    ]
    um = [
        (start + timedelta(seconds=200), False),
        (start + timedelta(seconds=260), True),
    ]

    spans, tw = calculate_time_weighted_compliance(
        reading, lower, upper, start, end,
        operating_transitions=op, um_transitions=um,
    )
    exp_spans, conf_s, below_s, above_s, nd_s, w_err, exp_reasons = _reference_time_weighted(
        reading, lower, upper, start, end,
        operating_transitions=op, um_transitions=um,
    )

    assert tw.conformant_seconds == pytest.approx(conf_s)
    assert tw.non_conformant_below_seconds == pytest.approx(below_s)
    assert tw.non_conformant_above_seconds == pytest.approx(above_s)
    assert tw.no_data_seconds == pytest.approx(nd_s)
    assert tw.no_data_reasons_seconds == pytest.approx(exp_reasons)
    assert [(s.start_time, s.end_time, s.is_conformant) for s in spans] == exp_spans
    if tw.evaluated_seconds > 0:
        assert tw.mean_error == pytest.approx(w_err / tw.evaluated_seconds)
