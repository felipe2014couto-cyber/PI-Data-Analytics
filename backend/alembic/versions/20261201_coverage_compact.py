"""Consolidate fragmented pi_ingestion_coverage rows and drop redundant index."""
from typing import Sequence, Union

from alembic import op


revision: str = "20261201_coverage_compact"
down_revision: Union[str, None] = "20261201_db_comp_cagg_tuning"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return

    op.execute("DROP INDEX IF EXISTS ix_pi_ingestion_coverage_tag_range")
    op.execute("LOCK TABLE pi_ingestion_coverage IN SHARE ROW EXCLUSIVE MODE")
    op.execute(
        """
        CREATE TEMP TABLE _consolidated_coverage ON COMMIT DROP AS
        WITH ordered AS (
            SELECT
                tag_id,
                mode,
                interval_seconds,
                range_start,
                range_end,
                status,
                pi_web_id,
                created_at,
                updated_at,
                MAX(range_end) OVER (
                    PARTITION BY tag_id, mode, interval_seconds
                    ORDER BY range_start ASC, range_end DESC
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ) AS prev_max_end
            FROM pi_ingestion_coverage
            WHERE status IN ('COMPLETE', 'EMPTY_CONFIRMED')
        ),
        islands AS (
            SELECT
                *,
                SUM(CASE WHEN prev_max_end IS NULL OR range_start > prev_max_end THEN 1 ELSE 0 END) OVER (
                    PARTITION BY tag_id, mode, interval_seconds
                    ORDER BY range_start ASC, range_end DESC
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS island_id
            FROM ordered
        )
        SELECT
            tag_id,
            mode,
            interval_seconds,
            MIN(range_start) AS range_start,
            MAX(range_end) AS range_end,
            CASE WHEN BOOL_OR(status = 'COMPLETE') THEN 'COMPLETE' ELSE 'EMPTY_CONFIRMED' END AS status,
            MAX(pi_web_id) AS pi_web_id,
            MIN(created_at) AS created_at,
            MAX(updated_at) AS updated_at
        FROM islands
        GROUP BY tag_id, mode, interval_seconds, island_id
        """
    )
    op.execute("DELETE FROM pi_ingestion_coverage WHERE status IN ('COMPLETE', 'EMPTY_CONFIRMED')")
    op.execute(
        """
        INSERT INTO pi_ingestion_coverage (
            tag_id,
            range_start,
            range_end,
            mode,
            interval_seconds,
            status,
            pi_web_id,
            created_at,
            updated_at
        )
        SELECT
            tag_id,
            range_start,
            range_end,
            mode,
            interval_seconds,
            status,
            pi_web_id,
            created_at,
            updated_at
        FROM _consolidated_coverage
        """
    )


def downgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return
    op.create_index(
        "ix_pi_ingestion_coverage_tag_range",
        "pi_ingestion_coverage",
        ["tag_id", "range_start", "range_end"],
        if_not_exists=True,
    )
