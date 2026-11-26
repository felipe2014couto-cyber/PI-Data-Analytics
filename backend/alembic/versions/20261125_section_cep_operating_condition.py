"""Add optional equipment operating condition to sections."""
from alembic import op
import sqlalchemy as sa

revision = "20261125_cep_operating_condition"
down_revision = "20261116_user_roles_equipment"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("sections", sa.Column("cep_operating_tag_id", sa.Integer(), nullable=True))
    op.add_column("sections", sa.Column("cep_operating_operator", sa.String(length=16), nullable=True))
    op.add_column("sections", sa.Column("cep_operating_value", sa.String(length=255), nullable=True))


def downgrade() -> None:
    op.drop_column("sections", "cep_operating_value")
    op.drop_column("sections", "cep_operating_operator")
    op.drop_column("sections", "cep_operating_tag_id")
