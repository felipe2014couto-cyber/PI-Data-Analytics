import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from app.main import create_app
from app.api.deps import get_db_session
from app.models import Equipment, Section, VariableType, PiTag, PiTagDataType, CepVariable
from app.models.cep_query_operation import CepQueryOperation
from app.models.user import User, UserRole
from app.schemas.auth import UserCreate
from app.services.user_service import UserService
from app.services.coverage_service import CoverageService
from app.services.query_registry import get_query_registry, query_owner
from app.core.config import settings
from tests.conftest import TestingSessionLocal

PASSWORD = 'roles-test-password'

@pytest.fixture()
def access_client():
    app = create_app()
    def session():
        with TestingSessionLocal() as db: yield db
    app.dependency_overrides[get_db_session] = session
    with TestClient(app, backend_options={'use_uvloop': True}) as client: yield client


def account(db, name, role, ids=None):
    user = UserService(db).create(UserCreate(username=name, password=PASSWORD, role=role, equipment_ids=ids or []))
    user.must_change_password = False
    db.commit()
    return user


def login(client, user):
    response = client.post('/api/auth/login', json={'username': user.username, 'password': PASSWORD})
    assert response.status_code == 200
    return {'X-CSRF-Token': client.cookies.get(settings.auth_csrf_cookie_name)}


def scope(db):
    kind = VariableType(code='ROLE-V', name='Roles')
    db.add(kind); db.flush()
    result = []
    for i in [1, 2]:
        eq = Equipment(code=f'ROLE-{i}', name=f'Equipamento {i}')
        db.add(eq); db.flush()
        section = Section(equipment_id=eq.id, code=f'S{i}', name=f'Seção {i}')
        db.add(section); db.flush()
        tag = PiTag(equipment_id=eq.id, section_id=section.id, variable_type_id=kind.id,
            pi_server='PI', pi_tag_name=f'ROLE.{i}', display_name=f'Role {i}', data_type=PiTagDataType.NUMERIC)
        db.add(tag); db.flush()
        cv = CepVariable(equipment_id=eq.id, section_id=section.id, variable_type_id=kind.id,
            reading_tag_id=tag.id, lower_limit_tag_id=tag.id, upper_limit_tag_id=tag.id, code=f'CV{i}', name=f'Var {i}')
        db.add(cv)
        CoverageService.record_coverage(db, tag.id, datetime(2026, 1, 1, tzinfo=UTC), datetime(2026, 1, 2, tzinfo=UTC))
        result.append((eq, section, tag))
    db.commit()
    return result


def test_operator_catalogs_are_filtered_before_pagination_and_totals(access_client, db_session):
    (eq, section, tag), (other, other_section, other_tag) = scope(db_session)
    operator = account(db_session, 'operator', 'operator', [eq.id])
    login(access_client, operator)
    for path, expected in [('/equipments', eq.id), ('/sections', section.id), ('/pi-tags', tag.id)]:
        response = access_client.get('/api' + path)
        assert response.status_code == 200
        assert response.json()['total'] == 1
        assert [item['id'] for item in response.json()['items']] == [expected]
    for path in [f'/equipments/{other.id}', f'/sections/{other_section.id}', f'/pi-tags/{other_tag.id}']:
        assert access_client.get('/api' + path).status_code == 403
    second = account(db_session, 'second-operator', 'operator', [other.id])
    login(access_client, second)
    assert [item['id'] for item in access_client.get('/api/equipments').json()['items']] == [other.id]


def test_admin_manages_only_operators_and_red_modules(access_client, db_session):
    root = account(db_session, 'root', 'superadmin')
    admin = account(db_session, 'manager', 'admin')
    operator = account(db_session, 'operator', 'operator')
    headers = login(access_client, admin)
    assert [item['id'] for item in access_client.get('/api/admin/users').json()] == [operator.id]
    for role in ['superadmin', 'admin']:
        assert access_client.post('/api/admin/users', json={'username': f'new-{role}', 'password': PASSWORD, 'role': role}, headers=headers).status_code == 403
    assert access_client.put(f'/api/admin/users/{root.id}', json={'username': 'hacked'}, headers=headers).status_code == 403
    assert access_client.post(f'/api/admin/users/{root.id}/reset-password', json={'new_password': PASSWORD}, headers=headers).status_code == 403
    assert access_client.put(f'/api/admin/users/{operator.id}', json={'role': 'superadmin'}, headers=headers).status_code == 403
    assert access_client.get('/api/admin/historical-reloads').status_code == 200
    assert access_client.get('/api/database/health').status_code == 403
    assert access_client.post('/api/equipments', json={'code': 'CREATED', 'name': 'Allowed'}, headers=headers).status_code == 201
    assert access_client.post('/api/cep/analyze', json={'start_time': '2026-01-01T00:00:00Z', 'end_time': '2026-01-02T00:00:00Z'}, headers=headers).status_code == 403


