"""End-to-end consistency tests for unified filter rules across BoxPlot, TimeSeries, and CSV export."""
from __future__ import annotations

import io
import json
import zipfile
import xml.etree.ElementTree as ET
from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models.equipment import Equipment
from app.models.pi_tag import PiTag, PiTagDataType
from app.models.postgres import PiSample
from app.models.section import Section
from app.models.variable_type import VariableType
from app.services.coverage_service import CoverageService


def _setup_tags(db_session: Session):
    s = get_settings()
    s.pi_query_max_tags = 20

    eq = Equipment(code="EQ-UNI", name="Unified Eq")
    db_session.add(eq)
    db_session.flush()
    sec1 = Section(equipment_id=eq.id, code="SEC-1", name="Section 1")
    sec2 = Section(equipment_id=eq.id, code="SEC-2", name="Section 2")
    db_session.add_all([sec1, sec2])
    vt_num = VariableType(code="VT-NUM", name="Numeric", default_unit="N")
    vt_str = VariableType(code="VT-STR", name="String")
    db_session.add_all([vt_num, vt_str])
    db_session.flush()

    target = PiTag(
        equipment_id=eq.id,
        section_id=sec1.id,
        variable_type_id=vt_num.id,
        pi_server="PI_DATA",
        pi_tag_name="UNI.TRAC",
        display_name="Tracao",
        engineering_unit="N",
        data_type=PiTagDataType.NUMERIC,
        active=True,
        pi_web_id="W-UNI-1",
    )
    speed_sec1 = PiTag(
        equipment_id=eq.id,
        section_id=sec1.id,
        variable_type_id=vt_num.id,
        pi_server="PI_DATA",
        pi_tag_name="UNI.VEL.S1",
        display_name="Vel S1",
        engineering_unit="m/min",
        data_type=PiTagDataType.NUMERIC,
        active=True,
        pi_web_id="W-UNI-2",
    )
    speed_sec2 = PiTag(
        equipment_id=eq.id,
        section_id=sec2.id,
        variable_type_id=vt_num.id,
        pi_server="PI_DATA",
        pi_tag_name="UNI.VEL.S2",
        display_name="Vel S2",
        engineering_unit="m/min",
        data_type=PiTagDataType.NUMERIC,
        active=True,
        pi_web_id="W-UNI-3",
    )
    steel = PiTag(
        equipment_id=eq.id,
        section_id=sec1.id,
        variable_type_id=vt_str.id,
        pi_server="PI_DATA",
        pi_tag_name="UNI.ACO",
        display_name="Aco",
        data_type=PiTagDataType.NON_NUMERIC,
        active=True,
        pi_web_id="W-UNI-4",
    )
    db_session.add_all([target, speed_sec1, speed_sec2, steel])
    db_session.commit()
    for t in (target, speed_sec1, speed_sec2, steel):
        db_session.refresh(t)
    return eq, sec1, sec2, target, speed_sec1, speed_sec2, steel


