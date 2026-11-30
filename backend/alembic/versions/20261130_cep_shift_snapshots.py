"""Store one latest CEP snapshot per production shift."""
import sqlalchemy as sa
from alembic import op


revision = "20261130_cep_shift_snapshots"
down_revision = "20261126_cep_panel_snapshots"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "cep_panel_shift_snapshots",
        sa.Column("equipment_id", sa.Integer(), sa.ForeignKey("equipments.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("shift_code", sa.String(length=2), primary_key=True),
        sa.Column("calculated_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("payload", sa.JSON(), nullable=True),
    )
    for shift_code in ("TM", "TT", "TN"):
        op.execute(sa.text(
            "INSERT INTO cep_panel_shift_snapshots (equipment_id, shift_code) "
            "SELECT DISTINCT equipment_id, :shift_code FROM cep_panel_snapshots "
            "UNION "
            "SELECT id, :shift_code FROM equipments WHERE upper(code) = 'RB3'"
        ).bindparams(shift_code=shift_code))
    op.execute(sa.text("DELETE FROM cep_panel_snapshots WHERE hours IN (8, 72)"))


def downgrade() -> None:
    op.drop_table("cep_panel_shift_snapshots")
