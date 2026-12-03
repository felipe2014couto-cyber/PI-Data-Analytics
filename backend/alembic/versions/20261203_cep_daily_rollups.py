"""Add cep_daily_rollups table for incremental daily CEP snapshots."""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "20261203_cep_daily_rollups"
down_revision: Union[str, None] = "20261201_admin_module"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "cep_daily_rollups",
        sa.Column(
            "equipment_id",
            sa.Integer(),
            sa.ForeignKey("equipments.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("day_date", sa.Date(), primary_key=True),
        sa.Column("config_hash", sa.String(length=64), nullable=False),
        sa.Column("period_start", sa.DateTime(timezone=True), nullable=False),
        sa.Column("period_end", sa.DateTime(timezone=True), nullable=False),
        sa.Column("calculated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
    )
    op.create_index(
        "ix_cep_daily_rollups_equip_hash",
        "cep_daily_rollups",
        ["equipment_id", "config_hash"],
    )


def downgrade() -> None:
    op.drop_index("ix_cep_daily_rollups_equip_hash", table_name="cep_daily_rollups")
    op.drop_table("cep_daily_rollups")
