"""Administration & Operations API routes (/api/admin/ops/*)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy import func, or_, select, text
from sqlalchemy.orm import Session

from app.api.deps import get_db_session, require_superadmin, validate_csrf
from app.core.config import settings
from app.core.secrets import sanitize_dict
from app.database.session import engine
from app.integrations.pi.manager import configure_pi_data_provider
from app.integrations.pi.webapi_provider import PiWebApiDataProvider
from app.models.admin_ops import AuditLog, ExternalConnection, SystemErrorLog, UserSession
from app.models.user import User
from app.schemas.admin_ops import (
    AdminOpsOverview,
    AuditLogPage,
    AuditLogPublic,
    ExternalConnectionCreate,
    ExternalConnectionPublic,
    ExternalConnectionTestRequest,
    ExternalConnectionTestResponse,
    ExternalConnectionUpdate,
    QueryPolicyPublic,
    QueryPolicyUpdate,
    SystemErrorPage,
    SystemErrorPublic,
    UserSessionPublic,
)
from app.services.admin_ops_service import (
    clear_resolved_system_errors,
    client_ip_from_request,
    record_audit,
    record_system_error,
    resolve_all_system_errors,
    resolve_system_error,
    revoke_all_user_sessions,
    revoke_session_by_id,
)
from app.services.runtime_config_service import (
    create_external_connection,
    delete_external_connection,
    ensure_default_connections,
    get_query_policy,
    test_external_connection,
    update_external_connection,
    update_query_policy,
)

router = APIRouter(
    prefix="/admin/ops",
    tags=["admin-ops"],
    dependencies=[Depends(require_superadmin), Depends(validate_csrf)],
)


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _serialize_connection(conn: ExternalConnection) -> ExternalConnectionPublic:
    return ExternalConnectionPublic(
        id=conn.id,
        slug=conn.slug,
        name=conn.name,
        connection_type=conn.connection_type,
        is_system_default=bool(conn.is_system_default),
        is_active=bool(conn.is_active),
        description=conn.description,
        config=sanitize_dict(conn.config_json or {}),
        has_secret=bool(conn.encrypted_secret),
        secret_updated_at=conn.secret_updated_at,
        last_test_status=conn.last_test_status,
        last_test_message=conn.last_test_message,
        last_tested_at=conn.last_tested_at,
        updated_by=conn.updated_by,
        updated_at=conn.updated_at,
    )


def _pool_stats() -> dict[str, Any]:
    pool = engine.pool
    try:
        return {
            "size": pool.size(),
            "checked_in": pool.checkedin(),
            "checked_out": pool.checkedout(),
            "overflow": pool.overflow(),
        }
    except Exception:
        return {"size": 0, "checked_in": 0, "checked_out": 0, "overflow": 0}


@router.get("/overview", response_model=AdminOpsOverview)
def get_overview(db: Session = Depends(get_db_session)) -> AdminOpsOverview:
    now = datetime.now(timezone.utc)
    connections = ensure_default_connections(db)
    by_slug = {c.slug: c for c in connections}

    db_ok = True
    try:
        db.execute(text("SELECT 1"))
    except Exception:
        db_ok = False

    unresolved_errors = (
        db.scalar(select(func.count()).select_from(SystemErrorLog).where(SystemErrorLog.resolved.is_(False))) or 0
    )
    active_sessions = (
        db.scalar(
            select(func.count())
            .select_from(UserSession)
            .where(UserSession.revoked_at.is_(None), UserSession.expires_at > now)
        )
        or 0
    )

    worker_info: dict[str, Any] = {"ingestion": "unknown", "backfill": "unknown"}
    try:
        from app.workers.supervisor import backfill_status, ingestion_status

        worker_info = {
            "ingestion": "active" if ingestion_status.alive and ingestion_status.leader else ("standby" if ingestion_status.alive else "stopped"),
            "backfill": "active" if backfill_status.alive and backfill_status.leader else ("standby" if backfill_status.alive else "stopped"),
            "ingestion_failures": ingestion_status.consecutive_failures,
            "backfill_failures": backfill_status.consecutive_failures,
        }
    except Exception:
        pass

    pi_conn = by_slug.get("pi_web_api")
    sip_conn = by_slug.get("sip_oracle")

    return AdminOpsOverview(
        unresolved_errors_count=int(unresolved_errors),
        active_sessions_count=int(active_sessions),
        services={
            "database": {
                "status": "available" if db_ok else "unavailable",
                "pool": _pool_stats(),
            },
            "pi_web_api": {
                "configured": settings.is_pi_configured(),
                "base_url": settings.pi_web_api_base_url,
                "data_server": settings.pi_data_server_name,
                "verify_ssl": settings.pi_web_api_verify_ssl,
                "last_test_status": pi_conn.last_test_status if pi_conn else None,
                "last_test_message": pi_conn.last_test_message if pi_conn else None,
                "last_tested_at": pi_conn.last_tested_at.isoformat() if pi_conn and pi_conn.last_tested_at else None,
            },
            "sip_oracle": {
                "configured": settings.is_sip_configured(),
                "host": settings.sip_oracle_host,
                "port": settings.sip_oracle_port,
                "service_name": settings.sip_oracle_service_name,
                "last_test_status": sip_conn.last_test_status if sip_conn else None,
                "last_test_message": sip_conn.last_test_message if sip_conn else None,
                "last_tested_at": sip_conn.last_tested_at.isoformat() if sip_conn and sip_conn.last_tested_at else None,
            },
            "workers": worker_info,
        },
        query_policy=QueryPolicyPublic(**get_query_policy(db)),
    )


@router.get("/connections", response_model=list[ExternalConnectionPublic])
def list_connections(db: Session = Depends(get_db_session)) -> list[ExternalConnectionPublic]:
    connections = ensure_default_connections(db)
    return [_serialize_connection(item) for item in connections]


@router.post("/connections", response_model=ExternalConnectionPublic, status_code=status.HTTP_201_CREATED)
def create_connection(
    payload: ExternalConnectionCreate,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> ExternalConnectionPublic:
    conn = create_external_connection(
        db,
        slug=payload.slug,
        name=payload.name,
        connection_type=payload.connection_type,
        description=payload.description,
        config=payload.config,
        secret=payload.secret,
        is_active=payload.is_active,
        actor_username=actor.username,
    )
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="connection.create",
        resource_type="external_connection",
        resource_id=str(conn.id),
        summary=f"Conexão externa '{conn.name}' ({conn.connection_type}) cadastrada.",
        ip_address=client_ip_from_request(request),
        metadata={"slug": conn.slug, "connection_type": conn.connection_type, "config": conn.config_json},
    )
    return _serialize_connection(conn)


@router.put("/connections/{connection_id}", response_model=ExternalConnectionPublic)
async def update_connection(
    connection_id: int,
    payload: ExternalConnectionUpdate,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> ExternalConnectionPublic:
    conn = update_external_connection(
        db,
        connection_id,
        name=payload.name,
        description=payload.description,
        config=payload.config,
        secret=payload.secret,
        clear_secret=payload.clear_secret,
        is_active=payload.is_active,
        actor_username=actor.username,
    )
    if conn.slug == "pi_web_api":
        provider = configure_pi_data_provider()
        if isinstance(provider, PiWebApiDataProvider) and not provider.is_started:
            await provider.start()

    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="connection.update",
        resource_type="external_connection",
        resource_id=str(conn.id),
        summary=f"Configuração da conexão '{conn.name}' ({conn.slug}) atualizada.",
        ip_address=client_ip_from_request(request),
        metadata={
            "slug": conn.slug,
            "is_active": conn.is_active,
            "secret_updated": bool(payload.secret) or payload.clear_secret,
            "config": conn.config_json,
        },
    )
    return _serialize_connection(conn)


@router.delete("/connections/{connection_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_connection(
    connection_id: int,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> Response:
    deleted = delete_external_connection(db, connection_id)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="connection.delete",
        resource_type="external_connection",
        resource_id=str(connection_id),
        summary=f"Conexão externa '{deleted.name}' ({deleted.slug}) removida.",
        ip_address=client_ip_from_request(request),
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/connections/{connection_id}/test", response_model=ExternalConnectionTestResponse)
async def test_connection(
    connection_id: int,
    request: Request,
    payload: ExternalConnectionTestRequest | None = None,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> ExternalConnectionTestResponse:
    result = await test_external_connection(
        db,
        connection_id,
        override_config=payload.config if payload else None,
        override_secret=payload.secret if payload else None,
    )
    conn = db.get(ExternalConnection, connection_id)
    if not result["ok"] and conn is not None:
        source = "pi_web_api" if conn.connection_type == "pi_web_api" else ("sip_oracle" if conn.slug == "sip_oracle" else "connection_test")
        record_system_error(
            source=source,
            severity="error",
            code="CONNECTION_TEST_FAILED",
            message=f"Teste de conexão '{conn.name}' falhou: {result['message']}",
            request_path=request.url.path,
            request_method=request.method,
            actor_username=actor.username,
        )
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="connection.test",
        resource_type="external_connection",
        resource_id=str(connection_id),
        summary=f"Teste de conexão '{conn.name if conn else connection_id}': {'OK' if result['ok'] else 'FALHA'} ({result['duration_ms']}ms).",
        ip_address=client_ip_from_request(request),
        metadata={"ok": result["ok"], "duration_ms": result["duration_ms"], "status": result["status"]},
    )
    return ExternalConnectionTestResponse(**result)


@router.get("/policy", response_model=QueryPolicyPublic)
def read_policy(db: Session = Depends(get_db_session)) -> QueryPolicyPublic:
    return QueryPolicyPublic(**get_query_policy(db))


@router.put("/policy", response_model=QueryPolicyPublic)
def save_policy(
    payload: QueryPolicyUpdate,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> QueryPolicyPublic:
    updated = update_query_policy(db, payload.model_dump(), actor.username)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="policy.update",
        resource_type="system_setting",
        resource_id="query_policy",
        summary="Política de consultas e limites em runtime atualizada.",
        ip_address=client_ip_from_request(request),
        metadata=payload.model_dump(),
    )
    return QueryPolicyPublic(**updated)


@router.get("/sessions", response_model=list[UserSessionPublic])
def list_sessions(
    request: Request,
    include_revoked: bool = Query(default=False),
    search: str | None = Query(default=None, max_length=100),
    limit: int = Query(default=100, ge=1, le=500),
    db: Session = Depends(get_db_session),
) -> list[UserSessionPublic]:
    now = datetime.now(timezone.utc)
    stmt = select(UserSession, User.role).outerjoin(User, User.id == UserSession.user_id)
    if not include_revoked:
        stmt = stmt.where(UserSession.revoked_at.is_(None), UserSession.expires_at > now)
    if search and search.strip():
        pattern = f"%{search.strip()}%"
        stmt = stmt.where(or_(UserSession.username.ilike(pattern), UserSession.ip_address.ilike(pattern)))
    stmt = stmt.order_by(UserSession.last_seen_at.desc(), UserSession.id.desc()).limit(limit)

    current_jti = getattr(request.state, "session_jti", None)
    items: list[UserSessionPublic] = []
    for row, role in db.execute(stmt).all():
        expires_utc = _as_utc(row.expires_at)
        is_active = row.revoked_at is None and expires_utc > now
        role_val = role.value if hasattr(role, "value") else (str(role) if role else None)
        items.append(
            UserSessionPublic(
                id=row.id,
                user_id=row.user_id,
                username=row.username,
                role=role_val,
                ip_address=row.ip_address,
                user_agent=row.user_agent,
                created_at=_as_utc(row.created_at),
                last_seen_at=_as_utc(row.last_seen_at),
                expires_at=expires_utc,
                revoked_at=_as_utc(row.revoked_at) if row.revoked_at else None,
                revoked_by=row.revoked_by,
                is_active=is_active,
                is_current=bool(current_jti and row.jti == current_jti),
            )
        )
    return items


@router.post("/sessions/{session_id}/revoke", response_model=UserSessionPublic)
def revoke_session(
    session_id: int,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> UserSessionPublic:
    row = revoke_session_by_id(db, session_id, actor.username)
    user = db.get(User, row.user_id)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="session.revoke",
        resource_type="user_session",
        resource_id=str(row.id),
        summary=f"Sessão #{row.id} de '{row.username}' encerrada manualmente.",
        ip_address=client_ip_from_request(request),
        metadata={"target_username": row.username, "target_ip": row.ip_address},
    )
    current_jti = getattr(request.state, "session_jti", None)
    return UserSessionPublic(
        id=row.id,
        user_id=row.user_id,
        username=row.username,
        role=user.role.value if user else None,
        ip_address=row.ip_address,
        user_agent=row.user_agent,
        created_at=_as_utc(row.created_at),
        last_seen_at=_as_utc(row.last_seen_at),
        expires_at=_as_utc(row.expires_at),
        revoked_at=_as_utc(row.revoked_at) if row.revoked_at else None,
        revoked_by=row.revoked_by,
        is_active=False,
        is_current=bool(current_jti and row.jti == current_jti),
    )


@router.post("/sessions/revoke-user/{user_id}")
def revoke_user_sessions_endpoint(
    user_id: str,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> dict[str, int]:
    count = revoke_all_user_sessions(db, user_id, actor.username, bump_auth_version=True)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="session.revoke_all",
        resource_type="user",
        resource_id=user_id,
        summary=f"Todas as sessões ({count}) do usuário '{user_id}' foram encerradas.",
        ip_address=client_ip_from_request(request),
    )
    return {"revoked": count}


@router.get("/audit", response_model=AuditLogPage)
def list_audit_logs(
    action: str | None = Query(default=None, max_length=64),
    resource_type: str | None = Query(default=None, max_length=64),
    actor_username: str | None = Query(default=None, max_length=64),
    search: str | None = Query(default=None, max_length=120),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db_session),
) -> AuditLogPage:
    stmt = select(AuditLog)
    count_stmt = select(func.count()).select_from(AuditLog)

    if action and action.strip():
        stmt = stmt.where(AuditLog.action == action.strip())
        count_stmt = count_stmt.where(AuditLog.action == action.strip())
    if resource_type and resource_type.strip():
        stmt = stmt.where(AuditLog.resource_type == resource_type.strip())
        count_stmt = count_stmt.where(AuditLog.resource_type == resource_type.strip())
    if actor_username and actor_username.strip():
        pat = f"%{actor_username.strip()}%"
        stmt = stmt.where(AuditLog.actor_username.ilike(pat))
        count_stmt = count_stmt.where(AuditLog.actor_username.ilike(pat))
    if search and search.strip():
        pat = f"%{search.strip()}%"
        cond = or_(
            AuditLog.summary.ilike(pat),
            AuditLog.actor_username.ilike(pat),
            AuditLog.action.ilike(pat),
            AuditLog.resource_id.ilike(pat),
        )
        stmt = stmt.where(cond)
        count_stmt = count_stmt.where(cond)

    total = int(db.scalar(count_stmt) or 0)
    rows = list(db.scalars(stmt.order_by(AuditLog.created_at.desc(), AuditLog.id.desc()).offset(offset).limit(limit)))
    return AuditLogPage(
        items=[AuditLogPublic.model_validate(item) for item in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/errors", response_model=SystemErrorPage)
def list_system_errors(
    resolved: str = Query(default="open", pattern="^(open|resolved|all)$"),
    source: str | None = Query(default=None, max_length=64),
    search: str | None = Query(default=None, max_length=120),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db_session),
) -> SystemErrorPage:
    stmt = select(SystemErrorLog)
    count_stmt = select(func.count()).select_from(SystemErrorLog)

    if resolved == "open":
        stmt = stmt.where(SystemErrorLog.resolved.is_(False))
        count_stmt = count_stmt.where(SystemErrorLog.resolved.is_(False))
    elif resolved == "resolved":
        stmt = stmt.where(SystemErrorLog.resolved.is_(True))
        count_stmt = count_stmt.where(SystemErrorLog.resolved.is_(True))

    if source and source.strip():
        stmt = stmt.where(SystemErrorLog.source == source.strip())
        count_stmt = count_stmt.where(SystemErrorLog.source == source.strip())

    if search and search.strip():
        pat = f"%{search.strip()}%"
        cond = or_(
            SystemErrorLog.message.ilike(pat),
            SystemErrorLog.code.ilike(pat),
            SystemErrorLog.request_path.ilike(pat),
            SystemErrorLog.actor_username.ilike(pat),
        )
        stmt = stmt.where(cond)
        count_stmt = count_stmt.where(cond)

    total = int(db.scalar(count_stmt) or 0)
    unresolved_count = int(
        db.scalar(select(func.count()).select_from(SystemErrorLog).where(SystemErrorLog.resolved.is_(False))) or 0
    )
    rows = list(
        db.scalars(
            stmt.order_by(SystemErrorLog.created_at.desc(), SystemErrorLog.id.desc()).offset(offset).limit(limit)
        )
    )
    return SystemErrorPage(
        items=[SystemErrorPublic.model_validate(item) for item in rows],
        total=total,
        unresolved_count=unresolved_count,
        limit=limit,
        offset=offset,
    )


@router.post("/errors/{error_id}/resolve", response_model=SystemErrorPublic)
def resolve_error(
    error_id: int,
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> SystemErrorPublic:
    row = resolve_system_error(db, error_id, actor.username)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="error.resolve",
        resource_type="system_error",
        resource_id=str(error_id),
        summary=f"Erro #{error_id} marcado como resolvido.",
        ip_address=client_ip_from_request(request),
    )
    return SystemErrorPublic.model_validate(row)


@router.post("/errors/resolve-all")
def resolve_all_errors(
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> dict[str, int]:
    count = resolve_all_system_errors(db, actor.username)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="error.resolve_all",
        resource_type="system_error",
        summary=f"{count} erro(s) marcados como resolvidos.",
        ip_address=client_ip_from_request(request),
    )
    return {"resolved": count}


@router.delete("/errors/resolved")
def delete_resolved_errors(
    request: Request,
    db: Session = Depends(get_db_session),
    actor: User = Depends(require_superadmin),
) -> dict[str, int]:
    deleted = clear_resolved_system_errors(db)
    record_audit(
        db,
        actor_username=actor.username,
        actor_user_id=actor.id,
        action="error.clear_resolved",
        resource_type="system_error",
        summary=f"{deleted} erro(s) resolvidos removidos do histórico.",
        ip_address=client_ip_from_request(request),
    )
    return {"deleted": deleted}
