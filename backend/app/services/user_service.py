"""Local user lifecycle, role hierarchy and equipment grants."""
from datetime import datetime, timezone
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.exceptions import AuthenticationError, AuthorizationError, ConflictError, NotFoundError, ValidationError
from app.core.security import hash_password, verify_password
from app.models.user import User, UserRole
from app.models.equipment import Equipment
from app.schemas.auth import UserCreate, UserUpdate
from app.services.access_policy import OPERATORS


def normalized_username(username: str) -> str:
    return username.strip().casefold()


class UserService:
    def __init__(self, db: Session, actor: User | None = None):
        self.db, self.actor = db, actor

    def _commit(self) -> None:
        try: self.db.commit()
        except IntegrityError as exc:
            self.db.rollback()
            raise ConflictError("Nome de usuário já existe.") from exc

    def _manage(self, user: User | None = None, role=None):
        if self.actor is None: return  # Trusted bootstrap/internal calls only.
        if self.actor.role == UserRole.SUPERADMIN: return
        if self.actor.role != UserRole.ADMIN or (user is not None and user.role not in OPERATORS) or (role is not None and UserRole(role) not in OPERATORS):
            raise AuthorizationError("Administradores podem gerenciar apenas Operadores.")

    def _equipment(self, values):
        ids = sorted(set(values or []))
        found = set(self.db.scalars(select(Equipment.id).where(Equipment.id.in_(ids))))
        if any(item <= 0 for item in ids) or found != set(ids):
            raise ValidationError("A seleção contém equipamentos inexistentes.")
        return ids

    def get(self, user_id: str) -> User:
        user = self.db.get(User, user_id)
        if not user: raise NotFoundError("Usuário não encontrado.")
        self._manage(user)
        return user

    def list(self) -> list[User]:
        query = select(User)
        if self.actor is not None and self.actor.role != UserRole.SUPERADMIN:
            self._manage()
            query = query.where(User.role.in_(OPERATORS))
        return list(self.db.scalars(query.order_by(User.normalized_username, User.id)))

    def create(self, payload: UserCreate) -> User:
        self._manage(role=payload.role)
        role = UserRole(payload.role)
        grants = self._equipment(payload.equipment_ids) if role in OPERATORS else []
        user = User(username=payload.username.strip(), normalized_username=normalized_username(payload.username), password_hash=hash_password(payload.password), role=role, equipment_ids=grants, is_active=payload.is_active, auth_version=1, must_change_password=True)
        self.db.add(user); self._commit(); self.db.refresh(user); return user

    def create_first_admin(self, username: str, password: str) -> User:
        if self.db.scalar(select(func.count()).select_from(User).where(User.role == UserRole.SUPERADMIN)):
            raise ConflictError("Um Superadmin já foi cadastrado.")
        return self.create(UserCreate(username=username, password=password, role="superadmin", is_active=True))

    def authenticate(self, username: str, password: str) -> User:
        user = self.db.scalar(select(User).where(User.normalized_username == normalized_username(username)))
        if not user or not user.is_active or not verify_password(password, user.password_hash):
            raise AuthenticationError("Credenciais inválidas.")
        user.last_login_at = datetime.now(timezone.utc).replace(tzinfo=None); self._commit(); self.db.refresh(user); return user

    def update(self, user_id: str, payload: UserUpdate) -> User:
        user = self.get(user_id)
        self._manage(user, payload.role)
        removing_last = user.role == UserRole.SUPERADMIN and user.is_active and ((payload.role is not None and payload.role != "superadmin") or payload.is_active is False)
        if removing_last:
            roots = list(self.db.scalars(select(User.id).where(User.role == UserRole.SUPERADMIN, User.is_active.is_(True)).order_by(User.id).with_for_update()))
            if len(roots) <= 1: raise ConflictError("O último Superadmin ativo não pode ser alterado.")
        security_changed = False
        if payload.username is not None:
            user.username = payload.username.strip(); user.normalized_username = normalized_username(payload.username)
        if payload.role is not None and user.role != UserRole(payload.role):
            user.role = UserRole(payload.role); security_changed = True
            if user.role not in OPERATORS: user.equipment_ids = []
        if payload.equipment_ids is not None:
            if user.role not in OPERATORS: raise ValidationError("Somente Operadores recebem liberação por equipamento.")
            grants = self._equipment(payload.equipment_ids)
            if grants != sorted(user.equipment_ids or []): user.equipment_ids = grants; security_changed = True
        if payload.is_active is not None and user.is_active != payload.is_active: user.is_active = payload.is_active; security_changed = True
        if security_changed: user.auth_version += 1
        self._commit(); self.db.refresh(user); return user

    def change_password(self, user: User, current_password: str, new_password: str) -> None:
        if not verify_password(current_password, user.password_hash): raise AuthenticationError("Senha atual inválida.")
        db_user = self.get(user.id)
        db_user.password_hash = hash_password(new_password)
        db_user.must_change_password = False
        db_user.auth_version += 1
        self._commit(); self.db.refresh(db_user)
        user.password_hash = db_user.password_hash
        user.must_change_password = False
        user.auth_version = db_user.auth_version

    def reset_password(self, user_id: str, new_password: str) -> User:
        user = self.get(user_id)
        user.password_hash = hash_password(new_password); user.must_change_password = True; user.auth_version += 1
        self._commit(); self.db.refresh(user); return user
