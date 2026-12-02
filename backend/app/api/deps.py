"""API dependencies."""
from typing import Generator, Optional

from datetime import datetime, timezone
import hmac
from fastapi import Depends, Request
import jwt
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.database.session import SessionLocal
from app.integrations.pi.manager import (
    PiDataProvider,
    get_pi_data_provider,
)
from app.services.database_time_series_service import DatabaseTimeSeriesService
from app.services.pi_long_range_service import PiLongRangeService
from app.services.pi_norm_limits_service import PiNormLimitsService
from app.services.pi_service import PiService
from app.services.query_registry import QueryRegistry, get_query_registry
from app.core.config import settings
from app.core.exceptions import AuthenticationError, AuthorizationError, PasswordChangeRequiredError
from app.core.security import decode_access_token
from app.models.admin_ops import UserSession
from app.models.user import User, UserRole


def get_db_session() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def get_pi_provider() -> Optional[PiDataProvider]:
    return get_pi_data_provider()


def get_pi_service(
    db: Session = Depends(get_db_session),
    provider: Optional[PiDataProvider] = Depends(get_pi_provider),
) -> PiService:
    return PiService(db, provider=provider)


def get_long_range_service(
    db: Session = Depends(get_db_session),
    provider: Optional[PiDataProvider] = Depends(get_pi_provider),
) -> PiLongRangeService:
    return PiLongRangeService(db, provider=provider)


def get_norm_limits_service(
) -> PiNormLimitsService:
    return PiNormLimitsService(session_factory=SessionLocal)


def get_db_time_series_service(
    db: Session = Depends(get_db_session),
) -> DatabaseTimeSeriesService:
    return DatabaseTimeSeriesService(db)


def get_query_registry_dep() -> QueryRegistry:
    return get_query_registry()


DbSession = Depends(get_db_session)


def get_authenticated_user(request: Request) -> User:
    token = request.cookies.get(settings.auth_cookie_name)
    if not token: raise AuthenticationError()
    try: claims = decode_access_token(token)
    except (jwt.PyJWTError, ValueError): raise AuthenticationError()
    user_id = claims.get("sub")
    jti = claims.get("jti")
    with SessionLocal() as session:
        user = session.get(User, user_id)
        if not user or not user.is_active or user.auth_version != claims.get("auth_version"): raise AuthenticationError()
        if jti:
            try:
                session_row = session.scalar(select(UserSession).where(UserSession.jti == jti))
            except SQLAlchemyError:
                session_row = None
                session.rollback()
            if session_row is not None:
                if session_row.revoked_at is not None:
                    raise AuthenticationError("Sessão encerrada.")
                now = datetime.now(timezone.utc)
                last_seen = session_row.last_seen_at
                if last_seen.tzinfo is None:
                    last_seen = last_seen.replace(tzinfo=timezone.utc)
                if (now - last_seen).total_seconds() >= 60:
                    try:
                        session_row.last_seen_at = now
                        session.commit()
                    except SQLAlchemyError:
                        session.rollback()
        request.state.session_jti = jti
        request.state.username = user.username
        session.expunge(user)
        return user


def get_current_user(user: User = Depends(get_authenticated_user)) -> User:
    if user.must_change_password: raise PasswordChangeRequiredError()
    return user


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role not in (UserRole.ADMIN, UserRole.SUPERADMIN): raise AuthorizationError()
    return user


def require_superadmin(user: User = Depends(get_current_user)) -> User:
    if user.role != UserRole.SUPERADMIN: raise AuthorizationError()
    return user


def validate_csrf(request: Request) -> None:
    if request.method in {"GET", "HEAD", "OPTIONS"}: return
    cookie = request.cookies.get(settings.auth_csrf_cookie_name, "")
    header = request.headers.get("X-CSRF-Token", "")
    if not cookie or not header or not hmac.compare_digest(cookie, header): raise AuthorizationError("Token CSRF invalido.")
