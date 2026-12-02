"""Shared dashboard menu and layout routes scoped by user equipment access."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, get_db_session, require_admin, validate_csrf
from app.core.exceptions import AuthorizationError
from app.models.admin_ops import SystemSetting
from app.models.equipment import Equipment
from app.models.user import User, UserRole
from app.schemas.dashboards import (
    DashboardLayoutResponse,
    DashboardLayoutUpdate,
    DashboardMenuItem,
    DashboardMenuResponse,
    DashboardMenuUpdate,
)
from app.services.admin_ops_service import client_ip_from_request, record_audit

router = APIRouter(
    prefix="/dashboards",
    tags=["dashboards"],
    dependencies=[Depends(get_current_user), Depends(validate_csrf)],
)

DASHBOARD_MENU_KEY = "dashboard_menu"


def _layout_key(dashboard_id: str) -> str:
    return f"dashboard_layout:{dashboard_id[:44]}"


def _resolve_rb3_equipment_id(db: Session, items: list[dict[str, Any]]) -> int | None:
    needs_rb3 = any(
        item.get("kind") == "rb3-process" and item.get("equipmentId") is None
        for item in items
    )
    if not needs_rb3:
        return None
    return db.scalar(
        select(Equipment.id)
        .where(
            or_(
                func.upper(Equipment.code) == "RB3",
                func.upper(Equipment.name).like("%RB3%"),
            )
        )
        .order_by(Equipment.id.asc())
        .limit(1)
    )


def _filter_menu_for_user(db: Session, items: list[dict[str, Any]], user: User) -> list[dict[str, Any]]:
    if user.role in (UserRole.SUPERADMIN, UserRole.ADMIN):
        return items

    allowed = set(user.equipment_ids or [])
    if not allowed:
        return []

    by_id = {str(item.get("id")): item for item in items if item.get("id")}
    rb3_equipment_id = _resolve_rb3_equipment_id(db, items)

    visible_ids: set[str] = set()
    for item in items:
        item_id = str(item.get("id") or "")
        if not item_id or item.get("kind") == "folder":
            continue
        effective_equipment_id = item.get("equipmentId")
        if effective_equipment_id is None and item.get("kind") == "rb3-process":
            effective_equipment_id = rb3_equipment_id
        if effective_equipment_id is not None and effective_equipment_id in allowed:
            visible_ids.add(item_id)

    for item_id in list(visible_ids):
        visited = {item_id}
        parent_id = by_id.get(item_id, {}).get("parentId")
        while parent_id and str(parent_id) not in visited:
            parent_key = str(parent_id)
            visited.add(parent_key)
            parent = by_id.get(parent_key)
            if not parent:
                break
            visible_ids.add(parent_key)
            parent_id = parent.get("parentId")

    return [item for item in items if str(item.get("id") or "") in visible_ids]


def _load_menu_items(db: Session) -> tuple[list[dict[str, Any]], bool]:
    row = db.get(SystemSetting, DASHBOARD_MENU_KEY)
    if row is None or not isinstance(row.value_json, dict):
        return [], False
    raw_items = row.value_json.get("items")
    if not isinstance(raw_items, list):
        return [], False
    return [dict(item) for item in raw_items if isinstance(item, dict)], True


@router.get("/menu", response_model=DashboardMenuResponse)
def get_dashboard_menu(
    db: Session = Depends(get_db_session),
    user: User = Depends(get_current_user),
) -> DashboardMenuResponse:
    items, has_saved = _load_menu_items(db)
    visible = _filter_menu_for_user(db, items, user)
    return DashboardMenuResponse(
        items=[DashboardMenuItem.model_validate(item) for item in visible],
        has_saved_menu=has_saved,
    )


@router.put("/menu", response_model=DashboardMenuResponse)
def save_dashboard_menu(
    payload: DashboardMenuUpdate,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_admin),
) -> DashboardMenuResponse:
    now = datetime.now(timezone.utc)
    serialized = [item.model_dump() for item in payload.items]
    row = db.get(SystemSetting, DASHBOARD_MENU_KEY)
    if row is None:
        row = SystemSetting(
            key=DASHBOARD_MENU_KEY,
            value_json={"items": serialized},
            updated_by=actor.username,
            updated_at=now,
        )
        db.add(row)
    else:
        row.value_json = {"items": serialized}
        row.updated_by = actor.username
        row.updated_at = now
    db.commit()
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="dashboard_menu.update",
        resource_type="dashboard_menu",
        resource_id=DASHBOARD_MENU_KEY,
        summary=f"Árvore de pastas/dashboards atualizada ({len(serialized)} item(ns)).",
        ip_address=client_ip_from_request(request),
        metadata={"count": len(serialized)},
    )
    return DashboardMenuResponse(items=payload.items, has_saved_menu=True)


@router.get("/{dashboard_id}/layout", response_model=DashboardLayoutResponse)
def get_dashboard_layout(
    dashboard_id: str,
    db: Session = Depends(get_db_session),
    user: User = Depends(get_current_user),
) -> DashboardLayoutResponse:
    if user.role not in (UserRole.SUPERADMIN, UserRole.ADMIN):
        items, _ = _load_menu_items(db)
        visible_ids = {str(item.get("id")) for item in _filter_menu_for_user(db, items, user)}
        if dashboard_id not in visible_ids:
            raise AuthorizationError("Usuário sem acesso a este dashboard.")

    row = db.get(SystemSetting, _layout_key(dashboard_id))
    if row is None or not isinstance(row.value_json, dict):
        return DashboardLayoutResponse()
    val = row.value_json
    placements = val.get("placements")
    auto_refresh = val.get("auto_refresh_seconds")
    return DashboardLayoutResponse(
        placements=placements if isinstance(placements, list) else None,
        auto_refresh_seconds=int(auto_refresh) if isinstance(auto_refresh, int) else None,
        updated_at=row.updated_at,
        updated_by=row.updated_by,
    )


@router.put("/{dashboard_id}/layout", response_model=DashboardLayoutResponse)
def save_dashboard_layout(
    dashboard_id: str,
    payload: DashboardLayoutUpdate,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_admin),
) -> DashboardLayoutResponse:
    now = datetime.now(timezone.utc)
    key = _layout_key(dashboard_id)
    row = db.get(SystemSetting, key)
    current = dict(row.value_json) if row is not None and isinstance(row.value_json, dict) else {}
    if payload.placements is not None:
        current["placements"] = payload.placements
    if payload.auto_refresh_seconds is not None:
        current["auto_refresh_seconds"] = int(payload.auto_refresh_seconds)

    if row is None:
        row = SystemSetting(key=key, value_json=current, updated_by=actor.username, updated_at=now)
        db.add(row)
    else:
        row.value_json = current
        row.updated_by = actor.username
        row.updated_at = now
    db.commit()
    db.refresh(row)

    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="dashboard_layout.update",
        resource_type="dashboard_layout",
        resource_id=dashboard_id,
        summary=f"Layout/configuração do dashboard '{dashboard_id}' salvo no servidor.",
        ip_address=client_ip_from_request(request),
        metadata={
            "has_placements": current.get("placements") is not None,
            "auto_refresh_seconds": current.get("auto_refresh_seconds"),
        },
    )
    placements = current.get("placements")
    auto_refresh = current.get("auto_refresh_seconds")
    return DashboardLayoutResponse(
        placements=placements if isinstance(placements, list) else None,
        auto_refresh_seconds=int(auto_refresh) if isinstance(auto_refresh, int) else None,
        updated_at=row.updated_at,
        updated_by=row.updated_by,
    )
