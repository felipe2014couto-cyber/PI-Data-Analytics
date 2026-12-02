"""Tests for Administration & Operations module (/api/admin/ops/*)."""
from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_db_session
from app.core.config import settings
from app.core.secrets import decrypt_secret, encrypt_secret, sanitize_dict, sanitize_error_text
from app.main import create_app
from app.models.admin_ops import ExternalConnection
from app.schemas.auth import UserCreate
from app.services.admin_ops_service import record_system_error
from app.services.user_service import UserService
from tests.conftest import TestingSessionLocal

PASSWORD = "test-password-123"


def _make_client() -> TestClient:
    app = create_app()

    def db_override():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db_session] = db_override
    return TestClient(app, backend_options={"use_uvloop": True})


def _create_user(db: Session, username: str, role: str):
    user = UserService(db).create(UserCreate(username=username, password=PASSWORD, role=role, is_active=True))
    user.must_change_password = False
    db.commit()
    db.refresh(user)
    return user


def _login(client: TestClient, username: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
    assert resp.status_code == 200
    return {"X-CSRF-Token": client.cookies.get(settings.auth_csrf_cookie_name) or ""}


def test_secret_encryption_and_sanitization():
    ciphertext = encrypt_secret("SuperSecret123!")
    assert ciphertext != "SuperSecret123!"
    assert decrypt_secret(ciphertext) == "SuperSecret123!"

    masked = sanitize_dict({
        "host": "10.0.0.1",
        "password": "secret-value",
        "nested": {"api_token": "tok-123", "port": 1521},
    })
    assert masked["host"] == "10.0.0.1"
    assert masked["password"] == "[REDACTED]"
    assert masked["nested"]["api_token"] == "[REDACTED]"

    err = sanitize_error_text("failed connecting https://admin:myPass@host/db password=xyz")
    assert "myPass" not in err
    assert "xyz" not in err


def test_admin_ops_rbac_blocks_operator_and_admin(db_session: Session):
    _create_user(db_session, "ops-operator", "operator")
    _create_user(db_session, "ops-admin", "admin")
    _create_user(db_session, "ops-super", "superadmin")

    with _make_client() as c_op:
        _login(c_op, "ops-operator")
        assert c_op.get("/api/admin/ops/overview").status_code == 403

    with _make_client() as c_adm:
        _login(c_adm, "ops-admin")
        assert c_adm.get("/api/admin/ops/connections").status_code == 403

    with _make_client() as c_sup:
        _login(c_sup, "ops-super")
        resp = c_sup.get("/api/admin/ops/overview")
        assert resp.status_code == 200
        data = resp.json()
        assert "query_policy" in data
        assert "services" in data


def test_default_connections_extra_db_crud_and_policy(db_session: Session, monkeypatch):
    _create_user(db_session, "ops-conn-super", "superadmin")
    orig_base_url = settings.pi_web_api_base_url
    orig_data_server = settings.pi_data_server_name
    orig_auth_mode = settings.pi_web_api_auth_mode
    orig_pi_pass = settings.pi_web_api_password
    orig_max_days = settings.pi_query_max_period_days

    try:
        with _make_client() as client:
            headers = _login(client, "ops-conn-super")

            # Seeded default connections exist without leaking plaintext secrets
            conns = client.get("/api/admin/ops/connections").json()
            slugs = {item["slug"]: item for item in conns}
            assert "pi_web_api" in slugs and slugs["pi_web_api"]["is_system_default"] is True
            assert "sip_oracle" in slugs and slugs["sip_oracle"]["is_system_default"] is True

            pi_id = slugs["pi_web_api"]["id"]
            # System defaults cannot be deleted
            assert client.delete(f"/api/admin/ops/connections/{pi_id}", headers=headers).status_code == 409

            # Update PI Web API config + secret
            upd = client.put(
                f"/api/admin/ops/connections/{pi_id}",
                headers=headers,
                json={
                    "config": {
                        "base_url": "https://pi.example.local/piwebapi",
                        "data_server_name": "PIMS_TEST",
                        "auth_mode": "basic",
                        "username": "svc_pi",
                        "verify_ssl": False,
                        "timeout_seconds": 25,
                    },
                    "secret": "pi-secret-pass",
                },
            )
            assert upd.status_code == 200
            body = upd.json()
            assert body["has_secret"] is True
            assert "pi-secret-pass" not in str(body)
            assert settings.pi_web_api_base_url == "https://pi.example.local/piwebapi"
            assert settings.pi_data_server_name == "PIMS_TEST"
            assert settings.pi_web_api_password is not None
            assert settings.pi_web_api_password.get_secret_value() == "pi-secret-pass"

            # Verify stored secret is encrypted in DB
            stored = db_session.get(ExternalConnection, pi_id)
            assert stored is not None and stored.encrypted_secret is not None
            assert "pi-secret-pass" not in stored.encrypted_secret

            # Mock live test probe for PI connection
            async def fake_probe(cfg, secret):
                assert cfg["data_server_name"] == "PIMS_TEST"
                assert secret == "pi-secret-pass"
                return "PI Web API OK mock"

            monkeypatch.setattr("app.services.runtime_config_service._probe_pi_web_api", fake_probe)
            test_resp = client.post(f"/api/admin/ops/connections/{pi_id}/test", headers=headers, json={})
            assert test_resp.status_code == 200
            assert test_resp.json()["ok"] is True
            assert test_resp.json()["status"] == "ok"

            # Create & delete an extensible future postgres connection
            create_extra = client.post(
                "/api/admin/ops/connections",
                headers=headers,
                json={
                    "slug": "erp_pg",
                    "name": "ERP PostgreSQL",
                    "connection_type": "postgres",
                    "config": {"host": "10.0.0.50", "port": 5432, "database": "erp"},
                    "secret": "pg-secret",
                },
            )
            assert create_extra.status_code == 201
            extra_id = create_extra.json()["id"]
            assert "pg-secret" not in str(create_extra.json())
            assert client.delete(f"/api/admin/ops/connections/{extra_id}", headers=headers).status_code == 204

            # Update query policy and check runtime settings update
            pol_resp = client.put(
                "/api/admin/ops/policy",
                headers=headers,
                json={
                    "pi_query_max_period_days": 180,
                    "pi_query_visual_max_points_per_tag": 2000,
                    "timescaledb_query_cache_ttl_seconds": 30,
                    "sip_oracle_timeout_seconds": 20,
                    "sip_oracle_max_rows": 3000,
                },
            )
            assert pol_resp.status_code == 200
            assert settings.pi_query_max_period_days == 180
    finally:
        settings.pi_web_api_base_url = orig_base_url
        settings.pi_data_server_name = orig_data_server
        settings.pi_web_api_auth_mode = orig_auth_mode
        settings.pi_web_api_password = orig_pi_pass
        settings.pi_query_max_period_days = orig_max_days


def test_session_lifecycle_revocation_audit_and_errors(db_session: Session):
    _create_user(db_session, "ops-session-super", "superadmin")
    _create_user(db_session, "ops-session-target", "operator")

    with _make_client() as super_client, _make_client() as target_client:
        super_headers = _login(super_client, "ops-session-super")
        _login(target_client, "ops-session-target")

        # Target session works before revocation
        assert target_client.get("/api/auth/me").status_code == 200

        sessions = super_client.get("/api/admin/ops/sessions").json()
        target_sessions = [s for s in sessions if s["username"] == "ops-session-target" and s["is_active"]]
        assert len(target_sessions) >= 1
        target_session_id = target_sessions[0]["id"]

        revoke = super_client.post(
            f"/api/admin/ops/sessions/{target_session_id}/revoke",
            headers=super_headers,
        )
        assert revoke.status_code == 200
        assert revoke.json()["is_active"] is False

        # Target cookie is immediately rejected on next request
        assert target_client.get("/api/auth/me").status_code == 401

        # Audit logs recorded login and session.revoke without leaking credentials
        audit = super_client.get("/api/admin/ops/audit", params={"action": "session.revoke"}).json()
        assert audit["total"] >= 1
        assert any(item["action"] == "session.revoke" for item in audit["items"])

        # System errors lifecycle: record -> list -> resolve -> clear
        record_system_error(
            source="sip_oracle",
            severity="error",
            code="SIP_TEST_ERR",
            message="Erro simulado https://user:secretpass@10.0.0.1",
        )
        errors_open = super_client.get("/api/admin/ops/errors", params={"resolved": "open"}).json()
        assert errors_open["unresolved_count"] >= 1
        matching = [e for e in errors_open["items"] if e["code"] == "SIP_TEST_ERR"]
        assert len(matching) == 1
        assert "secretpass" not in matching[0]["message"]

        err_id = matching[0]["id"]
        res = super_client.post(f"/api/admin/ops/errors/{err_id}/resolve", headers=super_headers)
        assert res.status_code == 200
        assert res.json()["resolved"] is True

        cleared = super_client.delete("/api/admin/ops/errors/resolved", headers=super_headers)
        assert cleared.status_code == 200
        assert cleared.json()["deleted"] >= 1
