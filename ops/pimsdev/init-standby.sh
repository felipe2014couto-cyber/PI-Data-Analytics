#!/usr/bin/env bash
set -euo pipefail

PRIMARY_HOST="${PRIMARY_HOST:-10.247.168.43}"
PRIMARY_PORT="${PRIMARY_PORT:-6543}"
SLOT_NAME="${SLOT_NAME:-pimsdev_standby}"
IMAGE="timescale/timescaledb-ha:pg18.4-ts2.27.1"
COMPOSE_FILE="${COMPOSE_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/compose.pimsdev.yml}"

if [[ -z "${REPLICATOR_PASSWORD:-}" ]]; then
  echo "Erro: defina REPLICATOR_PASSWORD antes de executar init-standby.sh." >&2
  exit 1
fi

echo "Parando container timescaledb-standby (se existir)..."
docker compose -f "$COMPOSE_FILE" stop timescaledb-standby >/dev/null 2>&1 || true

echo "Garantindo volume pi_analytics_standby_data..."
docker volume create pi_analytics_standby_data >/dev/null

echo "Executando pg_basebackup a partir de ${PRIMARY_HOST}:${PRIMARY_PORT} (slot=${SLOT_NAME})..."
docker run --rm \
  -v pi_analytics_standby_data:/home/postgres/pgdata \
  -e PGPASSWORD="$REPLICATOR_PASSWORD" \
  --user 0:0 \
  --entrypoint bash \
  "$IMAGE" \
  -ec "
    mkdir -p /home/postgres/pgdata/data
    rm -rf /home/postgres/pgdata/data/* /home/postgres/pgdata/data/.[!.]* /home/postgres/pgdata/data/..?* 2>/dev/null || true
    chown -R postgres:postgres /home/postgres/pgdata
    chmod 700 /home/postgres/pgdata/data
    su -s /bin/bash postgres -c \"PGPASSWORD='\$PGPASSWORD' pg_basebackup -h '${PRIMARY_HOST}' -p '${PRIMARY_PORT}' -U replicator -D /home/postgres/pgdata/data -Fp -Xs -P -R -S '${SLOT_NAME}'\"
    chown -R postgres:postgres /home/postgres/pgdata/data
    chmod 700 /home/postgres/pgdata/data
  "

echo "Standby inicializado com sucesso. Subindo timescaledb-standby..."
docker compose -f "$COMPOSE_FILE" up -d timescaledb-standby
