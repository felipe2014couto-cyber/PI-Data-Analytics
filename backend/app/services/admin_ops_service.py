"""Service helpers for user sessions, audit logs, and centralized error tracking."""
from __future__ import annotations

from datetime import datetime, timezone
import logging

from fastapi import Request
from sqlalchemy import delete, inspect, select, update
from sqlalchemy.orm import Session

from app.core.exceptions import NotFoundError
from app.core.secrets import sanitize_dict, sanitize_error_text
from app.database.session import SessionLocal, is_database_readonly, is_readonly_db_error
from app.models.admin_ops import AuditLog, SystemErrorLog, UserSession
from app.models.user import User

logger = logging.getLogger("pi_analytics_data.admin_ops")


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _has_table(db: Session, name: str) -> bool:
    try:
        return inspect(db.get_bind()).has_table(name)
    except Exception:
        return False


def client_ip_from_request(request: Request | None) -> str | None:
    if request is None:
        return None
    forwarded = request.headers.get("x-forwarded-for", "").strip()
    if forwarded:
        return forwarded.split(",")[0].strip()[:64] or None
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return None


def register_user_session(
    db: Session,
    user: User,
    jti: str,
    expires_at: datetime,
    request: Request | None = None,
) -> UserSession | None:
    if is_database_readonly() or not _has_table(db, "user_sessions"):
        return None
    now = _now_utc()
    user_agent = request.headers.get("user-agent", "").strip()[:256] if request else None
    row = UserSession(
        jti=jti,
        user_id=user.id,
        username=user.username,
        ip_address=client_ip_from_request(request),
        user_agent=user_agent or None,
        created_at=now,
        last_seen_at=now,
        expires_at=_as_utc(expires_at),
    )
    try:
        db.add(row)
        db.commit()
        db.refresh(row)
        return row
    except Exception as exc:
        if is_readonly_db_error(exc):
            db.rollback()
            return None
        raise


def revoke_session_by_jti(db: Session, jti: str | None, actor_username: str | None = None) -> None:
    if not jti or is_database_readonly() or not _has_table(db, "user_sessions"):
        return
    row = db.scalar(select(UserSession).where(UserSession.jti == jti))
    if row is None or row.revoked_at is not None:
        return
    row.revoked_at = _now_utc()
    row.revoked_by = actor_username or row.username
    try:
        db.commit()
    except Exception as exc:
        if is_readonly_db_error(exc):
            db.rollback()
            return
        raise


def revoke_session_by_id(db: Session, session_id: int, actor_username: str) -> UserSession:
    row = db.get(UserSession, session_id)
    if row is None:
        raise NotFoundError("Sessão não encontrada.")
    if row.revoked_at is None:
        row.revoked_at = _now_utc()
        row.revoked_by = actor_username
        db.commit()
        db.refresh(row)
    return row


def revoke_all_user_sessions(
    db: Session,
    user_id: str,
    actor_username: str,
    *,
    bump_auth_version: bool = True,
    exclude_jti: str | None = None,
) -> int:
    if not _has_table(db, "user_sessions"):
        return 0
    now = _now_utc()
    stmt = (
        update(UserSession)
        .where(UserSession.user_id == user_id, UserSession.revoked_at.is_(None))
        .values(revoked_at=now, revoked_by=actor_username)
    )
    if exclude_jti:
        stmt = stmt.where(UserSession.jti != exclude_jti)
    result = db.execute(stmt)
    if bump_auth_version:
        user = db.get(User, user_id)
        if user is not None:
            user.auth_version += 1
    db.commit()
    return int(result.rowcount or 0)


def record_audit(
    db: Session | None,
    *,
    actor_username: str,
    action: str,
    resource_type: str,
    summary: str,
    actor_user_id: str | None = None,
    resource_id: str | None = None,
    ip_address: str | None = None,
    metadata: dict | None = None,
) -> None:
    """Append an audit log entry safely without breaking caller workflows."""
    own_session = db is None
    session = db or SessionLocal()
    try:
        if not _has_table(session, "audit_logs"):
            return
        entry = AuditLog(
            created_at=_now_utc(),
            actor_user_id=actor_user_id,
            actor_username=(actor_username or "sistema")[:64],
            action=action[:64],
            resource_type=resource_type[:64],
            resource_id=str(resource_id)[:128] if resource_id is not None else None,
            summary=sanitize_error_text(summary, max_length=512),
            ip_address=ip_address[:64] if ip_address else None,
            metadata_json=sanitize_dict(metadata) if metadata is not None else None,
        )
        session.add(entry)
        session.commit()
    except Exception:
        logger.debug("record_audit_failed", exc_info=True)
        try:
            session.rollback()
        except Exception:
            pass
    finally:
        if own_session:
            session.close()


def record_system_error(
    *,
    source: str,
    message: str,
    severity: str = "error",
    code: str | None = None,
    details: str | None = None,
    request_path: str | None = None,
    request_method: str | None = None,
    actor_username: str | None = None,
) -> None:
    """Persist an operational error in an isolated DB session without ever raising."""
    session = SessionLocal()
    try:
        if not _has_table(session, "system_error_logs"):
            return
        entry = SystemErrorLog(
            created_at=_now_utc(),
            source=(source or "api")[:64],
            severity=(severity or "error")[:16],
            code=code[:64] if code else None,
            message=sanitize_error_text(message, max_length=1000) or "Erro operacional.",
            details=sanitize_error_text(details, max_length=4000) or None,
            request_path=request_path[:256] if request_path else None,
            request_method=request_method[:16] if request_method else None,
            actor_username=actor_username[:64] if actor_username else None,
            resolved=False,
        )
        session.add(entry)
        session.commit()
    except Exception:
        logger.debug("record_system_error_failed", exc_info=True)
        try:
            session.rollback()
        except Exception:
            pass
    finally:
        session.close()


def resolve_system_error(db: Session, error_id: int, actor_username: str) -> SystemErrorLog:
    row = db.get(SystemErrorLog, error_id)
    if row is None:
        raise NotFoundError("Registro de erro não encontrado.")
    row.resolved = True
    row.resolved_at = _now_utc()
    row.resolved_by = actor_username
    db.commit()
    db.refresh(row)
    return row


def resolve_all_system_errors(db: Session, actor_username: str) -> int:
    now = _now_utc()
    result = db.execute(
        update(SystemErrorLog)
        .where(SystemErrorLog.resolved.is_(False))
        .values(resolved=True, resolved_at=now, resolved_by=actor_username)
    )
    db.commit()
    return int(result.rowcount or 0)


def clear_resolved_system_errors(db: Session) -> int:
    result = db.execute(delete(SystemErrorLog).where(SystemErrorLog.resolved.is_(True)))
    db.commit()
    return int(result.rowcount or 0)
