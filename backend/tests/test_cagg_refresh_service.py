from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

from app.models.equipment import Equipment
from app.models.pi_tag import PiTag, PiTagDataType
from app.models.postgres import PiBackfillJob, PiCaggRefreshJob
from app.models.section import Section
from app.models.variable_type import VariableType
from app.services import cagg_refresh_service


def _create_tags(db_session, count: int) -> list[PiTag]:
    equipment = Equipment(code="CAGG-EQ", name="CAGG Eq")
    variable_type = VariableType(code="CAGG-VT", name="Numeric")
    db_session.add_all([equipment, variable_type])
    db_session.flush()
    section = Section(equipment_id=equipment.id, code="CAGG-SEC", name="CAGG Sec")
    db_session.add(section)
    db_session.flush()
    tags = [
        PiTag(
            equipment_id=equipment.id,
            section_id=section.id,
            variable_type_id=variable_type.id,
            pi_server="PI",
            pi_tag_name=f"CAGG.TAG.{idx}",
            display_name=f"Cagg {idx}",
            data_type=PiTagDataType.NUMERIC,
            active=True,
        )
        for idx in range(count)
    ]
    db_session.add_all(tags)
    db_session.commit()
    for tag in tags:
        db_session.refresh(tag)
    return tags


def test_merge_intervals_combines_overlapping_and_contiguous():
    base = datetime(2026, 12, 1, 0, 0, tzinfo=UTC)
    merged = cagg_refresh_service._merge_intervals([
        (base + timedelta(hours=3), base + timedelta(hours=5)),
        (base, base + timedelta(hours=2)),
        (base + timedelta(hours=1), base + timedelta(hours=3)),  # overlaps & bridges 0..3 and 3..5
        (base + timedelta(hours=7), base + timedelta(hours=8)),
    ])
    assert merged == [
        (base, base + timedelta(hours=5)),
        (base + timedelta(hours=7), base + timedelta(hours=8)),
    ]


def test_process_one_cagg_refresh_coalesces_overlapping_batch(db_session, monkeypatch):
    from tests.conftest import TestingSessionLocal

    tags = _create_tags(db_session, 5)
    now = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
    backfill_jobs: list[PiBackfillJob] = []
    for idx, tag in enumerate(tags):
        start = now - timedelta(hours=6 - idx)
        end = start + timedelta(hours=2)
        bf = PiBackfillJob(
            tag_id=tag.id,
            mode="RECORDED",
            target_start=start,
            target_end=end,
            status="COMPLETED",
            materialization_status="PENDING",
        )
        db_session.add(bf)
        backfill_jobs.append(bf)
    db_session.flush()

    for bf in backfill_jobs:
        db_session.add(
            PiCaggRefreshJob(
                backfill_job_id=bf.id,
                tag_id=bf.tag_id,
                range_start=bf.target_start,
                range_end=bf.target_end,
                status="PENDING",
            )
        )
    db_session.commit()

    mock_conn = MagicMock()
    mock_conn.execute.return_value.scalar_one.return_value = True
    mock_engine = MagicMock()
    mock_engine.connect.return_value.execution_options.return_value.__enter__.return_value = mock_conn

    monkeypatch.setattr(cagg_refresh_service, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(cagg_refresh_service, "engine", mock_engine)
    invalidated: list[tuple[list[int], datetime, datetime]] = []
    monkeypatch.setattr(
        cagg_refresh_service,
        "invalidate_time_series_cache",
        lambda tag_ids, s, e: invalidated.append((tag_ids, s, e)) or 0,
    )

    assert cagg_refresh_service.process_one_cagg_refresh() is True

    calls = [
        call.args[1]
        for call in mock_conn.execute.call_args_list
        if len(call.args) >= 2 and isinstance(call.args[1], dict) and "name" in call.args[1]
    ]
    assert [c["name"] for c in calls] == [
        "pi_recorded_plot_10s",
        "pi_recorded_plot_1m",
        "pi_recorded_plot_5m",
        "pi_recorded_plot_hourly",
        "pi_recorded_plot_daily",
    ]
    assert len(invalidated) == 1
    assert set(invalidated[0][0]) == {t.id for t in tags}

    db_session.expire_all()
    assert all(row.status == "COMPLETED" for row in db_session.query(PiCaggRefreshJob).all())
    assert all(row.materialization_status == "COMPLETED" for row in db_session.query(PiBackfillJob).all())


def test_recover_stale_cagg_refreshes_requeues_only_old_running(db_session, monkeypatch):
    from tests.conftest import TestingSessionLocal

    tags = _create_tags(db_session, 2)
    now = datetime.now(UTC)
    bf_stale = PiBackfillJob(
        tag_id=tags[0].id,
        mode="RECORDED",
        target_start=now - timedelta(hours=4),
        target_end=now - timedelta(hours=3),
        status="COMPLETED",
        materialization_status="RUNNING",
    )
    bf_fresh = PiBackfillJob(
        tag_id=tags[1].id,
        mode="RECORDED",
        target_start=now - timedelta(hours=2),
        target_end=now - timedelta(hours=1),
        status="COMPLETED",
        materialization_status="RUNNING",
    )
    db_session.add_all([bf_stale, bf_fresh])
    db_session.flush()

    job_stale = PiCaggRefreshJob(
        backfill_job_id=bf_stale.id,
        tag_id=tags[0].id,
        range_start=bf_stale.target_start,
        range_end=bf_stale.target_end,
        status="RUNNING",
        attempts=1,
        updated_at=now - timedelta(minutes=45),
    )
    job_fresh = PiCaggRefreshJob(
        backfill_job_id=bf_fresh.id,
        tag_id=tags[1].id,
        range_start=bf_fresh.target_start,
        range_end=bf_fresh.target_end,
        status="RUNNING",
        attempts=1,
        updated_at=now - timedelta(minutes=2),
    )
    db_session.add_all([job_stale, job_fresh])
    db_session.commit()

    monkeypatch.setattr(cagg_refresh_service, "SessionLocal", TestingSessionLocal)
    recovered = cagg_refresh_service.recover_stale_cagg_refreshes(stale_minutes=30)
    assert recovered == 1

    db_session.expire_all()
    refreshed_stale = db_session.get(PiCaggRefreshJob, job_stale.id)
    refreshed_fresh = db_session.get(PiCaggRefreshJob, job_fresh.id)
    assert refreshed_stale.status == "PENDING"
    assert db_session.get(PiBackfillJob, bf_stale.id).materialization_status == "PENDING"
    assert refreshed_fresh.status == "RUNNING"
    assert db_session.get(PiBackfillJob, bf_fresh.id).materialization_status == "RUNNING"
