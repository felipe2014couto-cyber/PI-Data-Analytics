from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.models.cep_panel_snapshot import CepDailyRollup
from app.models.equipment import Equipment
from app.schemas.cep_analysis import CepAnalysisRequest, MaterializedAnalysisData, MaterializedVariable
from app.services import cep_daily_rollup_service as rollup_svc

BRT = ZoneInfo("America/Sao_Paulo")


def _sample_materialized(um_exclusions=("bob", "tira")) -> MaterializedAnalysisData:
    req = CepAnalysisRequest(
        equipment_id=1,
        start_time=datetime(2026, 12, 1, 3, 0, tzinfo=UTC),
        end_time=datetime(2026, 12, 3, 3, 0, tzinfo=UTC),
        use_registered_tag_limits=True,
    )
    var = MaterializedVariable(
        id=10,
        code="VEL",
        name="Velocidade Forno",
        equipment_id=1,
        section_id=2,
        variable_type_id=3,
        reading_tag_id=100,
        lower_limit_tag_id=101,
        upper_limit_tag_id=102,
        um_tag_id=103,
        um_exclusions=um_exclusions,
        production_reference=True,
    )
    return MaterializedAnalysisData(
        request=req,
        variables=[var],
        tag_variable_map={100: [10], 101: [10], 102: [10], 103: [10]},
        unique_tags=[],
    )


def test_config_hash_invalidates_when_um_exclusions_change():
    m1 = _sample_materialized(("bob", "tira"))
    m2 = _sample_materialized(("bob", "tira", "sucata"))
    m3 = _sample_materialized(("bob", "tira"))
    assert rollup_svc.compute_equipment_config_hash(m1) == rollup_svc.compute_equipment_config_hash(m3)
    assert rollup_svc.compute_equipment_config_hash(m1) != rollup_svc.compute_equipment_config_hash(m2)


def test_split_period_into_blocks_respects_local_midnights_and_grace():
    # Start 2026-12-01 12:00 BRT, End 2026-12-04 12:00 BRT, now == End + 10min
    start = datetime(2026, 12, 1, 12, 0, tzinfo=BRT).astimezone(UTC)
    end = datetime(2026, 12, 4, 12, 0, tzinfo=BRT).astimezone(UTC)
    now_utc = end + timedelta(minutes=10)

    closed, partial = rollup_svc.split_period_into_blocks(start, end, now_utc, BRT)
    assert [d for d, _, _ in closed] == [date(2026, 12, 2), date(2026, 12, 3)]
    assert closed[0][1] == datetime(2026, 12, 2, 0, 0, tzinfo=BRT).astimezone(UTC)
    assert closed[0][2] == datetime(2026, 12, 3, 0, 0, tzinfo=BRT).astimezone(UTC)
    assert partial == [
        (start, datetime(2026, 12, 2, 0, 0, tzinfo=BRT).astimezone(UTC)),
        (datetime(2026, 12, 4, 0, 0, tzinfo=BRT).astimezone(UTC), end),
    ]


