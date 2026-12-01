"""Tests for multi-column read-only SIP database tables and ANÁLISES -> Tabelas endpoints."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from app.core.config import Settings
from app.core.exceptions import ValidationError
from app.core.security import hash_password
from app.models import Equipment, Section, SipDatabaseTag, User, UserRole
from app.services.sip_oracle_service import SipOracleService, clear_table_cache, validated_select


class _FakeCursor:
    def __init__(self, *, columns, rows=None, fail_on_execute=None):
        self._columns = columns
        self._rows = rows or []
        self._fail_on_execute = fail_on_execute
        self.executed = []
        self.description = [(col,) for col in columns]
        self._last_result = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def execute(self, sql, binds=None):
        self.executed.append((sql, dict(binds or {})))
        if self._fail_on_execute and "WHERE 1 = 0" in sql:
            raise self._fail_on_execute
        if "WHERE 1 = 0" in sql or sql == "SET TRANSACTION READ ONLY":
            self._last_result = []
        elif "ROWNUM <= :sip_preview_limit" in sql:
            limit = int((binds or {}).get("sip_preview_limit", 5))
            self._last_result = self._rows[:limit]
        elif "ROWNUM <= :sip_row_limit" in sql:
            limit = int((binds or {}).get("sip_row_limit", 501))
            self._last_result = self._rows[:limit]
        else:
            self._last_result = self._rows

    def fetchall(self):
        return list(self._last_result)


class _FakeConnection:
    def __init__(self, cursor: _FakeCursor):
        self._cursor = cursor
        self.autocommit = True
        self.call_timeout = 0
        self.rolled_back = False
        self.closed = False

    def cursor(self):
        return self._cursor

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = True


def _sip_settings() -> Settings:
    return Settings(
        database_url="sqlite:///./ignored.db",
        sip_oracle_username="sip_reader",
        sip_oracle_password="secret",
        sip_oracle_timeout_seconds=15,
    )


def test_validated_select_blocks_unsafe_sql_and_allows_cte():
    cte_sql = "WITH BASE AS (SELECT ID, VALOR FROM TABELA WHERE DT >= :sip_start) SELECT ID, VALOR FROM BASE"
    assert "WITH" in validated_select(cte_sql).upper()

    for bad in (
        "DELETE FROM TABELA",
        "UPDATE TABELA SET A = 1",
        "INSERT INTO TABELA VALUES (1)",
        "DROP TABLE TABELA",
        "SELECT 1 FROM DUAL; DELETE FROM TABELA",
        "SELECT * FROM TABELA@OUTRO_DB",
        "SELECT SYS.DBMS_LOCK.SLEEP(5) FROM DUAL",
    ):
        with pytest.raises(ValidationError):
            validated_select(bad)


def test_validate_table_sql_enforces_read_only_and_surfaces_oracle_errors():
    dt = datetime(2026, 12, 1, 9, 30, 0)
    cursor = _FakeCursor(
        columns=["ID", "PESO", "DTH_EVENTO"],
        rows=[(Decimal("10"), Decimal("12.34"), dt), (Decimal("11"), None, dt)],
    )
    conn = _FakeConnection(cursor)
    service = SipOracleService(config=_sip_settings(), connection_factory=lambda: conn)

    result = service.validate_table_sql("SELECT ID, PESO, DTH_EVENTO FROM PARADAS", date_column="dth_evento")
    assert result["valid"] is True
    assert result["read_only_enforced"] is True
    assert result["columns"] == ["ID", "PESO", "DTH_EVENTO"]
    assert result["preview_rows"][0]["ID"] == 10
    assert result["preview_rows"][0]["PESO"] == 12.34
    assert "2026-12-01T09:30:00" in result["preview_rows"][0]["DTH_EVENTO"]
    assert cursor.executed[0][0] == "SET TRANSACTION READ ONLY"
    assert conn.call_timeout == 30000
    assert conn.rolled_back is True and conn.closed is True

    # Missing date_column
    missing_date = service.validate_table_sql("SELECT ID FROM PARADAS", date_column="INEXISTENTE")
    assert missing_date["valid"] is False
    assert "INEXISTENTE" in missing_date["error"]

    # Real Oracle error surfaced cleanly
    failing_conn = _FakeConnection(_FakeCursor(columns=["A"], fail_on_execute=RuntimeError("ORA-00942: table or view does not exist")))
    failing_service = SipOracleService(config=_sip_settings(), connection_factory=lambda: failing_conn)
    err_result = failing_service.validate_table_sql("SELECT A FROM NAO_EXISTE")
    assert err_result["valid"] is False
    assert "ORA-00942" in err_result["error"]
    assert failing_conn.rolled_back is True and failing_conn.closed is True


def test_fetch_table_rows_caps_limit_filters_date_and_flags_truncation():
    rows = [(i, Decimal("1.5") * i) for i in range(1, 7)]
    cursor = _FakeCursor(columns=["ID", "MEDIDA"], rows=rows)
    conn = _FakeConnection(cursor)
    service = SipOracleService(config=_sip_settings(), connection_factory=lambda: conn)

    start = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    res = service.fetch_table_rows(
        "SELECT ID, MEDIDA FROM TAB_SIP",
        row_limit=4,
        date_column="MEDIDA",
        start_time=start,
        end_time=end,
    )
    assert res["row_count"] == 4
    assert res["truncated"] is True
    assert res["limit"] == 4
    executed_sql, executed_binds = cursor.executed[-1]
    assert 'src."MEDIDA" >= :sip_filter_start' in executed_sql
    assert 'src."MEDIDA" <= :sip_filter_end' in executed_sql
    assert executed_binds["sip_row_limit"] == 5
    assert conn.rolled_back is True and conn.closed is True

    # Hard ceiling 5000
    res_capped = service.fetch_table_rows("SELECT ID, MEDIDA FROM TAB_SIP", row_limit=99999)
    assert res_capped["limit"] == 5000
    assert cursor.executed[-1][1]["sip_row_limit"] == 5001


def test_database_table_api_validate_cache_refresh_and_equipment_access(client, db_session, monkeypatch):
    import app.api.sip as sip_api

    clear_table_cache()
    eq_allowed = Equipment(code="TBL_EQ1", name="Equipamento Permitido", active=True)
    eq_denied = Equipment(code="TBL_EQ2", name="Equipamento Bloqueado", active=True)
    db_session.add_all([eq_allowed, eq_denied])
    db_session.commit()
    sec = Section(equipment_id=eq_allowed.id, code="SEC1", name="Forno", active=True)
    db_session.add(sec)
    db_session.commit()

    monkeypatch.setattr(
        sip_api.SipOracleService,
        "validate_table_sql",
        lambda _self, sql, date_column=None, preview_limit=5: (
            {
                "valid": False,
                "read_only_enforced": True,
                "normalized_sql": None,
                "columns": [],
                "preview_rows": [],
                "row_count_preview": 0,
                "uses_period_binds": False,
                "duration_ms": 2,
                "error": "ORA-00942: table or view does not exist",
            }
            if "BROKEN" in sql.upper()
            else {
                "valid": True,
                "read_only_enforced": True,
                "normalized_sql": sql,
                "columns": ["EVENTO", "DTH_EVENTO"],
                "preview_rows": [{"EVENTO": "Parada", "DTH_EVENTO": "2026-12-01T10:00:00-03:00"}],
                "row_count_preview": 1,
                "uses_period_binds": False,
                "duration_ms": 9,
                "error": None,
            }
        ),
    )

    bad_val = client.post("/api/sip/database-tags/validate", json={"sql_text": "SELECT * FROM BROKEN"})
    assert bad_val.status_code == 200
    assert bad_val.json()["valid"] is False
    assert "ORA-00942" in bad_val.json()["error"]

    good_val = client.post("/api/sip/database-tags/validate", json={"sql_text": "SELECT EVENTO, DTH_EVENTO FROM PARADAS"})
    assert good_val.status_code == 200
    assert good_val.json()["valid"] is True
    assert good_val.json()["columns"] == ["EVENTO", "DTH_EVENTO"]

    created_allowed = client.post(
        "/api/sip/database-tags",
        json={
            "equipment_id": eq_allowed.id,
            "section_id": sec.id,
            "name": "Paradas Forno",
            "description": "Eventos do forno",
            "sql_text": "SELECT EVENTO, DTH_EVENTO FROM PARADAS",
            "date_column": "DTH_EVENTO",
            "default_row_limit": 500,
            "active": True,
        },
    )
    assert created_allowed.status_code == 201, created_allowed.text
    allowed_id = created_allowed.json()["id"]
    assert created_allowed.json()["columns"] == ["EVENTO", "DTH_EVENTO"]

    created_denied = client.post(
        "/api/sip/database-tags",
        json={
            "equipment_id": eq_denied.id,
            "section_id": None,
            "name": "Tabela Restrita",
            "sql_text": "SELECT EVENTO, DTH_EVENTO FROM PARADAS",
            "default_row_limit": 100,
            "active": True,
        },
    )
    assert created_denied.status_code == 201
    denied_id = created_denied.json()["id"]

    fetch_calls = []

    def fake_fetch(_self, sql, *, row_limit=500, date_column=None, start_time=None, end_time=None):
        fetch_calls.append((sql, row_limit, date_column, start_time, end_time))
        return {
            "columns": ["EVENTO", "DTH_EVENTO"],
            "rows": [{"EVENTO": f"E{len(fetch_calls)}", "DTH_EVENTO": "2026-12-01T10:00:00-03:00"}],
            "row_count": 1,
            "truncated": False,
            "limit": row_limit,
            "duration_ms": 11,
        }

    monkeypatch.setattr(sip_api.SipOracleService, "fetch_table_rows", fake_fetch)

    first = client.get(f"/api/sip/database-tags/{allowed_id}/rows?limit=250")
    assert first.status_code == 200
    assert first.json()["cached"] is False
    assert first.json()["rows"][0]["EVENTO"] == "E1"

    second = client.get(f"/api/sip/database-tags/{allowed_id}/rows?limit=250")
    assert second.status_code == 200
    assert second.json()["cached"] is True
    assert len(fetch_calls) == 1

    refreshed = client.get(f"/api/sip/database-tags/{allowed_id}/rows?limit=250&refresh=true")
    assert refreshed.status_code == 200
    assert refreshed.json()["cached"] is False
    assert refreshed.json()["rows"][0]["EVENTO"] == "E2"
    assert len(fetch_calls) == 2

    # Operator scoped to eq_allowed only
    operator = User(
        username="op_table_user",
        normalized_username="op_table_user",
        password_hash=hash_password("OpSecret123!"),
        role=UserRole.OPERATOR,
        equipment_ids=[eq_allowed.id],
        is_active=True,
        auth_version=1,
        must_change_password=False,
    )
    db_session.add(operator)
    db_session.commit()

    login = client.post("/api/auth/login", json={"username": "op_table_user", "password": "OpSecret123!"})
    assert login.status_code == 200

    op_list = client.get("/api/sip/database-tags")
    assert op_list.status_code == 200
    assert [item["id"] for item in op_list.json()] == [allowed_id]

    assert client.get(f"/api/sip/database-tags/{allowed_id}/rows").status_code == 200
    assert client.get(f"/api/sip/database-tags/{denied_id}/rows").status_code == 403
    assert client.post("/api/sip/database-tags/validate", json={"sql_text": "SELECT 1 FROM DUAL"}).status_code == 403

    # Columns endpoint: cached hit avoids Oracle call, legacy empty cached_columns falls back to inspect_table_columns
    inspect_calls = []
    monkeypatch.setattr(
        sip_api.SipOracleService,
        "inspect_table_columns",
        lambda _self, sql: inspect_calls.append(sql) or ["COL_A", "COL_B"],
    )
    cached_cols = client.get(f"/api/sip/database-tags/{allowed_id}/columns")
    assert cached_cols.status_code == 200
    assert cached_cols.json()["columns"] == ["EVENTO", "DTH_EVENTO"]
    assert len(inspect_calls) == 0

    stored = db_session.get(SipDatabaseTag, allowed_id)
    stored.cached_columns = None
    db_session.commit()
    live_cols = client.get(f"/api/sip/database-tags/{allowed_id}/columns")
    assert live_cols.status_code == 200
    assert live_cols.json()["columns"] == ["COL_A", "COL_B"]
    assert len(inspect_calls) == 1
    assert client.get(f"/api/sip/database-tags/{denied_id}/columns").status_code == 403
