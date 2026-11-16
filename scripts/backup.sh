#!/usr/bin/env bash
# Backup do banco do Biblo: pg_dump do container biblo_postgres -> Biblo/backups/biblo-<data>.sql.gz (14 mais recentes).
# Não lê .env: usa POSTGRES_USER/POSTGRES_DB do próprio container. Sai com erro se o dump vier vazio.
# Uso: bash scripts/backup.sh        (BIBLO_BACKUP_DIR e BIBLO_PG_CONTAINER só para testes)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${BIBLO_BACKUP_DIR:-$ROOT/backups}"
CONTAINER="${BIBLO_PG_CONTAINER:-biblo_postgres}"
KEEP=14

# O backup contém dados do usuário: nunca pode cair num caminho versionado.
mkdir -p "$DIR"
if git -C "$DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 && ! git -C "$DIR" check-ignore -q "$DIR/biblo-x.sql.gz"; then
  echo "ERRO: $DIR não está no .gitignore; recusando gravar backup dentro do Git." >&2
  exit 1
fi
umask 077

out="$DIR/biblo-$(date +%Y%m%d-%H%M%S).sql.gz"
tmp="$out.part"
trap 'rm -f "$tmp"' EXIT

docker exec "$CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip > "$tmp"

size="$(gzip -dc "$tmp" | wc -c)"
# O cabeçalho é lido em substituição de comando com `|| true`: em dump grande o `head` fecha o pipe, o gzip leva
# SIGPIPE e o pipefail reprovaria um backup bom.
header="$(gzip -dc "$tmp" 2>/dev/null | head -n 5 || true)"
if [ "$size" -lt 200 ] || ! printf '%s' "$header" | grep -q 'PostgreSQL database dump'; then
  echo "ERRO: o dump veio vazio ou inválido ($size bytes); nada foi mantido." >&2
  exit 1
fi
mv "$tmp" "$out"
trap - EXIT
echo "backup: $out ($size bytes de SQL)"

# Retenção: só arquivos biblo-*.sql.gz desta pasta; os $KEEP mais recentes ficam.
# shellcheck disable=SC2012
ls -1t "$DIR"/biblo-*.sql.gz 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do rm -f -- "$old"; done