def test_unified_filters_consistent_across_boxplot_timeseries_and_csv(
    client: TestClient, db_session: Session
) -> None:
    _, sec1, sec2, target, speed_sec1, speed_sec2, steel = _setup_tags(db_session)

    start = datetime(2026, 6, 1, 10, 0, tzinfo=UTC)
    end = datetime(2026, 6, 1, 18, 0, tzinfo=UTC)

    # Seed coverage for target and helper tags
    for tag in (target, speed_sec1, speed_sec2, steel):
        CoverageService.record_coverage(db_session, tag.id, start, end, "RECORDED")

    # Speed in sec1: 12.0 at 10:00 -> 0.0 at 11:00 -> 15.0 at 12:00
    # Speed in sec2: always 0.0 (should NOT be picked when target is in sec1 via section_tag_map)
    db_session.add_all([
        PiSample(tag_id=speed_sec1.id, ts=datetime(2026, 6, 1, 10, 0, tzinfo=UTC), value_type="double", value_double=12.0, source_mode="RECORDED", good=True),
        PiSample(tag_id=speed_sec1.id, ts=datetime(2026, 6, 1, 11, 0, tzinfo=UTC), value_type="double", value_double=0.0, source_mode="RECORDED", good=True),
        PiSample(tag_id=speed_sec1.id, ts=datetime(2026, 6, 1, 12, 0, tzinfo=UTC), value_type="double", value_double=15.0, source_mode="RECORDED", good=True),
        PiSample(tag_id=speed_sec2.id, ts=datetime(2026, 6, 1, 10, 0, tzinfo=UTC), value_type="double", value_double=0.0, source_mode="RECORDED", good=True),
        # Steel: A36-1 at 10:00 -> SAE-1020 at 11:30 -> INOX-304 at 12:30
        PiSample(tag_id=steel.id, ts=datetime(2026, 6, 1, 10, 0, tzinfo=UTC), value_type="string", value_text="A36-1", source_mode="RECORDED", good=True),
        PiSample(tag_id=steel.id, ts=datetime(2026, 6, 1, 11, 30, tzinfo=UTC), value_type="string", value_text="SAE-1020", source_mode="RECORDED", good=True),
        PiSample(tag_id=steel.id, ts=datetime(2026, 6, 1, 12, 30, tzinfo=UTC), value_type="string", value_text="INOX-304", source_mode="RECORDED", good=True),
        # Target samples (Monday 2026-06-01, UTC-3 -> 07:30, 08:30, 09:15, 10:00, 11:00)
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 10, 30, tzinfo=UTC), value_type="double", value_double=50.0, source_mode="RECORDED", good=True),   # 07:30 local -> DROP (timeRange 08:00-12:00)
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 11, 30, tzinfo=UTC), value_type="double", value_double=100.0, source_mode="RECORDED", good=True),  # 08:30 local, speed=0 -> DROP (speed)
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 12, 15, tzinfo=UTC), value_type="double", value_double=120.0, source_mode="RECORDED", good=True),  # 09:15 local, speed=15, steel=SAE-1020 -> DROP (wildcard)
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 13, 0, tzinfo=UTC), value_type="double", value_double=200.0, source_mode="RECORDED", good=True),   # 10:00 local, speed=15, steel=INOX-304 -> KEEP
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 14, 0, tzinfo=UTC), value_type="double", value_double=300.0, source_mode="RECORDED", good=True),   # 11:00 local, speed=15, steel=INOX-304 -> KEEP
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 14, 30, tzinfo=UTC), value_type="double", value_double=999.0, source_mode="RECORDED", good=True),   # excluded by excludeValue
        PiSample(tag_id=target.id, ts=datetime(2026, 6, 1, 14, 45, tzinfo=UTC), value_type="double", value_double=400.0, source_mode="RECORDED", good=False),  # excluded by quality
    ])
    db_session.commit()

    rules = [
        {
            "kind": "numeric",
            "tag_id": speed_sec2.id,
            "section_tag_map": {str(sec1.id): speed_sec1.id, str(sec2.id): speed_sec2.id},
            "operator": "greaterThan",
            "value": 5.0,
        },
        {
            "kind": "text",
            "tag_id": steel.id,
            "operator": "wildcard",
            "value": "A36*;INOX*",
            "case_sensitive": False,
        },
        {
            "kind": "excludeValue",
            "tag_id": target.id,
            "value_type": "number",
            "value": 999.0,
        },
        {
            "kind": "weekday",
            "days": ["monday"],
            "timezone": "America/Sao_Paulo",
        },
        {
            "kind": "timeRange",
            "start_time": "08:00",
            "end_time": "12:00",
            "timezone": "America/Sao_Paulo",
        },
    ]

    # 1. BoxPlot
    bp_resp = client.post(
        "/api/time-series/boxplot",
        json={
            "tag_ids": [target.id],
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
            "group_by": "none",
            "ignore_bad_quality": True,
            "timezone": "America/Sao_Paulo",
            "filter_rules": rules,
        },
    )
    assert bp_resp.status_code == 200, bp_resp.text
    bp_bucket = bp_resp.json()["series"][0]["buckets"][0]
    assert bp_bucket["count"] == 2
    assert bp_bucket["min"] == 200.0
    assert bp_bucket["max"] == 300.0

    # 2. TimeSeries GET
    ts_resp = client.get(
        "/api/time-series",
        params={
            "tag_ids": str(target.id),
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
            "mode": "recorded",
            "timezone": "America/Sao_Paulo",
            "ignore_bad_quality": "true",
            "filter_rules": json.dumps(rules),
            "quality_filter": json.dumps({"exclude_bad": True, "exclude_questionable": True, "exclude_substituted": True}),
        },
    )
    assert ts_resp.status_code == 200, ts_resp.text
    ts_payload = ts_resp.json()
    assert ts_payload["query_execution"]["server_filters_applied"] is True
    assert [p["value"] for p in ts_payload["series"][0]["points"]] == [200.0, 300.0]

    visual_resp = client.get(
        "/api/time-series",
        params={
            **dict(ts_resp.request.url.params),
            "target_points_per_tag": 100,
        },
    )
    assert visual_resp.status_code == 200, visual_resp.text
    visual_points = visual_resp.json()["series"][0]["points"]
    assert [p["value"] for p in visual_points] == [200.0, 300.0, None]
    assert visual_points[-1]["is_render_sentinel"] is True
    assert datetime.fromisoformat(visual_points[-1]["timestamp"]) == datetime(2026, 6, 1, 14, 30, tzinfo=UTC)

    no_match_resp = client.get(
        "/api/time-series",
        params={
            **dict(visual_resp.request.url.params),
            "filter_rules": json.dumps([
                *rules,
                {"kind": "numeric", "tag_id": target.id, "operator": "lessThan", "value": 0},
            ]),
        },
    )
    assert no_match_resp.status_code == 200, no_match_resp.text
    assert no_match_resp.json()["series"][0]["points"] == []

    # 3. Export CSV POST (wide PT-BR format)
    csv_resp = client.post(
        "/api/time-series/export",
        params={
            "tag_ids": str(target.id),
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
            "mode": "recorded",
            "timezone": "America/Sao_Paulo",
            "ignore_bad_quality": "true",
            "filter_rules": json.dumps(rules),
            "quality_filter": json.dumps({"exclude_bad": True, "exclude_questionable": True, "exclude_substituted": True}),
        },
    )
    assert csv_resp.status_code == 200, csv_resp.text
    csv_text = csv_resp.content.decode("utf-8-sig")
    lines = [line for line in csv_text.strip().splitlines() if line]
    assert len(lines) == 3  # header + 2 filtered rows
    assert lines[0].startswith("timestamp_utc;timestamp_local;")
    assert "200,0" in lines[1]
    assert "300,0" in lines[2]

    # 4. Export XLSX POST (Consolidado + per-variable sheet)
    xlsx_resp = client.post(
        "/api/time-series/export-xlsx",
        params={
            "tag_ids": f"{target.id},{speed_sec1.id}",
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
            "mode": "recorded",
            "timezone": "America/Sao_Paulo",
            "ignore_bad_quality": "true",
            "filter_rules": json.dumps(rules),
            "quality_filter": json.dumps({"exclude_bad": True, "exclude_questionable": True, "exclude_substituted": True}),
        },
    )
    assert xlsx_resp.status_code == 200, xlsx_resp.text
    assert xlsx_resp.content[:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(xlsx_resp.content)) as zf:
        wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
        ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        sheet_names = [el.attrib["name"] for el in wb_xml.findall(".//s:sheet", ns)]
        assert sheet_names[0] == "Consolidado"
        assert len(sheet_names) == 3  # Consolidado + target + speed
        target_sheet = next(
            idx + 1 for idx, name in enumerate(sheet_names) if "Tracao" in name
        )
        sheet_xml = zf.read(f"xl/worksheets/sheet{target_sheet}.xml").decode("utf-8")
        assert ">200.0<" in sheet_xml or ">200<" in sheet_xml
        assert ">300.0<" in sheet_xml or ">300<" in sheet_xml
        assert "999.0" not in sheet_xml


