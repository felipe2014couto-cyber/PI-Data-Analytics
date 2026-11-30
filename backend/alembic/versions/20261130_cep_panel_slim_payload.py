"""Split capability_segments out of initial CEP panel snapshot payloads."""
from copy import deepcopy
import sqlalchemy as sa
from alembic import op


revision = "20261130_cep_panel_slim_payload"
down_revision = "20261130_cep_shift_snapshots"
branch_labels = None
depends_on = None


def _split_snapshot_payload(payload: dict) -> tuple[dict, dict[str, list]]:
    result = payload.get("result") if isinstance(payload, dict) else None
    variables = result.get("variables") if isinstance(result, dict) else None
    if not isinstance(variables, list):
        return payload, {}

    slim = deepcopy(payload)
    segments_map: dict[str, list] = {}
    for var in slim["result"]["variables"]:
        if not isinstance(var, dict):
            continue
        metrics = var.get("specification_metrics")
        if not isinstance(metrics, dict):
            continue
        segments = metrics.get("capability_segments")
        if not isinstance(segments, list):
            continue
        count = len(segments)
        metrics["capability_segments_count"] = count
        if count > 1:
            var_id = var.get("variable_id")
            if var_id is not None:
                segments_map[str(var_id)] = segments
            metrics["capability_segments"] = []
    return slim, segments_map


def _backfill_table(conn, table_name: str, key_col: str) -> None:
    rows = conn.execute(sa.text(
        f"SELECT equipment_id, {key_col}, payload FROM {table_name} WHERE payload IS NOT NULL"
    )).fetchall()
    update_stmt = sa.text(
        f"UPDATE {table_name} "
        f"SET payload = :payload, segments_payload = :segments_payload "
        f"WHERE equipment_id = :equipment_id AND {key_col} = :key_val"
    ).bindparams(
        sa.bindparam("payload", type_=sa.JSON()),
        sa.bindparam("segments_payload", type_=sa.JSON()),
    )
    for equipment_id, key_val, payload in rows:
        slim, segments_map = _split_snapshot_payload(payload)
        conn.execute(update_stmt, {
            "equipment_id": equipment_id,
            "key_val": key_val,
            "payload": slim,
            "segments_payload": segments_map,
        })


def upgrade() -> None:
    op.add_column("cep_panel_snapshots", sa.Column("segments_payload", sa.JSON(), nullable=True))
    op.add_column("cep_panel_shift_snapshots", sa.Column("segments_payload", sa.JSON(), nullable=True))
    conn = op.get_bind()
    _backfill_table(conn, "cep_panel_snapshots", "hours")
    _backfill_table(conn, "cep_panel_shift_snapshots", "shift_code")


def downgrade() -> None:
    op.drop_column("cep_panel_shift_snapshots", "segments_payload")
    op.drop_column("cep_panel_snapshots", "segments_payload")
