"""SIP reload persists complete periods and scalar tags require no timestamp."""
import asyncio
from datetime import datetime, timedelta, timezone

from app.models import Equipment, SipSource, VariableType
from app.schemas.pi import TimeSeriesRequest
from app.services.database_time_series_service import DatabaseTimeSeriesService
from app.services.sip_oracle_service import SipOracleService, period_sql
from app.services.sip_reload_service import enqueue, has_coverage, process_next, stored_rows


START = datetime(2026, 9, 20, 12, tzinfo=timezone.utc)
END = START + timedelta(hours=1)


def test_period_sql_replaces_fixed_sysdate_bound():
    sql = "SELECT DTH_FIM_PROCE AS TS, VALOR AS PV FROM T WHERE DTH_INIC_PROCE >= SYSDATE - 2"
    transformed = period_sql(sql)
    assert "DTH_INIC_PROCE >= :sip_start - NUMTODSINTERVAL(2, 'DAY')" in transformed
    assert "SYSDATE - 2" not in transformed


def test_sip_reload_persists_and_chart_reads_cache(db_session, monkeypatch):
    equipment = Equipment(code="SIP_CACHE", name="SIP Cache", active=True)
    variable = VariableType(code="SIP_CACHE_V", name="SIP Cache Value", active=True)
    db_session.add_all([equipment, variable]); db_session.commit()
    source = SipSource(equipment_id=equipment.id, variable_type_id=variable.id, section_id=None,
        name="SIP cache", sql_text="SELECT TS, PV FROM T", timestamp_column="TS",
        value_column="PV", active=True)
    db_session.add(source); db_session.commit()
    calls = []
    def fake_fetch(_service, sql, ts, value, start, end):
        calls.append((sql, start, end))
        return ([(START + timedelta(minutes=5), "Aço P49"), (START + timedelta(minutes=10), 12.5)], False)
    monkeypatch.setattr(SipOracleService, "fetch_rows", fake_fetch)
    job = enqueue(db_session, source.id, START, END)
    assert process_next(db_session)
    db_session.refresh(job)
    assert job.status == "COMPLETED" and job.rows_written == 2
    assert has_coverage(db_session, source, START, END)
    assert len(stored_rows(db_session, source.id, START, END)) == 2
    assert len(calls) == 1
    monkeypatch.setattr(SipOracleService, "fetch_rows", lambda *_args: (_ for _ in ()).throw(AssertionError("Oracle called")))
    request = TimeSeriesRequest(tag_ids=[-source.id], start_time=START, end_time=END, mode="recorded")
    chart = asyncio.run(DatabaseTimeSeriesService(db_session).fetch_time_series(request))
    assert [point.value for point in chart.series[0].points] == ["Aço P49", 12.5]

    # A later full reload with no rows must clear the old samples in that chunk.
    monkeypatch.setattr(SipOracleService, "fetch_rows", lambda *_args: ([], False))
    second = enqueue(db_session, source.id, START, END)
    assert process_next(db_session)
    db_session.refresh(second)
    assert second.status == "COMPLETED" and second.rows_written == 0
    assert has_coverage(db_session, source, START, END)
    assert stored_rows(db_session, source.id, START, END) == []


def test_scalar_database_tag_has_no_timestamp(client, db_session, monkeypatch):
    import app.api.sip as sip_api
    equipment = Equipment(code="SIP_SCALAR", name="SIP Scalar", active=True)
    variable = VariableType(code="SIP_SCALAR_V", name="SIP Scalar Value", active=True)
    db_session.add_all([equipment, variable]); db_session.commit()
    monkeypatch.setattr(
        sip_api.SipOracleService,
        "validate_table_sql",
        lambda _service, sql, date_column=None, preview_limit=5: {
            "valid": True,
            "read_only_enforced": True,
            "normalized_sql": sql,
            "columns": ["VALUE"],
            "preview_rows": [{"VALUE": 42}],
            "row_count_preview": 1,
            "uses_period_binds": False,
            "duration_ms": 5,
            "error": None,
        },
    )
    monkeypatch.setattr(sip_api.SipOracleService, "fetch_value", lambda _service, _sql, _column: 42)
    payload = {"equipment_id": equipment.id, "section_id": None, "variable_type_id": variable.id,
        "name": "Último lote", "sql_text": "SELECT 42 AS VALUE FROM DUAL",
        "value_column": "VALUE", "active": True}
    response = client.post("/api/sip/database-tags", json=payload)
    assert response.status_code == 201, response.text
    assert "timestamp_column" not in response.json()
    tag_id = response.json()["id"]
    assert client.get(f"/api/sip/database-tags/{tag_id}/value").json()["value"] == 42


