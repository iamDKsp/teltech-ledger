#!/usr/bin/env bash
# ==============================================================================
# Teltech Ledger — Migração assistida Portainer -> Railway
# Executa dump do Postgres + empacotamento de /app/public/uploads no servidor
# Portainer e, opcionalmente, restaura direto no Railway Postgres.
#
# Uso no servidor Portainer:
#   chmod +x scripts/migrate-portainer-to-railway.sh
#   ./scripts/migrate-portainer-to-railway.sh
#
# Para já restaurar direto no Railway Postgres:
#   RAILWAY_DATABASE_PUBLIC_URL="postgresql://postgres:...@...rlwy.net:PORT/railway" \
#     ./scripts/migrate-portainer-to-railway.sh
# ==============================================================================
set -euo pipefail

DB_CONTAINER="${DB_CONTAINER:-teltech-db}"
API_CONTAINER="${API_CONTAINER:-teltech-api}"
PG_USER="${POSTGRES_USER:-teltech}"
PG_DB="${POSTGRES_DB:-teltech_ledger}"
OUT_DIR="${OUT_DIR:-./teltech-migration-$(date +%Y%m%d-%H%M%S)}"

mkdir -p "$OUT_DIR"

echo "=== [1/3] Gerando dump PostgreSQL do container ${DB_CONTAINER} ==="
docker exec -t "$DB_CONTAINER" pg_dump \
  -U "$PG_USER" \
  -d "$PG_DB" \
  --no-owner --no-acl --clean --if-exists \
  > "${OUT_DIR}/teltech_backup.sql"
ls -lh "${OUT_DIR}/teltech_backup.sql"

echo "=== [2/3] Empacotando /app/public/uploads do container ${API_CONTAINER} ==="
docker exec "$API_CONTAINER" tar -czf - -C /app/public/uploads . \
  > "${OUT_DIR}/teltech_uploads.tar.gz"
ls -lh "${OUT_DIR}/teltech_uploads.tar.gz"

if [ -n "${RAILWAY_DATABASE_PUBLIC_URL:-}" ]; then
  echo "=== [3/3] Restaurando dump no PostgreSQL do Railway ==="
  docker run --rm -i postgres:18-alpine \
    psql "$RAILWAY_DATABASE_PUBLIC_URL" \
    < "${OUT_DIR}/teltech_backup.sql"
  echo "OK! Banco restaurado no Railway. Agora:"
  echo "  1) Reinicie a API no Railway: railway restart --service api --environment production --yes"
  echo "  2) Desative o TCP Proxy público do Postgres no painel do Railway."
  echo "  3) Suba os uploads para o volume api-volume:"
  echo "     cat \"${OUT_DIR}/teltech_uploads.tar.gz\" | railway ssh --project e00f3179-52df-4077-9566-71f3485cea3e --environment production --service api -- \"tar -xzf - -C /app/public/uploads\""
else
  echo "=== [3/3] Backup concluído em ${OUT_DIR} ==="
  echo "Para restaurar no Railway Postgres, ative temporariamente o TCP Proxy no Postgres do Railway e execute:"
  echo "  docker run --rm -i postgres:18-alpine psql \"<DATABASE_PUBLIC_URL>\" < \"${OUT_DIR}/teltech_backup.sql\""
  echo "E para enviar os uploads:"
  echo "  cat \"${OUT_DIR}/teltech_uploads.tar.gz\" | railway ssh --project e00f3179-52df-4077-9566-71f3485cea3e --environment production --service api -- \"tar -xzf - -C /app/public/uploads\""
fi
