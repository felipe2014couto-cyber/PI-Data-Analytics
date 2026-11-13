"""Sync lower_limit_tag_id and upper_limit_tag_id on pi_tags table.

Retrocompatible data migration that resolves configured limit tag string names
to corresponding local PiTag IDs and ensures referenced limit tags are active.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.sql import text

revision = "20261113_sync_pi_tag_limit_ids"
down_revision = "20261004_production_units"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = [c["name"] for c in insp.get_columns("pi_tags")]

    if "lower_limit_tag_id" not in cols or "upper_limit_tag_id" not in cols:
        with op.batch_alter_table("pi_tags") as batch_op:
            if "lower_limit_tag_id" not in cols:
                batch_op.add_column(
                    sa.Column("lower_limit_tag_id", sa.Integer(), sa.ForeignKey("pi_tags.id", ondelete="SET NULL", name="fk_pi_tags_lower_limit_tag_id"), nullable=True)
                )
            if "upper_limit_tag_id" not in cols:
                batch_op.add_column(
                    sa.Column("upper_limit_tag_id", sa.Integer(), sa.ForeignKey("pi_tags.id", ondelete="SET NULL", name="fk_pi_tags_upper_limit_tag_id"), nullable=True)
                )

    # Link lower_limit_tag_id based on (pi_server, lower_limit_tag)
    # Uses correlated subquery syntax for compatibility with both PostgreSQL and SQLite
    conn.execute(text("""
        UPDATE pi_tags
        SET lower_limit_tag_id = (
            SELECT lo.id FROM pi_tags lo
            WHERE pi_tags.pi_server = lo.pi_server
              AND trim(pi_tags.lower_limit_tag) = lo.pi_tag_name
            LIMIT 1
        )
        WHERE lower_limit_tag IS NOT NULL
          AND trim(lower_limit_tag) <> ''
          AND EXISTS (
              SELECT 1 FROM pi_tags lo
              WHERE pi_tags.pi_server = lo.pi_server
                AND trim(pi_tags.lower_limit_tag) = lo.pi_tag_name
          )
    """))

    # Link upper_limit_tag_id based on (pi_server, upper_limit_tag)
    conn.execute(text("""
        UPDATE pi_tags
        SET upper_limit_tag_id = (
            SELECT up.id FROM pi_tags up
            WHERE pi_tags.pi_server = up.pi_server
              AND trim(pi_tags.upper_limit_tag) = up.pi_tag_name
            LIMIT 1
        )
        WHERE upper_limit_tag IS NOT NULL
          AND trim(upper_limit_tag) <> ''
          AND EXISTS (
              SELECT 1 FROM pi_tags up
              WHERE pi_tags.pi_server = up.pi_server
                AND trim(pi_tags.upper_limit_tag) = up.pi_tag_name
          )
    """))

    # Ensure referenced limit tags for active primary tags are marked active
    is_sqlite = conn.dialect.name == "sqlite"
    active_val = "1" if is_sqlite else "TRUE"
    inactive_condition = "(active = 0 OR active IS NULL)" if is_sqlite else "(active = FALSE OR active IS NULL)"

    conn.execute(text(f"""
        UPDATE pi_tags
        SET active = {active_val}
        WHERE id IN (
            SELECT lower_limit_tag_id FROM pi_tags WHERE (active = {active_val}) AND lower_limit_tag_id IS NOT NULL
            UNION
            SELECT upper_limit_tag_id FROM pi_tags WHERE (active = {active_val}) AND upper_limit_tag_id IS NOT NULL
        ) AND {inactive_condition}
    """))

    # Also synchronize cep_variables.lower_limit_tag_id and upper_limit_tag_id
    conn.execute(text("""
        UPDATE cep_variables
        SET lower_limit_tag_id = (
            SELECT pt.lower_limit_tag_id FROM pi_tags pt
            WHERE cep_variables.reading_tag_id = pt.id
              AND pt.lower_limit_tag_id IS NOT NULL
        )
        WHERE EXISTS (
            SELECT 1 FROM pi_tags pt
            WHERE cep_variables.reading_tag_id = pt.id
              AND pt.lower_limit_tag_id IS NOT NULL
        )
    """))
    conn.execute(text("""
        UPDATE cep_variables
        SET upper_limit_tag_id = (
            SELECT pt.upper_limit_tag_id FROM pi_tags pt
            WHERE cep_variables.reading_tag_id = pt.id
              AND pt.upper_limit_tag_id IS NOT NULL
        )
        WHERE EXISTS (
            SELECT 1 FROM pi_tags pt
            WHERE cep_variables.reading_tag_id = pt.id
              AND pt.upper_limit_tag_id IS NOT NULL
        )
    """))


def downgrade():
    # Retrocompatible data update; no schema changes to revert
    pass
