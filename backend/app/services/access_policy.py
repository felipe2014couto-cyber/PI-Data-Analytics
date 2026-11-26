"""Role capabilities and request-local equipment scope."""
from sqlalchemy import event
from sqlalchemy.orm import Session, with_loader_criteria
from app.core.exceptions import AuthorizationError
from app.models.user import UserRole

MANAGERS = {UserRole.ADMIN, UserRole.SUPERADMIN}
OPERATORS = {UserRole.OPERATOR, UserRole.USER}


def is_operator(user):
    return user.role in OPERATORS


def equipment_ids(user):
    return set(user.equipment_ids or []) if is_operator(user) else None


def assert_equipment(user, equipment_id):
    allowed = equipment_ids(user)
    if allowed is not None and equipment_id not in allowed:
        raise AuthorizationError("Equipamento não liberado para este usuário.")


@event.listens_for(Session, "do_orm_execute")
def filter_equipment_scope(state):
    allowed = state.session.info.get("allowed_equipment_ids")
    if not state.is_select or allowed is None or state.execution_options.get("skip_equipment_scope"):
        return
    from app.models import Equipment, Section, PiTag, CepVariable, SipSource, SipDatabaseTag
    statement = state.statement.options(with_loader_criteria(Equipment, Equipment.id.in_(allowed), include_aliases=True))
    for model in (Section, PiTag, CepVariable, SipSource, SipDatabaseTag):
        statement = statement.options(with_loader_criteria(model, model.equipment_id.in_(allowed), include_aliases=True))
    state.statement = statement
