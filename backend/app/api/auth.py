import logging

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy.orm import Session

from app.api.deps import get_authenticated_user, get_db_session, validate_csrf
from app.core.config import settings
from app.core.exceptions import AuthenticationError
from app.core.security import create_access_token_with_meta, create_csrf_token, decode_access_token
from app.models.user import User
from app.schemas.auth import ChangePasswordRequest, LoginRequest, UserPublic
from app.services.admin_ops_service import (
    client_ip_from_request,
    record_audit,
    register_user_session,
    revoke_all_user_sessions,
    revoke_session_by_jti,
)
from app.services.user_service import UserService

router = APIRouter(prefix="/auth", tags=["auth"])
logger = logging.getLogger("pi_analytics_data.auth")


def _set_cookies(response: Response, token: str, csrf: str) -> None:
    response.set_cookie(settings.auth_cookie_name, token, httponly=True, secure=settings.auth_cookie_secure, samesite="lax", path="/api", max_age=settings.auth_jwt_expire_minutes * 60)
    # The SPA reads this non-secret double-submit token from its own routes.
    response.set_cookie(settings.auth_csrf_cookie_name, csrf, httponly=False, secure=settings.auth_cookie_secure, samesite="lax", path="/", max_age=settings.auth_jwt_expire_minutes * 60)


@router.post("/login", response_model=UserPublic)
def login(payload: LoginRequest, request: Request, response: Response, db: Session = Depends(get_db_session)):
    ip = client_ip_from_request(request)
    try:
        user = UserService(db).authenticate(payload.username, payload.password)
    except AuthenticationError:
        record_audit(
            db,
            actor_username=(payload.username or "desconhecido").strip()[:64] or "desconhecido",
            action="auth.login_failed",
            resource_type="auth",
            summary=f"Tentativa de login inválida para '{payload.username.strip()}'.",
            ip_address=ip,
        )
        raise
    token, jti, expires_at = create_access_token_with_meta(user.id, user.auth_version)
    register_user_session(db, user, jti, expires_at, request)
    record_audit(
        db,
        actor_username=user.username,
        actor_user_id=user.id,
        action="auth.login",
        resource_type="session",
        resource_id=jti,
        summary=f"Login efetuado por {user.username}.",
        ip_address=ip,
    )
    _set_cookies(response, token, create_csrf_token())
    logger.info("auth_login_success user_id=%s", user.id)
    return user


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(request: Request, response: Response, db: Session = Depends(get_db_session)):
    token = request.cookies.get(settings.auth_cookie_name)
    if token:
        try:
            claims = decode_access_token(token)
            jti = claims.get("jti")
            user_id = claims.get("sub")
            user = db.get(User, user_id) if user_id else None
            actor = user.username if user else str(user_id or "sistema")
            revoke_session_by_jti(db, jti, actor)
            record_audit(
                db,
                actor_username=actor,
                actor_user_id=user.id if user else None,
                action="auth.logout",
                resource_type="session",
                resource_id=jti,
                summary=f"Logout efetuado por {actor}.",
                ip_address=client_ip_from_request(request),
            )
        except Exception:
            pass
    response.delete_cookie(settings.auth_cookie_name, path="/api"); response.delete_cookie(settings.auth_csrf_cookie_name, path="/")


@router.get("/me", response_model=UserPublic)
def me(user: User = Depends(get_authenticated_user)): return user


@router.put("/change-password", response_model=UserPublic, dependencies=[Depends(validate_csrf)])
def change_password(payload: ChangePasswordRequest, request: Request, response: Response, user: User = Depends(get_authenticated_user), db: Session = Depends(get_db_session)):
    UserService(db).change_password(user, payload.current_password, payload.new_password)
    revoke_all_user_sessions(db, user.id, user.username, bump_auth_version=False)
    token, jti, expires_at = create_access_token_with_meta(user.id, user.auth_version)
    register_user_session(db, user, jti, expires_at, request)
    record_audit(
        db,
        actor_username=user.username,
        actor_user_id=user.id,
        action="auth.change_password",
        resource_type="user",
        resource_id=user.id,
        summary=f"Usuário {user.username} alterou a própria senha.",
        ip_address=client_ip_from_request(request),
    )
    _set_cookies(response, token, create_csrf_token())
    return user