def test_operator_cannot_bypass_scope_in_queries_exports_or_nested_comparisons(access_client, db_session):
    (eq, _, tag), (other, _, other_tag) = scope(db_session)
    operator = account(db_session, 'operator', 'operator', [eq.id])
    headers = login(access_client, operator)
    params = {'tag_ids': f'{tag.id},{other_tag.id}', 'start_time': '2026-01-01T00:00:00Z', 'end_time': '2026-01-02T00:00:00Z'}
    assert access_client.get('/api/time-series', params=params).status_code == 403
    assert access_client.post('/api/time-series/export', params=params, headers=headers).status_code == 403
    assert access_client.post('/api/time-series/comparison', json={'contexts': [{'tag_ids': [tag.id]}, {'tag_ids': [other_tag.id]}]}, headers=headers).status_code == 403
    assert access_client.post('/api/cep/analyze', json={'equipment_id': other.id, 'start_time': params['start_time'], 'end_time': params['end_time']}, headers=headers).status_code == 403
    for path in ['/admin/users', '/database/health', '/admin/historical-reloads']:
        assert access_client.get('/api' + path).status_code == 403
    assert access_client.post('/api/equipments', json={'code': 'NO', 'name': 'No'}, headers=headers).status_code == 403


def test_no_grants_means_no_equipment_access(access_client, db_session):
    scope(db_session)
    operator = account(db_session, 'operator', 'operator')
    login(access_client, operator)
    assert access_client.get('/api/equipments').json()['total'] == 0
    assert access_client.get('/api/sections').json()['total'] == 0
    assert access_client.get('/api/pi-tags').json()['total'] == 0


def test_cep_all_selection_materializes_only_allowed_equipment_and_enforces_owner(access_client, db_session):
    (eq, _, _), _ = scope(db_session)
    operator = account(db_session, 'operator', 'operator', [eq.id])
    headers = login(access_client, operator)
    response = access_client.post('/api/cep/analyze', json={'equipment_id': eq.id, 'start_time': '2026-01-01T00:00:00Z', 'end_time': '2026-01-02T00:00:00Z'}, headers=headers)
    assert response.status_code == 202, response.text
    qid = response.json()['query_id']
    row = db_session.get(CepQueryOperation, qid)
    assert row.request_payload['_owner_user_id'] == operator.id
    assert row.request_payload['_equipment_ids'] == [eq.id]
    assert response.json()['total_variables'] == 1
    other = account(db_session, 'other', 'operator', [eq.id])
    login(access_client, other)
    assert access_client.get(f'/api/cep/analyze/{qid}').status_code == 403


def test_grant_changes_invalidate_previous_sessions(access_client, db_session):
    (eq, _, _), _ = scope(db_session)
    root = account(db_session, 'root', 'superadmin')
    operator = account(db_session, 'operator', 'operator', [eq.id])
    login(access_client, operator)
    old_token = access_client.cookies.get(settings.auth_cookie_name)
    headers = login(access_client, root)
    response = access_client.put(f'/api/admin/users/{operator.id}', json={'equipment_ids': []}, headers=headers)
    assert response.status_code == 200
    assert response.json()['equipment_ids'] == []
    access_client.cookies.set(settings.auth_cookie_name, old_token, path='/api')
    assert access_client.get('/api/auth/me').status_code == 401


def test_query_cancel_cannot_target_another_operator(access_client, db_session):
    operator = account(db_session, 'operator', 'operator')
    login(access_client, operator)
    registry = get_query_registry()
    qid = str(uuid4())
    token = query_owner.set('another-user')
    try: asyncio.run(registry.register(qid))
    finally: query_owner.reset(token)
    try:
        headers = {'X-CSRF-Token': access_client.cookies.get(settings.auth_csrf_cookie_name)}
        assert access_client.post(f'/api/time-series/{qid}/cancel', headers=headers).status_code == 403
        assert not asyncio.run(registry.is_cancelled(qid))
    finally: asyncio.run(registry.unregister(qid))
