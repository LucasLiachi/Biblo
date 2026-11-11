#!/usr/bin/env bash
# Restaura um backup do Biblo SÓ num banco de teste: container descartável de nome fixo biblo_restore_test.
# Recusa biblo_postgres (e qualquer outro alvo). Não publica porta, não monta volume, não lê .env.
# Uso: bash scripts/restore.sh [--dry-run] <arquivo.sql.gz>
# Restaurar de verdade no banco real é decisão humana e manual (fora deste script).
set -euo pipefail

TARGET="biblo_restore_test"
IMAGE="${BIBLO_RESTORE_IMAGE:-pgvector/pgvector:pg17}"
DB_USER="${BIBLO_RESTORE_USER:-biblo}"
DB_NAME="${BIBLO_RESTORE_DB:-biblo}"
dry=0
file=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --target) shift; req="${1:-}"
      if [ "${req,,}" != "$TARGET" ]; then
        echo "ERRO: recusado: o único alvo permitido é $TARGET (pedido: '$req'). biblo_postgres nunca é restaurado por script." >&2
        exit 2
      fi ;;
    -*) echo "ERRO: opção desconhecida: $1" >&2; exit 2 ;;
    *) file="$1" ;;
  esac
  shift
done

if [ -z "$file" ] || [ ! -f "$file" ]; then
  echo "uso: restore.sh [--dry-run] <arquivo.sql.gz> (arquivo ausente ou inexistente)" >&2
  exit 2
fi

echo "plano: restaurar '$file' no container descartável $TARGET (imagem $IMAGE, sem porta, sem volume)."
if [ "$dry" = 1 ]; then
  echo "dry-run: nada foi criado."
  exit 0
fi

if docker container inspect "$TARGET" >/dev/null 2>&1; then
  echo "ERRO: $TARGET já existe. Remova-o você mesmo (docker rm -f $TARGET) e rode de novo; o script não apaga nada." >&2
  exit 3
fi

pw="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
docker run -d --name "$TARGET" -e POSTGRES_USER="$DB_USER" -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB="$DB_NAME" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$TARGET" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1 && break
  sleep 1
done
gzip -dc "$file" | docker exec -i "$TARGET" psql -v ON_ERROR_STOP=1 -q -U "$DB_USER" -d "$DB_NAME" >/dev/null
echo "restaurado em $TARGET. Conferir: docker exec -it $TARGET psql -U $DB_USER -d $DB_NAME"
echo "Descartar quando quiser: docker rm -f $TARGET"
