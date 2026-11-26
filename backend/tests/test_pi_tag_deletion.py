"""Deletion safeguards, queue lifecycle, and partial bulk outcomes."""
from sqlalchemy import text

from app.models.pi_tag import PiTag
from app.models.postgres import PiTagDeletionJob, PiSample
from datetime import datetime, timezone
from app.models.section import Section
from app.models.section_analysis_tag import SectionAnalysisTag
from tests.test_pi_tags import _setup_dependencies


def create_tag(client, deps, name):
    response = client.post('/api/pi-tags', json={
        'equipment_id': deps['equipment']['id'], 'section_id': deps['section']['id'],
        'variable_type_id': deps['variable_type']['id'], 'pi_server': 'PIMS',
        'pi_tag_name': name, 'display_name': name,
    })
    assert response.status_code == 201, response.text
    return response.json()


def samples_table(db):
    db.execute(text('DELETE FROM pi_samples_timescale'))
    db.commit()


def test_immediate_delete_clears_only_matching_section_assignments(client, db_session):
    deps = _setup_dependencies(client)
    first, second = [create_tag(client, deps, name) for name in ['DELETE.A', 'DELETE.B']]
    samples_table(db_session)
    section = db_session.get(Section, deps['section']['id'])
    section.width_tag_id = first['id']; section.thickness_tag_id = first['id']
    section.um_tag_id = second['id']; section.steel_type_tag_id = second['id']
    db_session.commit()
    response = client.delete(f'/api/pi-tags/{first["id"]}')
    assert response.status_code == 204, response.text
    db_session.expire_all()
    assert db_session.get(PiTag, first['id']) is None
    section = db_session.get(Section, deps['section']['id'])
    assert section.width_tag_id is None and section.thickness_tag_id is None
    assert section.um_tag_id == second['id'] and section.steel_type_tag_id == second['id']


def test_delete_with_history_is_idempotent_and_worker_completes(client, db_session, monkeypatch):
    from app.workers import deletion_worker
    from tests.conftest import TestingSessionLocal
    deps = _setup_dependencies(client)
    tag = create_tag(client, deps, 'DELETE.HISTORY')
    samples_table(db_session)
    db_session.add(PiSample(tag_id=tag["id"], ts=datetime(2026, 1, 1, tzinfo=timezone.utc), value_type="double", value_double=1))
    db_session.commit()
    for _ in range(2):
        assert client.delete(f'/api/pi-tags/{tag["id"]}').status_code == 204
    db_session.expire_all()
    assert db_session.query(PiTagDeletionJob).filter_by(tag_id=tag['id']).count() == 1
    assert db_session.get(PiTag, tag['id']).active is False
    monkeypatch.setattr(deletion_worker, 'SessionLocal', TestingSessionLocal)
    deletion_worker.deletion_cycle()
    db_session.expire_all()
    assert db_session.execute(text('SELECT COUNT(*) FROM pi_samples_timescale')).scalar() == 0
    deletion_worker.deletion_cycle()
    db_session.expire_all()
    assert db_session.get(PiTag, tag['id']) is None
    assert db_session.query(PiTagDeletionJob).count() == 0


def test_bulk_deletion_reports_blocked_missing_and_deleted_separately(client, db_session):
    deps = _setup_dependencies(client)
    free, blocked = [create_tag(client, deps, name) for name in ['DELETE.FREE', 'DELETE.BLOCKED']]
    samples_table(db_session)
    db_session.add(SectionAnalysisTag(section_id=deps['section']['id'], variable_type_id=deps['variable_type']['id'], pi_tag_id=blocked['id']))
    db_session.commit()
    response = client.post('/api/pi-tags/delete-batch', json={'tag_ids': [free['id'], blocked['id'], 999999, free['id']]})
    assert response.status_code == 200, response.text
    result = response.json()
    assert (result['deleted_count'], result['pending_count'], result['failed_count']) == (1, 0, 2)
    db_session.expire_all()
    assert db_session.get(PiTag, free['id']) is None
    assert db_session.get(PiTag, blocked['id']) is not None
    single = client.delete(f'/api/pi-tags/{blocked["id"]}')
    assert single.status_code == 409
    assert 'seção' in single.json()['error']['message']


def test_failed_job_can_be_requeued(client, db_session):
    deps = _setup_dependencies(client)
    tag = create_tag(client, deps, 'DELETE.RETRY')
    samples_table(db_session)
    db_session.add(PiSample(tag_id=tag["id"], ts=datetime(2026, 1, 1, tzinfo=timezone.utc), value_type="double", value_double=1))
    db_session.add(PiTagDeletionJob(tag_id=tag['id'], status='FAILED', last_error='old failure'))
    db_session.commit()
    assert client.delete(f'/api/pi-tags/{tag["id"]}').status_code == 204
    db_session.expire_all()
    jobs = db_session.query(PiTagDeletionJob).filter_by(tag_id=tag['id']).all()
    assert len(jobs) == 1 and jobs[0].status == 'PENDING' and jobs[0].last_error is None


def test_supervisor_starts_deletion_worker(monkeypatch):
    import asyncio
    from app.workers import supervisor as module
    seen = set()

    async def supervised(name, factory, stop, status, **kwargs):
        seen.add(name)
        await stop.wait()

    async def run():
        monkeypatch.setattr(module.settings, 'workers_enabled', True)
        monkeypatch.setattr(module, '_run_supervised', supervised)
        supervisor = module.WorkerSupervisor()
        await supervisor.start()
        await asyncio.sleep(0)
        assert 'deletion' in seen
        await supervisor.stop()

    asyncio.run(run())