def test_extract_and_merge_block_payloads_preserves_totals_and_metrics():
    p1_start = datetime(2026, 12, 1, 3, 0, tzinfo=UTC)
    p1_mid = datetime(2026, 12, 2, 3, 0, tzinfo=UTC)
    p1_end = datetime(2026, 12, 3, 3, 0, tzinfo=UTC)

    res1 = {
        "analysis_base": "cyclic",
        "variables": [{
            "variable_id": 10,
            "code": "VEL",
            "name": "Velocidade",
            "equipment_id": 1,
            "section_id": 2,
            "variable_type_id": 3,
            "reading_tag_id": 100,
            "reading_tag_name": "TAG_VEL",
            "lower_limit_tag_id": 101,
            "lower_limit_tag_name": "TAG_LI",
            "upper_limit_tag_id": 102,
            "upper_limit_tag_name": "TAG_LS",
            "reading_samples_count": 100,
            "lower_limit_samples_count": 2,
            "upper_limit_samples_count": 2,
            "lower_seed_found": True,
            "upper_seed_found": True,
            "has_configured_limits": True,
            "specification_metrics": {
                "ooc_pct": 25.0,
                "mean_error": 1.0,
                "capability_segments": [{"start": p1_start.isoformat(), "end": p1_mid.isoformat(), "lower": 10.0, "upper": 20.0, "samples": 100, "cp": 1.5, "cpk": 1.4}],
            },
            "total_points": 100,
            "conformant": 75,
            "non_conformant": 25,
            "no_data": 0,
            "evaluated_points": 100,
            "unevaluated_points": 0,
            "conformant_seconds": 300.0,
            "non_conformant_seconds": 100.0,
            "evaluated_seconds": 400.0,
            "unevaluated_seconds": 50.0,
            "no_data_reasons": {"Good=False": 2},
            "status": "processed",
        }],
        "diagnostics": [],
        "dashboard_metrics": {
            "by_shift": [
                {"label": "TM", "conformant": 200.0, "evaluated": 200.0},
                {"label": "TT", "conformant": 100.0, "evaluated": 200.0},
                {"label": "TN", "conformant": 0.0, "evaluated": 0.0},
            ],
            "by_unit": [{"label": "L1", "conformant": 300.0, "evaluated": 400.0}],
            "production_by_shift": {"TM": 3, "TT": 2, "TN": 0},
            "base_unit_by_variable": {"10": {"conformity_sum": 0.75, "evaluated": 1}},
        },
        "metadata": {"pi_request_count": 4, "pi_points_received": 104, "tags_processed": 4, "tags_failed": 0, "webid_resolved": 4},
    }
    res2 = {
        "analysis_base": "cyclic",
        "variables": [{
            **res1["variables"][0],
            "specification_metrics": {
                "ooc_pct": 0.0,
                "mean_error": 3.0,
                "capability_segments": [{"start": p1_mid.isoformat(), "end": p1_end.isoformat(), "lower": 10.0, "upper": 20.0, "samples": 100, "cp": 2.0, "cpk": 1.8}],
            },
            "conformant_seconds": 400.0,
            "non_conformant_seconds": 0.0,
            "evaluated_seconds": 400.0,
            "unevaluated_seconds": 150.0,
            "no_data_reasons": {"Good=False": 3},
        }],
        "diagnostics": [],
        "dashboard_metrics": {
            "by_shift": [
                {"label": "TM", "conformant": 400.0, "evaluated": 400.0},
                {"label": "TT", "conformant": 0.0, "evaluated": 0.0},
                {"label": "TN", "conformant": 0.0, "evaluated": 0.0},
            ],
            "by_unit": [{"label": "L1", "conformant": 400.0, "evaluated": 400.0}],
            "production_by_shift": {"TM": 4, "TT": 0, "TN": 1},
            "base_unit_by_variable": {"10": {"conformity_sum": 1.0, "evaluated": 1}},
        },
        "metadata": {"pi_request_count": 4, "pi_points_received": 100, "tags_processed": 4, "tags_failed": 0, "webid_resolved": 4},
    }
    sp1 = {
        "variable_id": 10, "variable_name": "Velocidade", "analysis_tag": "TAG_VEL",
        "lower_limit": 10.0, "upper_limit": 20.0,
        "points": [{"timestamp": p1_start.isoformat(), "value": 15.0, "lower_limit": 10.0, "upper_limit": 20.0}],
        "source_point_count": 100, "source_evaluated_point_count": 100,
    }
    sp2 = {
        "variable_id": 10, "variable_name": "Velocidade", "analysis_tag": "TAG_VEL",
        "lower_limit": 10.0, "upper_limit": 20.0,
        "points": [{"timestamp": p1_mid.isoformat(), "value": 16.0, "lower_limit": 10.0, "upper_limit": 20.0}],
        "source_point_count": 100, "source_evaluated_point_count": 100,
    }

    b1 = rollup_svc.extract_block_payload(res1, sp1)
    b2 = rollup_svc.extract_block_payload(res2, sp2)
    merged = rollup_svc.merge_block_payloads([b1, b2], p1_start, p1_end, "q-1", elapsed_ms=12)

    v = merged["result"]["variables"][0]
    assert v["conformant_seconds"] == pytest.approx(700.0)
    assert v["non_conformant_seconds"] == pytest.approx(100.0)
    assert v["evaluated_seconds"] == pytest.approx(800.0)
    assert v["unevaluated_seconds"] == pytest.approx(200.0)
    assert v["conformity_pct"] == pytest.approx(87.5)
    assert v["specification_metrics"]["ooc_pct"] == pytest.approx(12.5)
    assert v["specification_metrics"]["mean_error"] == pytest.approx(2.0)
    assert len(v["specification_metrics"]["capability_segments"]) == 2
    assert v["no_data_reasons"] == {"Good=False": 5}
    assert merged["result"]["summary"]["overall_pct"] == pytest.approx(87.5)
    assert merged["result"]["dashboard_metrics"]["production_by_shift"] == {"TM": 7, "TT": 2, "TN": 1}
    assert len(merged["speed"]["points"]) == 2
    assert merged["speed"]["source_point_count"] == 200


