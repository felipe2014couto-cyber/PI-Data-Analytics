from fastapi import APIRouter, Depends, Request, status
from sqlalchemy.orm import Session
from app.api.deps import get_db_session, require_admin, validate_csrf
from app.models.user import User
from app.schemas.auth import ResetPasswordRequest, UserCreate, UserPublic, UserUpdate
from app.services.admin_ops_service import client_ip_from_request, record_audit
from app.services.user_service import UserService

router = APIRouter(prefix="/admin/users", tags=["admin-users"], dependencies=[Depends(require_admin), Depends(validate_csrf)])

def service(db: Session = Depends(get_db_session), actor: User = Depends(require_admin)):
    return UserService(db, actor)

@router.get("", response_model=list[UserPublic])
def list_users(svc: UserService = Depends(service)): return svc.list()

@router.post("", response_model=UserPublic, status_code=status.HTTP_201_CREATED)
def create_user(payload: UserCreate, request: Request, svc: UserService = Depends(service)):
    created = svc.create(payload)
    record_audit(
        svc.db,
        actor_username=svc.actor.username if svc.actor else "sistema",
        actor_user_id=svc.actor.id if svc.actor else None,
        action="user.create",
        resource_type="user",
        resource_id=created.id,
        summary=f"Usuário '{created.username}' criado com perfil {created.role.value}.",
        ip_address=client_ip_from_request(request),
        metadata={"role": created.role.value, "equipment_ids": created.equipment_ids},
    )
    return created

@router.get("/{user_id}", response_model=UserPublic)
def get_user(user_id: str, svc: UserService = Depends(service)): return svc.get(user_id)

@router.put("/{user_id}", response_model=UserPublic)
def update_user(user_id: str, payload: UserUpdate, request: Request, svc: UserService = Depends(service)):
    updated = svc.update(user_id, payload)
    record_audit(
        svc.db,
        actor_username=svc.actor.username if svc.actor else "sistema",
        actor_user_id=svc.actor.id if svc.actor else None,
        action="user.update",
        resource_type="user",
        resource_id=updated.id,
        summary=f"Usuário '{updated.username}' atualizado (perfil={updated.role.value}, ativo={updated.is_active}).",
        ip_address=client_ip_from_request(request),
        metadata={"role": updated.role.value, "is_active": updated.is_active, "equipment_ids": updated.equipment_ids},
    )
    return updated

@router.post("/{user_id}/reset-password", response_model=UserPublic)
def reset_password(user_id: str, payload: ResetPasswordRequest, request: Request, svc: UserService = Depends(service)):
    updated = svc.reset_password(user_id, payload.new_password)
    record_audit(
        svc.db,
        actor_username=svc.actor.username if svc.actor else "sistema",
        actor_user_id=svc.actor.id if svc.actor else None,
        action="user.reset_password",
        resource_type="user",
        resource_id=updated.id,
        summary=f"Senha do usuário '{updated.username}' redefinida pelo administrador.",
        ip_address=client_ip_from_request(request),
    )
    return updated

@router.post("/{user_id}/activate", response_model=UserPublic)
def activate(user_id: str, request: Request, svc: UserService = Depends(service)):
    updated = svc.update(user_id, UserUpdate(is_active=True))
    record_audit(
        svc.db,
        actor_username=svc.actor.username if svc.actor else "sistema",
        actor_user_id=svc.actor.id if svc.actor else None,
        action="user.activate",
        resource_type="user",
        resource_id=updated.id,
        summary=f"Usuário '{updated.username}' ativado.",
        ip_address=client_ip_from_request(request),
    )
    return updated

@router.post("/{user_id}/deactivate", response_model=UserPublic)
def deactivate(user_id: str, request: Request, svc: UserService = Depends(service)):
    updated = svc.update(user_id, UserUpdate(is_active=False))
    record_audit(
        svc.db,
        actor_username=svc.actor.username if svc.actor else "sistema",
        actor_user_id=svc.actor.id if svc.actor else None,
        action="user.deactivate",
        resource_type="user",
        resource_id=updated.id,
        summary=f"Usuário '{updated.username}' desativado.",
        ip_address=client_ip_from_request(request),
    )
    return updated
