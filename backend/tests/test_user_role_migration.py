"""Exercise the migration on an isolated legacy database, never shared state."""
import importlib.util
from pathlib import Path
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, text


def test_legacy_roles_migrate_without_password_or_identity_changes(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "roles.sqlite3"}')
    path = Path(__file__).parents[1] / 'alembic/versions/20261116_user_roles_equipment.py'
    spec = importlib.util.spec_from_file_location('role_migration', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with engine.begin() as db:
        db.execute(text('CREATE TABLE users (id varchar(36) primary key, normalized_username varchar(64), is_active boolean, role varchar(16), password_hash varchar(512), auth_version integer NOT NULL)'))
        db.execute(text("INSERT INTO users VALUES ('admin', 'admin', true, 'ADMIN', 'unchanged-admin-hash', 3), ('manager', 'manager', true, 'ADMIN', 'unchanged-manager-hash', 2), ('operator', 'operator', true, 'USER', 'unchanged-user-hash', 1)"))
        module.op = Operations(MigrationContext.configure(db))
        module.upgrade()
        rows = db.execute(text('SELECT id, role, password_hash, auth_version, equipment_ids FROM users ORDER BY id')).all()
        assert rows == [('admin', 'SUPERADMIN', 'unchanged-admin-hash', 4, '[]'), ('manager', 'ADMIN', 'unchanged-manager-hash', 3, '[]'), ('operator', 'OPERATOR', 'unchanged-user-hash', 2, '[]')]
        module.downgrade()
        assert db.execute(text('SELECT role FROM users ORDER BY id')).scalars().all() == ['ADMIN', 'ADMIN', 'USER']
    engine.dispose()
