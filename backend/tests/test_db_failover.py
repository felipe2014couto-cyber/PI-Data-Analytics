"""Tests for automatic primary->standby read-only database failover."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.database import session as db_session
from app.main import create_app
from app.schemas.cep_analysis import (
    CepAnalysisMetadata,
    CepAnalysisRequest,
    CepAnalysisResult,
    CepAnalysisSummary,
    CepVariableSeries,
)
from app.services.cep_query_store import CepQueryStore


def test_is_readonly_db_error_detection():
    """Detect PostgreSQL SQLSTATE 25006 and read-only transaction messages."""
    pg_orig = Exception("read-only")
    setattr(pg_orig, "sqlstate", "25006")
    wrapped = OperationalError("INSERT ...", {}, pg_orig)
    assert db_session.is_readonly_db_error(wrapped) is True

    pg_code_orig = Exception("other")
    setattr(pg_code_orig, "pgcode", "25006")
    assert db_session.is_readonly_db_error(pg_code_orig) is True

    msg_err = Exception("cannot execute UPDATE in a read-only transaction")
    assert db_session.is_readonly_db_error(msg_err) is True

    assert db_session.is_readonly_db_error(ValueError("unrelated error")) is False


def test_primary_to_standby_failover_and_failback(monkeypatch):
    """Verify automatic failover on primary connection failure and automatic failback."""
    working_primary = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    standby = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    with working_primary.connect() as conn:
        conn.execute(text("CREATE TABLE probe (label TEXT)"))
        conn.execute(text("INSERT INTO probe VALUES ('primary')"))
        conn.commit()
    with standby.connect() as conn:
        conn.execute(text("CREATE TABLE probe (label TEXT)"))
        conn.execute(text("INSERT INTO probe VALUES ('standby')"))
        conn.commit()

    broken_primary = MagicMock()
    broken_primary.dialect = working_primary.dialect
    broken_primary.connect.side_effect = OperationalError("connect", {}, Exception("connection refused"))

    monkeypatch.setattr(db_session, "engine", broken_primary)
    monkeypatch.setattr(db_session, "standby_engine", standby)
    monkeypatch.setattr(db_session, "_mode", "primary")
    monkeypatch.setattr(db_session, "_next_primary_probe_at", 0.0)
    monkeypatch.setattr(settings, "database_primary_retry_seconds", 60)

    factory = db_session.FailoverSessionFactory(broken_primary, standby)
    # Mock primary sessionmaker raising OperationalError on .connection()
    primary_sess = MagicMock()
    primary_sess.connection.side_effect = OperationalError("connect", {}, Exception("connection refused"))
    factory._primary_factory = MagicMock(return_value=primary_sess)

    # 1. Fails over to standby immediately
    with factory() as sess:
        label = sess.execute(text("SELECT label FROM probe")).scalar()
        assert label == "standby"
    assert db_session.get_database_mode() == "standby_readonly"
    assert db_session.is_database_readonly() is True

    # 2. Subsequent call within retry window stays on standby without hitting primary
    with factory() as sess:
        assert sess.execute(text("SELECT label FROM probe")).scalar() == "standby"

    # 3. Restore working primary and advance probe timer -> automatic failback
    monkeypatch.setattr(db_session, "engine", working_primary)
    factory._primary_engine = working_primary
    restored_factory = db_session.sessionmaker(autocommit=False, autoflush=False, bind=working_primary)
    factory._primary_factory = restored_factory
    monkeypatch.setattr(db_session, "_next_primary_probe_at", 0.0)

    with factory() as sess:
        label = sess.execute(text("SELECT label FROM probe")).scalar()
        assert label == "primary"
    assert db_session.get_database_mode() == "primary"
    assert db_session.is_database_readonly() is False


def test_health_endpoint_reports_database_mode(monkeypatch):
    """Verify /api/health exposes database_mode for primary and standby_readonly."""
    client = TestClient(create_app())

    monkeypatch.setattr(db_session, "_mode", "primary")
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.json()["database_mode"] == "primary"

    monkeypatch.setattr(db_session, "_mode", "standby_readonly")
    resp2 = client.get("/api/health")
    assert resp2.status_code == 200
    assert resp2.json()["database_mode"] == "standby_readonly"


def test_cep_query_store_runs_in_memory_during_standby_readonly(monkeypatch):
    """Verify CepQueryStore works completely in memory when DB is in standby_readonly mode."""
    from app.services import cep_query_store as store_mod

    monkeypatch.setattr(store_mod, "is_database_readonly", lambda: True)
    never_called_factory = MagicMock(side_effect=AssertionError("DB writes must be skipped in standby"))
    store = CepQueryStore(never_called_factory)

    async def _exercise():
        now = datetime.now(timezone.utc)
        req = CepAnalysisRequest(
            equipment_id=1,
            start_time=now - timedelta(days=30),
            end_time=now,
        )
        await store.register("q-standby-1", req, total_variables=1, total_work_units=2)
        assert await store.set_running("q-standby-1") is True
        assert await store.set_progress("q-standby-1", 1, 1) is True

        result = CepAnalysisResult(
            query_id="q-standby-1",
            query_status="completed",
            analysis_base="cyclic",
            summary=CepAnalysisSummary(
                analysis_status="completed",
                total_variables=1,
                period_start=req.start_time,
                period_end=req.end_time,
            ),
            variables=[],
            diagnostics=[],
            metadata=CepAnalysisMetadata(),
        )
        series = CepVariableSeries(
            variable_id=10,
            variable_name="Temp",
            analysis_tag="TAG_TEMP",
            points=[],
            non_conforming_points=[],
        )
        assert await store.set_result("q-standby-1", result, "completed", {10: series}) is True

        entry = await store.get("q-standby-1")
        assert entry is not None and entry.query_status == "completed"
        loaded = await store.get_variable_series("q-standby-1", 10)
        assert loaded is not None and loaded[1].variable_name == "Temp"
        assert await store.recover_interrupted() == 0
        cleanup = await store.cleanup_expired()
        assert cleanup.expired == []

    asyncio.run(_exercise())
    assert not never_called_factory.called
