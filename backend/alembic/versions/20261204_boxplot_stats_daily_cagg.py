"""Add pi_recorded_stats_daily continuous aggregate with timescaledb_toolkit."""
from typing import Sequence, Union

from alembic import op


revision: str = "20261204_boxplot_stats_cagg"
down_revision: Union[str, None] = "20261203_cep_daily_rollups"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_NUMERIC = """
source_mode = 'RECORDED'
AND value_type IN ('double', 'float', 'int')
AND value_double IS NOT NULL
AND good IS TRUE
AND questionable IS FALSE
AND substituted IS FALSE
"""


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name != "postgresql":
        return

    op.execute(
        f"""
        CREATE MATERIALIZED VIEW pi_recorded_stats_daily
        WITH (
            timescaledb.continuous,
            timescaledb.materialized_only = false
        ) AS
        SELECT
            tag_id,
            time_bucket(INTERVAL '1 day', ts) AS bucket,
            count(*) AS sample_count,
            min(value_double) AS min_value,
            max(value_double) AS max_value,
            percentile_agg(value_double) AS pct_agg,
            stats_agg(value_double) AS stats_agg
        FROM pi_samples_timescale
        WHERE {_NUMERIC}
        GROUP BY tag_id, time_bucket(INTERVAL '1 day', ts)
        WITH NO DATA
        """
    )
    op.execute(
        "CREATE INDEX ix_pi_recorded_stats_daily_tag_bucket "
        "ON pi_recorded_stats_daily (tag_id, bucket DESC)"
    )
    op.execute(
        """
        SELECT add_continuous_aggregate_policy(
            'pi_recorded_stats_daily',
            start_offset => INTERVAL '14 days',
            end_offset => INTERVAL '1 hour',
            schedule_interval => INTERVAL '1 hour'
        )
        """
    )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name != "postgresql":
        return

    op.execute("SELECT remove_continuous_aggregate_policy('pi_recorded_stats_daily', if_exists => true)")
    op.execute("DROP MATERIALIZED VIEW IF EXISTS pi_recorded_stats_daily CASCADE")
