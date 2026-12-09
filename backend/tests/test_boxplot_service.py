"""Tests for POST /api/time-series/boxplot and BoxPlotService."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.exceptions import QueryLimitExceededError
from app.models.equipment import Equipment
from app.models.pi_tag import PiTag, PiTagDataType
from app.models.postgres import PiSample
from app.models.section import Section
from app.models.variable_type import VariableType
from app.schemas.boxplot import BoxPlotRequest
from app.schemas.filters import FilterRuleRequest
from app.services.boxplot_service import BoxPlotService, _build_toolkit_buckets


def _make_numeric_tag(db_session: Session, *, code: str, unit: str = "°C") -> PiTag:
    s = get_settings()
    s.pi_query_max_tags = 20

    equipment = Equipment(code=f"EQ-{code}", name=f"Equipment {code}")
    db_session.add(equipment)
    db_session.flush()
    section = Section(equipment_id=equipment.id, code=f"S-{code}", name=f"Section {code}")
    db_session.add(section)
    variable_type = VariableType(code=f"VT-{code}", name="VT", default_unit=unit)
    db_session.add(variable_type)
    db_session.flush()
    tag = PiTag(
        equipment_id=equipment.id,
        section_id=section.id,
        variable_type_id=variable_type.id,
        pi_server="PI_DATA",
        pi_tag_name=code,
        display_name=f"Display {code}",
        engineering_unit=unit,
        data_type=PiTagDataType.NUMERIC,
        active=True,
        pi_web_id=f"WEB-{code}",
    )
    db_session.add(tag)
    db_session.commit()
    db_session.refresh(tag)
    return tag


def _seed_samples(
    db_session: Session,
    tag_id: int,
    rows: list[tuple[datetime, float, bool]],
) -> None:
    for ts, val, good in rows:
        db_session.add(
            PiSample(
                tag_id=tag_id,
                ts=ts,
                value_type="double",
                value_double=val,
                source_mode="RECORDED",
                good=good,
                questionable=False,
                substituted=False,
            )
        )
    db_session.commit()


def test_boxplot_exact_stats_and_quality_filter(client: TestClient, db_session: Session) -> None:
    tag = _make_numeric_tag(db_session, code="BP.TEMP.1", unit="°C")
    base = datetime(2026, 3, 1, 12, 0, tzinfo=UTC)
    _seed_samples(
        db_session,
        tag.id,
        [
            (base + timedelta(minutes=1), 1.0, True),
            (base + timedelta(minutes=2), 2.0, True),
            (base + timedelta(minutes=3), 3.0, True),
            (base + timedelta(minutes=4), 4.0, True),
            (base + timedelta(minutes=5), 100.0, True),
            (base + timedelta(minutes=6), 999.0, False),
        ],
    )

    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-03-01T00:00:00Z",
            "end_time": "2026-03-02T00:00:00Z",
            "group_by": "none",
            "ignore_bad_quality": True,
        },
    )
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["query_execution"]["source"] == "sqlite_fallback"
    assert payload["query_execution"]["total_samples"] == 5

    bucket = payload["series"][0]["buckets"][0]
    assert bucket["key"] == "all"
    assert bucket["count"] == 5
    assert bucket["min"] == 1.0
    assert bucket["lower_whisker"] == 1.0
    assert bucket["q1"] == 2.0
    assert bucket["median"] == 3.0
    assert bucket["q3"] == 4.0
    assert bucket["upper_whisker"] == 4.0
    assert bucket["max"] == 100.0
    assert bucket["iqr"] == 2.0
    assert round(bucket["mean"], 4) == 22.0
    assert bucket["stddev"] is not None
    assert bucket["outlier_count"] == 1
    assert bucket["outlier_percentage"] == 20.0
    assert bucket["outliers"] == [100.0]
    assert bucket["outliers_truncated"] is False

    # Including bad quality includes 999.0 as well
    resp_all = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-03-01T00:00:00Z",
            "end_time": "2026-03-02T00:00:00Z",
            "group_by": "none",
            "ignore_bad_quality": False,
        },
    )
    assert resp_all.status_code == 200, resp_all.text
    bucket_all = resp_all.json()["series"][0]["buckets"][0]
    assert bucket_all["count"] == 6
    assert bucket_all["max"] == 999.0
    assert bucket_all["outlier_count"] == 1
    assert bucket_all["outliers"] == [999.0]


def test_boxplot_temporal_groupings_day_week_month_quarter(
    client: TestClient, db_session: Session
) -> None:
    tag = _make_numeric_tag(db_session, code="BP.FLOW.2", unit="m3/h")
    # Three distinct months/quarters in America/Sao_Paulo (UTC-3)
    samples = [
        (datetime(2026, 1, 10, 15, 0, tzinfo=UTC), 10.0, True),
        (datetime(2026, 1, 10, 16, 0, tzinfo=UTC), 20.0, True),
        (datetime(2026, 1, 20, 15, 0, tzinfo=UTC), 30.0, True),
        (datetime(2026, 4, 5, 15, 0, tzinfo=UTC), 40.0, True),
        (datetime(2026, 4, 15, 15, 0, tzinfo=UTC), 50.0, True),
        (datetime(2026, 7, 1, 15, 0, tzinfo=UTC), 60.0, True),
    ]
    _seed_samples(db_session, tag.id, samples)

    common = {
        "tag_ids": [tag.id],
        "start_time": "2026-01-01T00:00:00Z",
        "end_time": "2026-08-01T00:00:00Z",
        "timezone": "America/Sao_Paulo",
    }

    r_day = client.post("/api/time-series/boxplot", json={**common, "group_by": "day"})
    assert r_day.status_code == 200
    assert [b["key"] for b in r_day.json()["series"][0]["buckets"]] == [
        "2026-01-10",
        "2026-01-20",
        "2026-04-05",
        "2026-04-15",
        "2026-07-01",
    ]

    r_week = client.post("/api/time-series/boxplot", json={**common, "group_by": "week"})
    assert r_week.status_code == 200
    assert len(r_week.json()["series"][0]["buckets"]) == 5

    r_month = client.post("/api/time-series/boxplot", json={**common, "group_by": "month"})
    assert r_month.status_code == 200
    month_buckets = r_month.json()["series"][0]["buckets"]
    assert [(b["key"], b["label"], b["count"]) for b in month_buckets] == [
        ("2026-01", "Jan/2026", 3),
        ("2026-04", "Abr/2026", 2),
        ("2026-07", "Jul/2026", 1),
    ]

    r_quarter = client.post("/api/time-series/boxplot", json={**common, "group_by": "quarter"})
    assert r_quarter.status_code == 200
    quarter_buckets = r_quarter.json()["series"][0]["buckets"]
    assert [(b["key"], b["label"], b["count"]) for b in quarter_buckets] == [
        ("2026-Q1", "T1/2026", 3),
        ("2026-Q2", "T2/2026", 2),
        ("2026-Q3", "T3/2026", 1),
    ]


def test_boxplot_outlier_truncation_preserves_extremes(
    client: TestClient, db_session: Session
) -> None:
    tag = _make_numeric_tag(db_session, code="BP.PRES.3", unit="bar")
    base = datetime(2026, 5, 1, 10, 0, tzinfo=UTC)
    # 20 tight inliers around 50, plus 10 extreme outliers (-50..-41 and 150..159)
    rows: list[tuple[datetime, float, bool]] = []
    for i in range(20):
        rows.append((base + timedelta(seconds=i), 50.0, True))
    for i in range(5):
        rows.append((base + timedelta(seconds=30 + i), -50.0 + i, True))
    for i in range(5):
        rows.append((base + timedelta(seconds=40 + i), 155.0 + i, True))
    _seed_samples(db_session, tag.id, rows)

    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-05-01T00:00:00Z",
            "end_time": "2026-05-02T00:00:00Z",
            "group_by": "none",
            "max_outliers_per_bucket": 4,
        },
    )
    assert resp.status_code == 200, resp.text
    bucket = resp.json()["series"][0]["buckets"][0]
    assert bucket["outlier_count"] == 10
    assert bucket["outliers_truncated"] is True
    assert len(bucket["outliers"]) == 4
    assert bucket["outliers"][0] == -50.0
    assert bucket["outliers"][-1] == 159.0


def test_boxplot_invalid_period_returns_error(client: TestClient, db_session: Session) -> None:
    tag = _make_numeric_tag(db_session, code="BP.ERR.4", unit="bar")
    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-05-02T00:00:00Z",
            "end_time": "2026-05-01T00:00:00Z",
            "group_by": "none",
        },
    )
    assert resp.status_code in (400, 422)


def _make_string_tag(db_session: Session, *, code: str) -> PiTag:
    equipment = Equipment(code=f"EQ-{code}", name=f"Equipment {code}")
    db_session.add(equipment)
    db_session.flush()
    section = Section(equipment_id=equipment.id, code=f"S-{code}", name=f"Section {code}")
    db_session.add(section)
    variable_type = VariableType(code=f"VT-{code}", name="VT")
    db_session.add(variable_type)
    db_session.flush()
    tag = PiTag(
        equipment_id=equipment.id,
        section_id=section.id,
        variable_type_id=variable_type.id,
        pi_server="PI_DATA",
        pi_tag_name=code,
        display_name=f"Display {code}",
        data_type=PiTagDataType.NON_NUMERIC,
        active=True,
        pi_web_id=f"WEB-{code}",
    )
    db_session.add(tag)
    db_session.commit()
    db_session.refresh(tag)
    return tag


def test_boxplot_same_tag_numeric_and_exclude_rules(
    client: TestClient, db_session: Session
) -> None:
    tag = _make_numeric_tag(db_session, code="BP.FILT.5", unit="m/min")
    base = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    _seed_samples(
        db_session,
        tag.id,
        [
            (base + timedelta(minutes=1), 0.0, True),
            (base + timedelta(minutes=2), 10.0, True),
            (base + timedelta(minutes=3), 20.0, True),
            (base + timedelta(minutes=4), 25.0, True),
            (base + timedelta(minutes=5), 30.0, True),
            (base + timedelta(minutes=6), 99.0, True),
        ],
    )

    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-06-01T00:00:00Z",
            "end_time": "2026-06-02T00:00:00Z",
            "group_by": "none",
            "filter_rules": [
                {"kind": "numeric", "tag_id": tag.id, "operator": "between", "value": 10.0, "second_value": 50.0},
                {"kind": "excludeValue", "tag_id": tag.id, "value_type": "number", "value": 25.0},
            ],
        },
    )
    assert resp.status_code == 200, resp.text
    bucket = resp.json()["series"][0]["buckets"][0]
    assert bucket["count"] == 3
    assert bucket["min"] == 10.0
    assert bucket["median"] == 20.0
    assert bucket["max"] == 30.0


def test_boxplot_cross_tag_numeric_and_text_locf_rules(
    client: TestClient, db_session: Session
) -> None:
    target = _make_numeric_tag(db_session, code="BP.TRAC.6", unit="N")
    speed = _make_numeric_tag(db_session, code="BP.VEL.6", unit="m/min")
    steel = _make_string_tag(db_session, code="BP.ACO.6")

    # Speed seed prior to window: 15.0 (running) -> drops to 0.0 at 10:15 -> returns to 20.0 at 10:35
    _seed_samples(
        db_session,
        speed.id,
        [
            (datetime(2026, 6, 2, 9, 0, tzinfo=UTC), 15.0, True),
            (datetime(2026, 6, 2, 10, 15, tzinfo=UTC), 0.0, True),
            (datetime(2026, 6, 2, 10, 35, tzinfo=UTC), 20.0, True),
        ],
    )

    # Steel type text tag: "A36" at 09:30, switches to "INOX" at 10:20
    db_session.add(
        PiSample(
            tag_id=steel.id,
            ts=datetime(2026, 6, 2, 9, 30, tzinfo=UTC),
            value_type="string",
            value_text="A36",
            source_mode="RECORDED",
            good=True,
            questionable=False,
            substituted=False,
        )
    )
    db_session.add(
        PiSample(
            tag_id=steel.id,
            ts=datetime(2026, 6, 2, 10, 20, tzinfo=UTC),
            value_type="string",
            value_text="INOX",
            source_mode="RECORDED",
            good=True,
            questionable=False,
            substituted=False,
        )
    )
    db_session.commit()

    # Target samples at unaligned timestamps
    _seed_samples(
        db_session,
        target.id,
        [
            (datetime(2026, 6, 2, 10, 5, tzinfo=UTC), 100.0, True),   # speed=15, steel=A36 -> KEEP
            (datetime(2026, 6, 2, 10, 18, tzinfo=UTC), 200.0, True),  # speed=0,  steel=A36 -> DROP
            (datetime(2026, 6, 2, 10, 25, tzinfo=UTC), 300.0, True),  # speed=0,  steel=INOX -> DROP
            (datetime(2026, 6, 2, 10, 40, tzinfo=UTC), 400.0, True),  # speed=20, steel=INOX -> DROP (text)
        ],
    )

    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [target.id],
            "start_time": "2026-06-02T10:00:00Z",
            "end_time": "2026-06-02T11:00:00Z",
            "group_by": "none",
            "filter_rules": [
                {"kind": "numeric", "tag_id": speed.id, "operator": "greaterThan", "value": 5.0},
                {"kind": "text", "tag_id": steel.id, "operator": "equal", "value": "a36", "case_sensitive": False},
            ],
        },
    )
    assert resp.status_code == 200, resp.text
    bucket = resp.json()["series"][0]["buckets"][0]
    assert bucket["count"] == 1
    assert bucket["median"] == 100.0


def test_boxplot_weekday_and_timerange_rules(
    client: TestClient, db_session: Session
) -> None:
    tag = _make_numeric_tag(db_session, code="BP.DT.7", unit="bar")
    # 2026-06-01 is Monday; 2026-06-02 is Tuesday (in America/Sao_Paulo UTC-3)
    _seed_samples(
        db_session,
        tag.id,
        [
            (datetime(2026, 6, 1, 13, 0, tzinfo=UTC), 10.0, True),  # Mon 10:00 local -> KEEP
            (datetime(2026, 6, 1, 20, 0, tzinfo=UTC), 20.0, True),  # Mon 17:00 local -> DROP (timeRange)
            (datetime(2026, 6, 2, 13, 0, tzinfo=UTC), 30.0, True),  # Tue 10:00 local -> DROP (weekday)
        ],
    )

    resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [tag.id],
            "start_time": "2026-06-01T00:00:00Z",
            "end_time": "2026-06-03T00:00:00Z",
            "group_by": "none",
            "timezone": "America/Sao_Paulo",
            "filter_rules": [
                {"kind": "weekday", "days": ["monday"], "timezone": "America/Sao_Paulo"},
                {"kind": "timeRange", "start_time": "08:00", "end_time": "12:00", "timezone": "America/Sao_Paulo"},
            ],
        },
    )
    assert resp.status_code == 200, resp.text
    bucket = resp.json()["series"][0]["buckets"][0]
    assert bucket["count"] == 1
    assert bucket["median"] == 10.0


def test_build_toolkit_buckets_sanitizes_nan_and_skips_non_finite_core() -> None:
    req = BoxPlotRequest(
        tag_ids=[1],
        start_time=datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
        end_time=datetime(2026, 6, 1, 1, 0, tzinfo=UTC),
        group_by="none",
    )
    tz = ZoneInfo("UTC")
    valid_with_nan_extras = (
        None,
        5,
        1.0,
        10.0,
        3.0,
        5.0,
        7.0,
        float("nan"),
        float("inf"),
        float("nan"),
        2.0,
        9.0,
        float("-inf"),
        4.0,
        1.0,
        9.0,
        float("nan"),
        float("inf"),
    )
    corrupt_core_row = (
        None,
        5,
        float("nan"),
        10.0,
        3.0,
        5.0,
        7.0,
        5.0,
        1.0,
        1.0,
        2.0,
        8.0,
        9.0,
        4.0,
        1.0,
        9.0,
        0.0,
        1.0,
    )

    buckets = _build_toolkit_buckets([valid_with_nan_extras, corrupt_core_row], req, tz)
    assert len(buckets) == 1
    bucket = buckets[0]
    assert bucket.mean is None
    assert bucket.stddev is None
    assert bucket.outliers == [10.0]
    json_payload = bucket.model_dump_json()
    assert "nan" not in json_payload.lower()
    assert "inf" not in json_payload.lower()


def test_boxplot_execute_sql_maps_query_canceled_to_query_limit_exceeded() -> None:
    db = MagicMock()
    orig = SimpleNamespace(sqlstate="57014")
    exc = DBAPIError("SELECT 1", {}, orig)

    def execute_side_effect(sql, params=None):
        if "SET LOCAL statement_timeout" in str(sql):
            return MagicMock()
        raise exc

    db.execute.side_effect = execute_side_effect
    service = BoxPlotService(db)
    with pytest.raises(QueryLimitExceededError):
        service._execute_sql("SELECT 1", {})


def test_boxplot_raw_sql_uses_lateral_when_few_ranges_and_falls_back_when_many() -> None:
    req = BoxPlotRequest(
        tag_ids=[1],
        start_time=datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
        end_time=datetime(2026, 6, 2, 0, 0, tzinfo=UTC),
        group_by="none",
        filter_rules=[FilterRuleRequest(kind="numeric", tag_id=99, operator="greaterThan", value=10.0)],
    )
    tz = ZoneInfo("UTC")

    def run_with_range_count(mr_text: str, range_count: int) -> tuple[list[str], list]:
        executed_sqls: list[str] = []
        db = MagicMock()

        def execute_side_effect(sql, params=None):
            sql_text = str(sql)
            if "SET LOCAL statement_timeout" in sql_text:
                return MagicMock()
            executed_sqls.append(sql_text)
            res = MagicMock()
            if "AS mr_text" in sql_text:
                res.first.return_value = (mr_text, range_count)
            else:
                res.fetchall.return_value = []
            return res

        db.execute.side_effect = execute_side_effect
        service = BoxPlotService(db)
        buckets = service._compute_from_raw_sql(1, 1, req, tz, "UTC", "", {})
        return executed_sqls, buckets

    # Empty multirange short-circuits before scanning pi_samples_timescale
    sqls_empty, buckets_empty = run_with_range_count("{}", 0)
    assert buckets_empty == []
    assert len(sqls_empty) == 1

    # Few intervals (<= 256) uses unnest + JOIN LATERAL
    sqls_few, _ = run_with_range_count("{[2026-06-01 00:00:00+00,2026-06-01 01:00:00+00)}", 2)
    assert len(sqls_few) == 2
    assert "JOIN LATERAL" in sqls_few[1]
    assert "unnest(CAST(:cf_combined_mr AS tstzmultirange))" in sqls_few[1]

    # Many intervals (> 256) falls back to single-pass <@
    sqls_many, _ = run_with_range_count("{[2026-06-01 00:00:00+00,2026-06-01 01:00:00+00)}", 300)
    assert len(sqls_many) == 2
    assert "JOIN LATERAL" not in sqls_many[1]
    assert "s.ts <@ CAST(:cf_combined_mr AS tstzmultirange)" in sqls_many[1]


def test_boxplot_compute_reuses_shared_reference_intervals_across_tags() -> None:
    tag1 = PiTag(id=1, section_id=10, pi_tag_name="T1", display_name="T1", active=True)
    tag2 = PiTag(id=2, section_id=10, pi_tag_name="T2", display_name="T2", active=True)
    tags_by_id = {1: tag1, 2: tag2}

    db = MagicMock()
    db.bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    reference_resolve_calls = 0

    def execute_side_effect(sql, params=None):
        nonlocal reference_resolve_calls
        sql_text = str(sql)
        res = MagicMock()
        if "to_regclass" in sql_text:
            res.scalar_one.return_value = False
            return res
        if "SET LOCAL statement_timeout" in sql_text:
            return res
        if "SELECT CAST(mr AS text) FROM cf_0_mr" in sql_text:
            reference_resolve_calls += 1
            res.scalar_one.return_value = "{[2026-06-01 00:00:00+00,2026-06-01 01:00:00+00)}"
            return res
        if "AS mr_text" in sql_text:
            res.first.return_value = ("{[2026-06-01 00:00:00+00,2026-06-01 01:00:00+00)}", 1)
            return res
        res.fetchall.return_value = []
        return res

    db.execute.side_effect = execute_side_effect

    service = BoxPlotService(db)
    with patch.object(service.repo, "get", side_effect=lambda tid: tags_by_id.get(tid)):
        req = BoxPlotRequest(
            tag_ids=[1, 2],
            start_time=datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
            end_time=datetime(2026, 6, 2, 0, 0, tzinfo=UTC),
            group_by="none",
            filter_rules=[FilterRuleRequest(kind="numeric", tag_id=99, operator="greaterThan", value=10.0)],
        )
        resp = service.compute(req)

    assert len(resp.series) == 2
    assert reference_resolve_calls == 1
