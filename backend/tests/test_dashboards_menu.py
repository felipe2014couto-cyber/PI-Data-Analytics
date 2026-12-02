"""Tests for shared dashboard menu tree and equipment-scoped visibility."""
from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_db_session
from app.core.config import settings
from app.main import create_app
from app.models.equipment import Equipment
from app.schemas.auth import UserCreate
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


def _create_user(db: Session, username: str, role: str, equipment_ids: list[int] | None = None):
    user = UserService(db).create(
        UserCreate(username=username, password=PASSWORD, role=role, equipment_ids=equipment_ids or [], is_active=True)
    )
    user.must_change_password = False
    db.commit()
    db.refresh(user)
    return user


def _login(client: TestClient, username: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
    assert resp.status_code == 200
    return {"X-CSRF-Token": client.cookies.get(settings.auth_csrf_cookie_name) or ""}


def test_shared_dashboard_menu_visibility_and_layouts(db_session: Session):
    eq_rb1 = Equipment(code="DASH-RB1", name="RB1 Dashboard")
    eq_rb3 = Equipment(code="DASH-RB3", name="RB3 Dashboard")
    db_session.add_all([eq_rb1, eq_rb3])
    db_session.commit()
    db_session.refresh(eq_rb1)
    db_session.refresh(eq_rb3)

    _create_user(db_session, "dash-super", "superadmin")
    _create_user(db_session, "dash-admin", "admin")
    _create_user(db_session, "dash-op-rb1", "operator", [eq_rb1.id])
    _create_user(db_session, "dash-op-none", "operator", [])

    menu_items = [
        {"id": "folder-ltf", "name": "LTF - INOX", "parentId": None, "kind": "folder"},
        {"id": "folder-empty", "name": "Pasta Sem Permissão", "parentId": None, "kind": "folder"},
        {"id": "dash-rb1", "name": "RB1", "parentId": "folder-ltf", "equipmentId": eq_rb1.id},
        {"id": "dash-rb3", "name": "RB3", "parentId": "folder-ltf", "equipmentId": eq_rb3.id},
        {"id": "dash-rb3-hidden", "name": "RB3 Oculto", "parentId": "folder-empty", "equipmentId": eq_rb3.id},
    ]

    with (
        _make_client() as super_client,
        _make_client() as admin_client,
        _make_client() as op_rb1_client,
        _make_client() as op_none_client,
    ):
        super_headers = _login(super_client, "dash-super")
        admin_headers = _login(admin_client, "dash-admin")
        op_headers = _login(op_rb1_client, "dash-op-rb1")
        _login(op_none_client, "dash-op-none")

        # Superadmin saves menu tree
        save_resp = super_client.put("/api/dashboards/menu", headers=super_headers, json={"items": menu_items})
        assert save_resp.status_code == 200
        assert save_resp.json()["has_saved_menu"] is True
        assert len(save_resp.json()["items"]) == 5

        # Admin (all equipments) sees all folders and dashboards
        admin_menu = admin_client.get("/api/dashboards/menu").json()
        assert admin_menu["has_saved_menu"] is True
        assert [item["id"] for item in admin_menu["items"]] == [item["id"] for item in menu_items]

        # Operator with only RB1 sees LTF - INOX and RB1, not RB3 or folder-empty
        op_menu = op_rb1_client.get("/api/dashboards/menu").json()
        assert [item["id"] for item in op_menu["items"]] == ["folder-ltf", "dash-rb1"]

        # Operator without equipment grants sees nothing
        op_empty_menu = op_none_client.get("/api/dashboards/menu").json()
        assert op_empty_menu["items"] == []

        # Operator cannot modify menu or read disallowed dashboard layout
        assert op_rb1_client.put("/api/dashboards/menu", headers=op_headers, json={"items": []}).status_code == 403
        assert op_rb1_client.get("/api/dashboards/dash-rb3/layout").status_code == 403

        # Admin saves layout + auto_refresh_seconds, visible to superadmin and allowed operator
        layout_payload = {
            "placements": [{"id": "overall", "size": 6}],
            "auto_refresh_seconds": 300,
        }
        put_layout = admin_client.put("/api/dashboards/dash-rb1/layout", headers=admin_headers, json=layout_payload)
        assert put_layout.status_code == 200
        assert put_layout.json()["auto_refresh_seconds"] == 300

        op_layout = op_rb1_client.get("/api/dashboards/dash-rb1/layout")
        assert op_layout.status_code == 200
        assert op_layout.json()["placements"] == [{"id": "overall", "size": 6}]
        assert op_layout.json()["auto_refresh_seconds"] == 300
