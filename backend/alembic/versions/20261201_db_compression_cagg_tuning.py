"""Tune DB compression, CAGG refresh/retention policies, and drop redundant index."""
from typing import Sequence, Union

from alembic import op


revision: str = "20261201_db_comp_cagg_tuning"
down_revision: Union[str, None] = "20261130_cep_panel_slim_payload"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_COMPRESSED_CAGGS: tuple[tuple[str, str, str], ...] = (
    ("pi_recorded_plot_10s", "3 days", "12 hours"),
    ("pi_recorded_plot_1m", "7 days", "12 hours"),
    ("pi_recorded_plot_5m", "14 days", "12 hours"),
    ("pi_recorded_plot_hourly", "30 days", "1 day"),
)


def _replace_cagg_policy(name: str, *, start: str, end: str, schedule: str) -> None:
    op.execute(f"SELECT remove_continuous_aggregate_policy('{name}', if_exists => true)")
    op.execute(
        f"""
        SELECT add_continuous_aggregate_policy(
            '{name}',
            start_offset => INTERVAL '{start}',
            end_offset => INTERVAL '{end}',
            schedule_interval => INTERVAL '{schedule}'
        )
        """
    )


def upgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return

    # 1. Remove redundant index duplicated by pi_samples_timescale_pkey (tag_id, ts, source_mode)
    op.execute("DROP INDEX IF EXISTS ix_pi_samples_timescale_tag_ts")

    # 2. Tighten raw hypertable compression policy from 7 days to 3 days
    op.execute("SELECT remove_compression_policy('pi_samples_timescale', if_exists => true)")
    op.execute(
        """
        SELECT add_compression_policy(
            'pi_samples_timescale',
            compress_after => INTERVAL '3 days',
            schedule_interval => INTERVAL '6 hours'
        )
        """
    )

    # 3. Bound 10s CAGG retention to 30 days (older ranges route automatically to 1m/5m/hourly/daily)
    op.execute(
        """
        SELECT add_retention_policy(
            'pi_recorded_plot_10s',
            drop_after => INTERVAL '30 days',
            schedule_interval => INTERVAL '1 day',
            if_not_exists => true
        )
        """
    )

    # 4. Reduce overlapping CAGG refresh horizons and space out schedules to relieve CPU
    _replace_cagg_policy("pi_recorded_plot_10s", start="6 hours", end="2 minutes", schedule="3 minutes")
    _replace_cagg_policy("pi_recorded_plot_1m", start="12 hours", end="2 minutes", schedule="5 minutes")
    _replace_cagg_policy("pi_recorded_plot_5m", start="2 days", end="2 minutes", schedule="10 minutes")
    _replace_cagg_policy("pi_recorded_plot_hourly", start="3 days", end="2 minutes", schedule="30 minutes")
    _replace_cagg_policy("pi_recorded_plot_daily", start="14 days", end="1 hour", schedule="1 hour")

    # 5. Enable columnstore compression on historical CAGGs
    with op.get_context().autocommit_block():
        for view_name, _, _ in _COMPRESSED_CAGGS:
            op.execute(f"ALTER MATERIALIZED VIEW {view_name} SET (timescaledb.compress = true)")

    for view_name, compress_after, schedule_interval in _COMPRESSED_CAGGS:
        op.execute(f"SELECT remove_compression_policy('{view_name}', if_exists => true)")
        op.execute(
            f"""
            SELECT add_compression_policy(
                '{view_name}',
                compress_after => INTERVAL '{compress_after}',
                schedule_interval => INTERVAL '{schedule_interval}'
            )
            """
        )


def downgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return

    for view_name, _, _ in _COMPRESSED_CAGGS:
        op.execute(f"SELECT remove_compression_policy('{view_name}', if_exists => true)")

    with op.get_context().autocommit_block():
        for view_name, _, _ in _COMPRESSED_CAGGS:
            op.execute(f"ALTER MATERIALIZED VIEW {view_name} SET (timescaledb.compress = false)")

    _replace_cagg_policy("pi_recorded_plot_10s", start="3 days", end="2 minutes", schedule="1 minute")
    _replace_cagg_policy("pi_recorded_plot_1m", start="3 days", end="2 minutes", schedule="1 minute")
    _replace_cagg_policy("pi_recorded_plot_5m", start="32 days", end="2 minutes", schedule="2 minutes")
    _replace_cagg_policy("pi_recorded_plot_hourly", start="32 days", end="2 minutes", schedule="5 minutes")
    _replace_cagg_policy("pi_recorded_plot_daily", start="400 days", end="1 hour", schedule="15 minutes")

    op.execute("SELECT remove_retention_policy('pi_recorded_plot_10s', if_exists => true)")

    op.execute("SELECT remove_compression_policy('pi_samples_timescale', if_exists => true)")
    op.execute(
        """
        SELECT add_compression_policy(
            'pi_samples_timescale',
            compress_after => INTERVAL '7 days'
        )
        """
    )

    op.create_index(
        "ix_pi_samples_timescale_tag_ts",
        "pi_samples_timescale",
        ["tag_id", "ts"],
        if_not_exists=True,
    )
