from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api.cep import enable_panel_schedule, get_panel_snapshot, get_panel_snapshot_segments
from app.models.cep_panel_snapshot import CepPanelShiftSnapshot, CepPanelSnapshot
from app.models.equipment import Equipment
from app.services import cep_panel_scheduler as scheduler


@pytest.mark.asyncio
async def test_latest_snapshot_replaces_previous_and_survives_failure(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'panel.db'}")
    Equipment.__table__.create(engine)
    CepPanelSnapshot.__table__.create(engine)
    CepPanelShiftSnapshot.__table__.create(engine)
    session = sessionmaker(engine)
    monkeypatch.setattr(scheduler, "SessionLocal", session)
    long_slot = datetime(2026, 11, 27, 2, 15, tzinfo=UTC)  # 23:15 Sao Paulo (TN)
    hour_slot = long_slot + timedelta(minutes=45)  # 00:00 Sao Paulo (TN)
    next_long_slot = long_slot + timedelta(days=1)  # next 23:15 Sao Paulo (TN)
    day_shift_slot = datetime(2026, 11, 28, 15, 0, tzinfo=UTC)  # 12:00 Sao Paulo (TM)
    calls = []

    async def calculate(equipment_id, hours, end, start=None):
        calls.append((equipment_id, hours, end, start))
        if end > long_slot and hours == 720:
            return None
        return {"result": {"slot": end.isoformat()}, "speed": None}

    monkeypatch.setattr(scheduler, "calculate_snapshot", calculate)
    with session() as db:
        db.add(Equipment(id=3, name="RB3", code="RB3"))
        db.commit()
        enable_panel_schedule(3, db)
        enable_panel_schedule(3, db)
        assert get_panel_snapshot(3, 24, db=db) is None
        assert get_panel_snapshot(3, shift="TN", db=db) is None

    await scheduler._refresh_due(long_slot)
    assert {(hours, start is not None) for _, hours, _, start in calls} == {(24, False), (720, False), (0, True)}
    await scheduler._refresh_due(long_slot)
    assert len(calls) == 3

    await scheduler._refresh_due(hour_slot)
    await scheduler._refresh_due(next_long_slot)
    await scheduler._refresh_due(day_shift_slot)

    with session() as db:
        assert len(db.scalars(select(CepPanelSnapshot)).all()) == 3
        assert len(db.scalars(select(CepPanelShiftSnapshot)).all()) == 3
        assert get_panel_snapshot(3, 24, db=db)["calculated_at"] == day_shift_slot.isoformat()
        assert get_panel_snapshot(3, 24, after=day_shift_slot, db=db) is None
        assert get_panel_snapshot(3, 168, db=db)["calculated_at"] == day_shift_slot.isoformat()
        assert get_panel_snapshot(3, 720, db=db)["calculated_at"] == long_slot.isoformat()
        assert get_panel_snapshot(3, shift="TN", db=db)["calculated_at"] == next_long_slot.isoformat()
        assert get_panel_snapshot(3, shift="TM", db=db)["calculated_at"] == day_shift_slot.isoformat()
        assert get_panel_snapshot(3, shift="TM", after=day_shift_slot, db=db) is None
        assert get_panel_snapshot(3, shift="TT", db=db) is None


def test_snapshot_splits_multi_segment_capability_lists_and_serves_on_demand(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'panel_segments.db'}")
    Equipment.__table__.create(engine)
    CepPanelSnapshot.__table__.create(engine)
    CepPanelShiftSnapshot.__table__.create(engine)
    session = sessionmaker(engine)
    monkeypatch.setattr(scheduler, "SessionLocal", session)
    slot = datetime(2026, 11, 30, 13, 0, tzinfo=UTC)

    seg1 = {"start": "2026-11-30T10:00:00Z", "end": "2026-11-30T11:00:00Z", "lower": 10.0, "upper": 20.0, "samples": 10, "cp": 1.2, "cpk": 1.1}
    seg2 = {"start": "2026-11-30T11:00:00Z", "end": "2026-11-30T13:00:00Z", "lower": 10.0, "upper": 22.0, "samples": 20, "cp": 1.4, "cpk": 1.3}
    payload = {
        "result": {
            "variables": [
                {"variable_id": 101, "specification_metrics": {"ooc_pct": 1.0, "mean_error": 0.2, "capability_segments": [seg1]}},
                {"variable_id": 102, "specification_metrics": {"ooc_pct": 2.0, "mean_error": 0.5, "capability_segments": [seg1, seg2]}},
            ]
        },
        "speed": None,
    }

    with session() as db:
        db.add(Equipment(id=3, name="RB3", code="RB3"))
        db.commit()
        enable_panel_schedule(3, db)

    scheduler.replace_snapshot(3, 24, slot, payload)
    scheduler.replace_shift_snapshot(3, "TM", slot, payload)

    with session() as db:
        snap = get_panel_snapshot(3, hours=24, db=db)
        vars_by_id = {v["variable_id"]: v["specification_metrics"] for v in snap["result"]["variables"]}
        assert vars_by_id[101]["capability_segments_count"] == 1
        assert vars_by_id[101]["capability_segments"] == [seg1]
        assert vars_by_id[102]["capability_segments_count"] == 2
        assert vars_by_id[102]["capability_segments"] == []

        assert get_panel_snapshot_segments(3, hours=24, variable_id=102, db=db) == {"segments": [seg1, seg2]}
        assert get_panel_snapshot_segments(3, hours=24, variable_id=101, db=db) == {"segments": []}
        assert get_panel_snapshot_segments(3, hours=24, db=db) == {"segments_by_variable": {"102": [seg1, seg2]}}
        assert get_panel_snapshot_segments(3, shift="TM", variable_id=102, db=db) == {"segments": [seg1, seg2]}

        # Legacy unmigrated row fallback (segments_payload is None)
        row = db.get(CepPanelSnapshot, (3, 720))
        row.calculated_at = slot
        row.payload = payload
        row.segments_payload = None
        db.commit()
        legacy_snap = get_panel_snapshot(3, hours=720, db=db)
        assert legacy_snap["result"]["variables"][1]["specification_metrics"]["capability_segments"] == []
        assert legacy_snap["result"]["variables"][1]["specification_metrics"]["capability_segments_count"] == 2
        assert get_panel_snapshot_segments(3, hours=720, variable_id=102, db=db) == {"segments": [seg1, seg2]}
