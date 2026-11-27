"""Keep one Process Conforme snapshot per equipment and preset."""
import sqlalchemy as sa
from alembic import op

revision = "20261126_cep_panel_snapshots"
down_revision = "20261126_cep_um_exclusions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "cep_panel_snapshots",
        sa.Column("equipment_id", sa.Integer, sa.ForeignKey("equipments.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("hours", sa.Integer, primary_key=True),
        sa.Column("calculated_at", sa.DateTime(timezone=True)),
        sa.Column("payload", sa.JSON),
    )
    for hours in (8, 24, 72, 168, 720):
        op.execute(sa.text(f"INSERT INTO cep_panel_snapshots (equipment_id, hours) "
                           f"SELECT id, {hours} FROM equipments WHERE upper(code) = 'RB3'"))


def downgrade() -> None:
    op.drop_table("cep_panel_snapshots")
