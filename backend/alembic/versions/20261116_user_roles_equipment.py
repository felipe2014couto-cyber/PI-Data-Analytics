"""Three user roles and explicit operator equipment grants.

Only the active account with normalized username admin becomes Superadmin.
Other administrators retain the Administrator role.
Legacy users become Operators with no equipment until explicitly authorized.
"""
from alembic import op
import sqlalchemy as sa

revision = '20261116_user_roles_equipment'
down_revision = '20261113_sync_pi_tag_limit_ids'
branch_labels = None
depends_on = None


def upgrade():
    # Refuse activation without the explicitly designated active Superadmin.
    admin = op.get_bind().scalar(sa.text("SELECT count(*) FROM users WHERE normalized_username = 'admin' AND is_active = true AND role = 'ADMIN'"))
    if admin != 1:
        raise RuntimeError("Usuário admin ativo não encontrado; migração não aplicada.")
    op.add_column('users', sa.Column('equipment_ids', sa.JSON(), nullable=False, server_default=sa.text("'[]'")))
    op.execute("UPDATE users SET role = CASE WHEN normalized_username = 'admin' THEN 'SUPERADMIN' ELSE 'ADMIN' END, auth_version = auth_version + 1 WHERE role = 'ADMIN'")
    op.execute("UPDATE users SET role = 'OPERATOR', auth_version = auth_version + 1 WHERE role = 'USER'")


def downgrade():
    op.execute("UPDATE users SET role = 'USER', auth_version = auth_version + 1 WHERE role = 'OPERATOR'")
    op.execute("UPDATE users SET role = 'ADMIN', auth_version = auth_version + 1 WHERE role = 'SUPERADMIN'")
    op.drop_column('users', 'equipment_ids')
