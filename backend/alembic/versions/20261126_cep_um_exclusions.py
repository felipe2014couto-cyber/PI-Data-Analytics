"""Add per-equipment exclusions for UM indicators."""
import sqlalchemy as sa
from alembic import op

revision = "20261126_cep_um_exclusions"
down_revision = "20261125_equipment_cep_condition"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("equipments", sa.Column("cep_um_exclusions", sa.String(500)))
    op.execute("UPDATE equipments SET cep_um_exclusions = 'BOB, TIRA' WHERE upper(code) = 'RB3'")


def downgrade() -> None:
    op.drop_column("equipments", "cep_um_exclusions")
