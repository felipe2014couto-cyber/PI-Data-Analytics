"""Move the CEP operating condition from sections to equipment."""
from alembic import op
import sqlalchemy as sa

revision = "20261125_equipment_cep_condition"
down_revision = "20261125_cep_operating_condition"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (
                SELECT equipment_id
                FROM (
                    SELECT DISTINCT equipment_id, cep_operating_tag_id,
                           cep_operating_operator, cep_operating_value
                    FROM sections WHERE cep_operating_tag_id IS NOT NULL
                ) AS configurations
                GROUP BY equipment_id HAVING count(*) > 1
            ) THEN
                RAISE EXCEPTION 'Existem condições de funcionamento diferentes entre seções do mesmo equipamento.';
            END IF;
        END $$;
    """)
    op.add_column("equipments", sa.Column("cep_operating_tag_id", sa.Integer()))
    op.add_column("equipments", sa.Column("cep_operating_operator", sa.String(16)))
    op.add_column("equipments", sa.Column("cep_operating_value", sa.String(255)))
    op.execute("""
        UPDATE equipments AS equipment
        SET cep_operating_tag_id = configuration.cep_operating_tag_id,
            cep_operating_operator = configuration.cep_operating_operator,
            cep_operating_value = configuration.cep_operating_value
        FROM (
            SELECT DISTINCT equipment_id, cep_operating_tag_id,
                   cep_operating_operator, cep_operating_value
            FROM sections WHERE cep_operating_tag_id IS NOT NULL
        ) AS configuration
        WHERE equipment.id = configuration.equipment_id
    """)


def downgrade() -> None:
    op.drop_column("equipments", "cep_operating_value")
    op.drop_column("equipments", "cep_operating_operator")
    op.drop_column("equipments", "cep_operating_tag_id")
