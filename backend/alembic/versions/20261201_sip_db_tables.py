"""Allow multi-column read-only tables on sip_database_tags."""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "20261201_sip_db_tables"
down_revision: Union[str, None] = "20261201_coverage_compact"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.alter_column("sip_database_tags", "variable_type_id", existing_type=sa.Integer(), nullable=True)
    op.alter_column("sip_database_tags", "value_column", existing_type=sa.String(length=128), nullable=True)
    op.add_column("sip_database_tags", sa.Column("description", sa.Text(), nullable=True))
    op.add_column("sip_database_tags", sa.Column("date_column", sa.String(length=128), nullable=True))
    op.add_column(
        "sip_database_tags",
        sa.Column("default_row_limit", sa.Integer(), nullable=False, server_default="500"),
    )
    op.add_column("sip_database_tags", sa.Column("cached_columns", sa.Text(), nullable=True))
    op.add_column("sip_database_tags", sa.Column("last_validated_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("sip_database_tags", "last_validated_at")
    op.drop_column("sip_database_tags", "cached_columns")
    op.drop_column("sip_database_tags", "default_row_limit")
    op.drop_column("sip_database_tags", "date_column")
    op.drop_column("sip_database_tags", "description")
    op.alter_column("sip_database_tags", "value_column", existing_type=sa.String(length=128), nullable=False)
    op.alter_column("sip_database_tags", "variable_type_id", existing_type=sa.Integer(), nullable=False)
