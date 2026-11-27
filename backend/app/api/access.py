"""Enforce route capabilities and validate equipment references before execution."""
import json
from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session
from app.api.deps import get_current_user, get_db_session, get_query_registry_dep
from app.core.exceptions import AuthorizationError
from app.models import Section, PiTag, CepVariable, SipSource, SipDatabaseTag, CepQueryOperation
from app.models.user import User, UserRole
from app.services.query_registry import QueryRegistry, query_owner
from app.services.access_policy import assert_equipment, equipment_ids


def _ids(value):
    if value is None or value == "": return []
    if isinstance(value, list): return [item for part in value for item in _ids(part)]
    if isinstance(value, str) and "," in value: return [item for part in value.split(",") for item in _ids(part)]
    try: return [int(value)]
    except (TypeError, ValueError): return []  # The endpoint schema rejects malformed IDs.


def _references(value):
    if isinstance(value, list):
        for item in value: yield from _references(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            if key in {"equipment_id", "equipmentId", "section_id", "sectionId", "tag_id", "tagId", "pi_tag_id", "tag_ids", "tagIds", "variable_ids", "variable_id", "um_tag_id", "source_id"}:
                yield key, _ids(item)
            elif key in {"analysis_filters", "analysisFilters"}:
                for part in item if isinstance(item, list) else [item]:
                    try: yield from _references(json.loads(part) if isinstance(part, str) else part)
                    except ValueError: pass
            else: yield from _references(item)


async def enforce_access(request: Request, user: User = Depends(get_current_user), db: Session = Depends(get_db_session), registry: QueryRegistry = Depends(get_query_registry_dep)):
    db.info.pop("allowed_equipment_ids", None)
    request.state.user = user
    query_owner.set(user.id)
    path = request.url.path.removeprefix("/api")
    if user.role == UserRole.SUPERADMIN: return
    if user.role == UserRole.ADMIN:
        allowed = ("/equipments", "/sections", "/variable-types", "/classification-tags", "/pi-tags", "/sip", "/pi/health", "/cep/panel")
        if not any(path == prefix or path.startswith(prefix + "/") for prefix in allowed):
            raise AuthorizationError("Este perfil não possui acesso a esta área.")
        return
    # Operators may read selectors used by analysis, but cannot change catalogs.
    catalogs = ("/equipments", "/sections", "/variable-types", "/classification-tags", "/pi-tags", "/sip/sources", "/sip/database-tags")
    analysis = ("/cep/analyze", "/cep/panel", "/time-series", "/production-analysis", "/visual-configurations")
    if path.startswith("/cep/panel/") and request.method != "GET":
        raise AuthorizationError()
    catalog = any(path == prefix or path.startswith(prefix + "/") for prefix in catalogs)
    if not (any(path == prefix or path.startswith(prefix + "/") for prefix in analysis) or (catalog and request.method == "GET")):
        raise AuthorizationError()
    if path.startswith('/pi-tags/') and not path.split('/')[2].isdigit():
        raise AuthorizationError()
    references = dict(request.path_params)
    for key in request.query_params:
        references[key] = request.query_params.getlist(key)
    # List-valued query IDs such as tag_ids=1,2 are validated just like JSON bodies.
    items = list(_references(references))
    if request.method in ('POST', 'PUT', 'PATCH') and 'application/json' in request.headers.get('content-type', ''):
        try: items += list(_references(await request.json()))
        except ValueError: pass
    for key, ids in items:
        if path.startswith('/classification-tags') and key == 'tag_id': continue
        if key in ('equipment_id', 'equipmentId'):
            for value in ids: assert_equipment(user, value)
            continue
        model = Section if key in ('section_id', 'sectionId') else CepVariable if key in ('variable_id', 'variable_ids') else SipSource if key == 'source_id' else PiTag
        if path.startswith('/sip/database-tags/') and key == 'tag_id': model = SipDatabaseTag
        for value in ids:
            resolved_model = SipSource if model is PiTag and value < 0 else model
            if key == "variable_id" and value < 0 and path.startswith("/cep/analyze/"):
                resolved_model = PiTag
            found = db.scalar(select(resolved_model.equipment_id).where(resolved_model.id == abs(value)))
            if found is None: raise AuthorizationError("Recurso não liberado para este usuário.")
            assert_equipment(user, found)
    query_id = request.path_params.get('query_id')
    if path.startswith('/cep/analyze/') and query_id:
        payload = db.scalar(select(CepQueryOperation.request_payload).where(CepQueryOperation.query_id == query_id))
        if payload is not None:
            if payload.get('_owner_user_id') != user.id: raise AuthorizationError("Análise não pertence a este usuário.")
            for value in payload.get('_equipment_ids', []): assert_equipment(user, value)
    if path.startswith('/time-series/') and path.endswith('/cancel') and query_id:
        if not await registry.can_access(query_id, user.id): raise AuthorizationError("Consulta pertence a outro usuário.")
    db.info['allowed_equipment_ids'] = list(equipment_ids(user) or [])
    request.state.allowed_equipment_ids = db.info['allowed_equipment_ids']