def test_sip_reload_api_contract(client, db_session):
    equipment = Equipment(code="SIP_RELOAD_API", name="SIP Reload API", active=True)
    variable = VariableType(code="SIP_RELOAD_API_V", name="SIP Reload API Value", active=True)
    db_session.add_all([equipment, variable]); db_session.commit()
    source = SipSource(equipment_id=equipment.id, variable_type_id=variable.id, section_id=None,
        name="SIP API", sql_text="SELECT TS, PV FROM T", timestamp_column="TS",
        value_column="PV", active=True)
    db_session.add(source); db_session.commit()
    response = client.post("/api/admin/sip-reloads", json={
        "source_id": source.id, "start_time": START.isoformat(), "end_time": END.isoformat(),
    })
    assert response.status_code == 201, response.text
    job_id = response.json()["id"]
    assert response.json()["status"] == "PENDING"
    assert any(item["id"] == job_id for item in client.get("/api/admin/sip-reloads").json())
    cancelled = client.post(f"/api/admin/sip-reloads/{job_id}/cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "CANCELLED"


def test_database_table_allows_default_row_limit_up_to_5000(client, db_session, monkeypatch):
    from app.api import sip as sip_api
    from app.models import Equipment, SipDatabaseTag
    equipment = Equipment(code='LIMIT-EQ', name='Limit')
    db_session.add(equipment); db_session.commit()
    monkeypatch.setattr(
        sip_api.SipOracleService,
        "validate_table_sql",
        lambda _service, sql, date_column=None, preview_limit=5: {
            "valid": True,
            "read_only_enforced": True,
            "normalized_sql": sql,
            "columns": ["CODIGO", "TS"],
            "preview_rows": [],
            "row_count_preview": 0,
            "uses_period_binds": False,
            "duration_ms": 4,
            "error": None,
        },
    )
    payload = {
        "equipment_id": equipment.id,
        "section_id": None,
        "name": "Histórico",
        "sql_text": "SELECT CODIGO, TS FROM HISTORICOS_UM ORDER BY TS DESC",
        "date_column": "TS",
        "default_row_limit": 500,
    }
    response = client.post('/api/sip/database-tags', json=payload)
    assert response.status_code == 201, response.text
    tag_id = response.json()['id']
    stored = db_session.get(SipDatabaseTag, tag_id)
    assert stored.default_row_limit == 500
    assert stored.date_column == 'TS'
    payload['default_row_limit'] = 5000
    assert client.put(f'/api/sip/database-tags/{tag_id}', json=payload).status_code == 200
    db_session.expire_all()
    assert db_session.get(SipDatabaseTag, tag_id).default_row_limit == 5000
    payload['default_row_limit'] = 5001
    assert client.post('/api/sip/database-tags', json=payload).status_code == 422


def test_sip_reload_enqueue_deduplicates_and_merges_coverage(db_session, monkeypatch):
    from app.models import SipCoverage

    equipment = Equipment(code="SIP_DEDUP", name="SIP Dedup", active=True)
    variable = VariableType(code="SIP_DEDUP_V", name="SIP Dedup Value", active=True)
    db_session.add_all([equipment, variable])
    db_session.commit()
    source = SipSource(
        equipment_id=equipment.id,
        variable_type_id=variable.id,
        section_id=None,
        name="SIP Dedup",
        sql_text="SELECT TS, PV FROM T",
        timestamp_column="TS",
        value_column="PV",
        active=True,
    )
    db_session.add(source)
    db_session.commit()

    j1 = enqueue(db_session, source.id, START, END)
    j2 = enqueue(db_session, source.id, START, END)
    assert j1.id == j2.id

    monkeypatch.setattr(SipOracleService, "fetch_rows", lambda _self, _sql, _ts, _val, s, _e: ([(s + timedelta(minutes=1), 1.0)], False))
    assert process_next(db_session)
    next_end = END + timedelta(hours=1)
    enqueue(db_session, source.id, END, next_end)
    assert process_next(db_session)

    cov_rows = db_session.query(SipCoverage).filter_by(source_id=source.id).all()
    assert len(cov_rows) == 1
    assert cov_rows[0].start_time.replace(tzinfo=timezone.utc) == START
    assert cov_rows[0].end_time.replace(tzinfo=timezone.utc) == next_end
