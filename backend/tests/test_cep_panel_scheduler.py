from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api.cep import enable_panel_schedule, get_panel_snapshot
from app.models.cep_panel_snapshot import CepPanelSnapshot
from app.models.equipment import Equipment
from app.services import cep_panel_scheduler as scheduler


@pytest.mark.asyncio
async def test_latest_snapshot_replaces_previous_and_survives_failure(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'panel.db'}")
    Equipment.__table__.create(engine)
    CepPanelSnapshot.__table__.create(engine)
    session = sessionmaker(engine)
    monkeypatch.setattr(scheduler, "SessionLocal", session)
    slot = datetime(2026, 11, 26, 15, tzinfo=UTC)
    calls = []

    async def calculate(equipment_id, hours, end):
        calls.append((equipment_id, hours, end))
        if end > slot and hours == 720:
            return None
        return {"result": {"slot": end.isoformat()}, "speed": None}

    monkeypatch.setattr(scheduler, "calculate_snapshot", calculate)
    with session() as db:
        db.add(Equipment(id=3, name="RB3", code="RB3"))
        db.commit()
        enable_panel_schedule(3, db)
        enable_panel_schedule(3, db)
        assert get_panel_snapshot(3, 24, db=db) is None

    await scheduler._refresh_due(slot)
    assert {hours for _, hours, _ in calls} == set(scheduler.PRESETS)
    await scheduler._refresh_due(slot)
    assert len(calls) == 5
    next_slot = slot + timedelta(minutes=15)
    await scheduler._refresh_due(next_slot)

    with session() as db:
        assert len(db.scalars(select(CepPanelSnapshot)).all()) == 5
        assert get_panel_snapshot(3, 24, db=db)["calculated_at"] == next_slot.isoformat()
        assert get_panel_snapshot(3, 24, after=next_slot, db=db) is None
        assert get_panel_snapshot(3, 720, db=db)["calculated_at"] == slot.isoformat()