@pytest.mark.asyncio
async def test_incremental_snapshot_reuses_persisted_closed_days(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'rollups.db'}")
    Equipment.__table__.create(engine)
    CepDailyRollup.__table__.create(engine)
    session = sessionmaker(engine)

    with session() as db:
        db.add(Equipment(id=1, name="RB3", code="RB3"))
        db.commit()

    mat = _sample_materialized()
    monkeypatch.setattr("app.api.cep.prepare_analysis", lambda db, req: (mat, object()))

    computed_windows = []

    async def fake_compute(base_mat, provider, b_start, b_end, *, speed_target_points=300):
        computed_windows.append((b_start, b_end))
        return rollup_svc.extract_block_payload({
            "analysis_base": "cyclic",
            "variables": [{
                "variable_id": 10, "code": "VEL", "name": "Velocidade",
                "equipment_id": 1, "section_id": 2, "variable_type_id": 3,
                "specification_metrics": {"ooc_pct": 0.0, "mean_error": 0.0, "capability_segments": []},
                "conformant_seconds": 100.0, "non_conformant_seconds": 0.0,
                "evaluated_seconds": 100.0, "unevaluated_seconds": 0.0,
                "status": "processed",
            }],
            "diagnostics": [],
            "dashboard_metrics": {"by_shift": [], "by_unit": [], "production_by_shift": None, "base_unit_by_variable": {}},
            "metadata": {},
        }, None)

    monkeypatch.setattr(rollup_svc, "_compute_block", fake_compute)

    end = datetime(2026, 12, 3, 15, 0, tzinfo=UTC)  # 12:00 BRT, past 2 closed days inside 72h?
    # Using hours=168 -> 7 days ending at 2026-12-03T15:00Z (12:00 BRT): 6 full closed local days + 2 partial edges = 8 blocks
    out1 = await rollup_svc.calculate_incremental_snapshot(1, 168, end, session_factory=session)
    assert out1 is not None
    assert len(computed_windows) == 8  # 6 closed days + 2 partial slices

    with session() as db:
        rows = db.scalars(select(CepDailyRollup)).all()
        assert len(rows) == 6

    computed_windows.clear()
    # Second call 15 minutes later: closed days already persisted -> only 2 partial slices computed!
    out2 = await rollup_svc.calculate_incremental_snapshot(
        1, 168, end + timedelta(minutes=15), session_factory=session,
    )
    assert out2 is not None
    assert len(computed_windows) == 2


def test_prune_expired_daily_rollups_removes_old_days(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'prune_rollups.db'}")
    Equipment.__table__.create(engine)
    CepDailyRollup.__table__.create(engine)
    session = sessionmaker(engine)

    now_utc = datetime(2026, 12, 3, 15, 0, tzinfo=UTC)  # 2026-12-03 12:00 BRT
    # Retention = 45 days -> cutoff_date = 2026-10-19 (day_date < 2026-10-19 deleted)
    old_day = date(2026, 10, 18)
    boundary_day = date(2026, 10, 19)
    recent_day = date(2026, 12, 2)

    with session() as db:
        db.add(Equipment(id=1, name="RB3", code="RB3"))
        for d in (old_day, boundary_day, recent_day):
            dt = datetime.combine(d, datetime.min.time(), tzinfo=BRT).astimezone(UTC)
            db.add(CepDailyRollup(
                equipment_id=1,
                day_date=d,
                config_hash="h1",
                period_start=dt,
                period_end=dt + timedelta(days=1),
                calculated_at=now_utc,
                payload={"variables": []},
            ))
        db.commit()

    deleted = rollup_svc.prune_expired_daily_rollups(
        retention_days=45, now_utc=now_utc, session_factory=session,
    )
    assert deleted == 1

    with session() as db:
        remaining = [r.day_date for r in db.scalars(select(CepDailyRollup).order_by(CepDailyRollup.day_date)).all()]
    assert remaining == [boundary_day, recent_day]
