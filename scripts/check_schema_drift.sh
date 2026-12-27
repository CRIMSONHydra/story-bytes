#!/usr/bin/env bash
# Prove that db/migrations and db/schema.sql agree and that migrating is safe to repeat.
# Creates two throwaway databases on the given server and drops them again:
#   a) empty database, every migration            (the reference)
#   b) database built from schema.sql             -> must equal (a)
#   b') (b), then every migration replayed on it   -> must still equal (a)
#   c) (a) migrated again                         -> must still equal (a)
#
# Usage: scripts/check_schema_drift.sh [server-url]     (default: $DATABASE_URL)
# PG_DUMP overrides the pg_dump command when the local client is older than the server, e.g.
#   PG_DUMP="docker exec <container> pg_dump"
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_URL="${1:-${DATABASE_URL:-}}"
[[ -n "$SERVER_URL" ]] || { echo "Usage: $0 <postgres server url>" >&2; exit 2; }
read -r -a PG_DUMP_CMD <<< "${PG_DUMP:-pg_dump}"

suffix="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
MIGRATED="story_bytes_mig_${suffix}_a"
BOOTSTRAPPED="story_bytes_mig_${suffix}_b"
WORK="$(mktemp -d)"

# The server URL with its database name replaced (query string kept).
url_for() {
  node -e 'const u = new URL(process.argv[1]); u.pathname = "/" + process.argv[2]; console.log(u.href)' \
    "$SERVER_URL" "$1"
}
sql() { psql "$1" -v ON_ERROR_STOP=1 -q "${@:2}"; }

cleanup() {
  for db in "$MIGRATED" "$BOOTSTRAPPED"; do
    sql "$SERVER_URL" -c "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null || true
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

migrate() {
  DATABASE_URL="$(url_for "$1")" pnpm --silent --filter backend migrate:up >"$WORK/migrate.log" 2>&1 || {
    cat "$WORK/migrate.log" >&2
    exit 1
  }
}

# Schema only, without what legitimately differs: the migration ledger, comments, psql settings, and
# the order of columns (ADD COLUMN appends; schema.sql may declare the same column elsewhere).
dump() {
  "${PG_DUMP_CMD[@]}" --schema-only --no-owner --no-privileges --no-comments \
    -T 'schema_migrations*' "$(url_for "$1")" |
    grep -Ev '^(--|SET |SELECT pg_catalog\.set_config|\\(un)?restrict |$)' |
    awk '
      function flush(   i, j, tmp) {
        for (i = 2; i <= n; i++) {
          tmp = body[i]
          for (j = i - 1; j >= 1 && body[j] > tmp; j--) body[j + 1] = body[j]
          body[j + 1] = tmp
        }
        for (i = 1; i <= n; i++) print body[i]
        n = 0
      }
      /^CREATE TABLE / && /\($/ { inside = 1; print; next }
      inside && /^\)/ { flush(); inside = 0; print; next }
      inside { sub(/,$/, ""); body[++n] = $0; next }
      { print }
    '
}

same() {
  dump "$1" >"$WORK/actual.sql"
  if ! diff -u "$WORK/reference.sql" "$WORK/actual.sql"; then
    echo "SCHEMA DRIFT: $2" >&2
    exit 1
  fi
  echo "ok: $2"
}

applied() { sql "$(url_for "$1")" -At -c 'SELECT COUNT(*) FROM schema_migrations'; }

sql "$SERVER_URL" -c "CREATE DATABASE $MIGRATED" -c "CREATE DATABASE $BOOTSTRAPPED"
expected="$(find db/migrations -name '*.sql' | wc -l)"

migrate "$MIGRATED"
[[ "$(applied "$MIGRATED")" -eq "$expected" ]] || { echo "not every migration was recorded" >&2; exit 1; }
dump "$MIGRATED" >"$WORK/reference.sql"
grep -q '^CREATE TABLE public.stories' "$WORK/reference.sql" || { echo "empty schema dump" >&2; exit 1; }
echo "ok: (a) empty database migrates ($expected migrations)"

sql "$(url_for "$BOOTSTRAPPED")" -f db/schema.sql >/dev/null
same "$BOOTSTRAPPED" "schema.sql matches the migrations"

migrate "$BOOTSTRAPPED"
[[ "$(applied "$BOOTSTRAPPED")" -eq "$expected" ]] || { echo "replay did not record every migration" >&2; exit 1; }
same "$BOOTSTRAPPED" "(b) replay over a schema.sql database"

migrate "$MIGRATED"
[[ "$(applied "$MIGRATED")" -eq "$expected" ]] || { echo "second run changed the ledger" >&2; exit 1; }
same "$MIGRATED" "(c) already-migrated database"