def test_thickness_query_and_csv_preserve_reconciled_recorded_events(client, db_session):
    import csv

    from app.services.recorded_sample_reconciliation import delete_missing_recorded_samples

    _, section, _, tag, speed, _, _ = _setup_tags(db_session)
    section.thickness_tag_id = tag.id
    timestamp = datetime(2026, 12, 1, 10, 0, 0, 123456, tzinfo=UTC)
    other_timestamp = timestamp + timedelta(microseconds=1)
    start = timestamp - timedelta(hours=1)
    end = timestamp + timedelta(hours=1)
    events = {
        tag.id: [(timestamp, 3.9), (other_timestamp, 4.1)],
        speed.id: [(timestamp + timedelta(minutes=1), 20.0)],
    }
    for tag_id, event_list in events.items():
        CoverageService.record_coverage(db_session, tag_id, start, end, "RECORDED")
        db_session.add_all([
            PiSample(tag_id=tag_id, ts=ts, value_type="double", value_double=value,
                     source_mode="RECORDED", good=True)
            for ts, value in event_list
        ])
    stale = timestamp + timedelta(minutes=2)
    db_session.add(PiSample(tag_id=tag.id, ts=stale, value_type="double", value_double=4.0,
                            source_mode="RECORDED", good=True))
    db_session.flush()
    delete_missing_recorded_samples(
        db_session, tag.id, start, end, [event[0] for event in events[tag.id]]
    )
    db_session.commit()

    params = {
        "tag_ids": f"{tag.id},{speed.id}",
        "section_id": section.id,
        "start_time": (timestamp - timedelta(hours=1)).isoformat(),
        "end_time": (timestamp + timedelta(hours=1)).isoformat(),
        "filter_rules": json.dumps([
            {"kind": "numeric", "tag_id": tag.id, "operator": "between", "value": 3.9, "second_value": 4.1}
        ]),
    }
    response = client.get("/api/time-series", params={**params, "target_points_per_tag": 100})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["query_execution"]["source"] == "timescaledb"
    assert result["query_execution"]["strategy"] == "timescaledb_recorded"
    assert result["query_execution"]["sampled"] is False
    assert [
        [(datetime.fromisoformat(point["timestamp"]), point["value"]) for point in series["points"]]
        for series in result["series"]
    ] == list(events.values())

    response = client.post("/api/time-series/export", params=params)
    assert response.status_code == 200, response.text
    rows = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig")), delimiter=";"))
    assert [(int(row["tag_id"]), datetime.fromisoformat(row["timestamp_utc"]), row["value"]) for row in rows] == [
        (tag.id, timestamp, "3,9"),
        (tag.id, other_timestamp, "4,1"),
        (speed.id, timestamp + timedelta(minutes=1), "20,0"),
    ]
