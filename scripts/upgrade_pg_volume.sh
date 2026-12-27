#!/usr/bin/env bash
# Move a Docker database volume created by PostgreSQL 18 to PostgreSQL 19.
#
# Usage: scripts/upgrade_pg_volume.sh [--dry-run] [--yes] [volume]
#   volume    default: <compose project>_pgdata (the project is the folder name, or
#             COMPOSE_PROJECT_NAME)
#   --dry-run check the volume and print what would happen; changes nothing
#   --yes     do not ask for confirmation
#
# Run `docker compose down` (without -v) first. Nothing is deleted: the database is dumped under
# backups/ (readable by you only), the old cluster stays in the volume (moved to pg18-backup/), and the
# new one is restored beside it. DB_PASSWORD and DB_NAME are read the way `docker compose` reads them
# (the environment, else .env).
set -euo pipefail
cd "$(dirname "$0")/.."

OLD_IMAGE="pgvector/pgvector:pg18"
NEW_IMAGE="pgvector/pgvector:1.0.0-pg19"

die() { echo "ERROR: $*" >&2; exit 1; }

DRY_RUN=0
ASSUME_YES=0
VOLUME=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    -*) die "unknown option $arg" ;;
    *) VOLUME="$arg" ;;
  esac
done

command -v docker >/dev/null || die "docker is not installed"
# Compose's own reading of .env and the environment (quoting, comments, interpolation), so that the new
# cluster gets exactly the password the app will present.
settings="$(docker compose config --environment)" \
  || die "docker compose could not resolve the settings (see above; --environment needs a recent Compose)"
setting() { sed -n "s/^$1=//p" <<<"$settings" | tail -n 1; }

project="$(setting COMPOSE_PROJECT_NAME)"
[[ -n "$project" ]] || project="$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
VOLUME="${VOLUME:-${project}_pgdata}"
DB_NAME="$(setting DB_NAME)"
DB_NAME="${DB_NAME:-postgres}"
DB_PASSWORD="$(setting DB_PASSWORD)"
[[ -n "$DB_PASSWORD" ]] || die "DB_PASSWORD is not set (environment or .env)"

# Run one program on the volume, without starting a database.
on_volume() { docker run --rm -v "$VOLUME:/pg" --entrypoint "$1" "$OLD_IMAGE" "${@:2}"; }

# Whether a path exists in the volume. Any other failure is docker's, and ends the script.
in_volume() {
  local status=0
  on_volume test -e "$1" || status=$?
  [[ $status -le 1 ]] || die "docker could not read $VOLUME (see its error above)"
  return "$status"
}

# docker's own error stays visible: "no such volume" and "cannot reach the daemon" differ.
docker volume inspect "$VOLUME" >/dev/null || die "cannot inspect volume $VOLUME (see: docker volume ls)"
users="$(docker ps -q --filter "volume=$VOLUME")" || die "docker ps failed"
[[ -z "$users" ]] || die "$VOLUME is in use; run 'docker compose down' first"
if in_volume /pg/pg18-backup; then
  die "$VOLUME already has pg18-backup/ (upgraded before, or a failed attempt); not touching it"
fi
in_volume /pg/18/docker/PG_VERSION || die "$VOLUME does not hold a PostgreSQL 18 cluster; nothing to upgrade"
version="$(on_volume cat /pg/18/docker/PG_VERSION)" || die "could not read the cluster version"
[[ "$version" == "18" ]] || die "$VOLUME holds PostgreSQL $version, not 18"

DUMP="backups/${VOLUME}-$(date +%Y%m%d-%H%M%S).dump"
echo "Upgrade of volume $VOLUME (database $DB_NAME), PostgreSQL 18 -> 19:"
echo "  1. dump the database to $DUMP"
echo "  2. move the old cluster to pg18-backup/ inside the volume"
echo "  3. create a PostgreSQL 19 cluster in the volume and restore the dump"
echo "  4. compare row counts"
if [[ "$DRY_RUN" == 1 ]]; then
  echo "Dry run: nothing was changed."
  exit 0
fi
if [[ "$ASSUME_YES" != 1 ]]; then
  read -r -p "Continue? [y/N] " answer
  [[ "$answer" == "y" || "$answer" == "Y" ]] || die "aborted"
fi

OLD_CONTAINER="sb-pg18-upgrade-$$"
NEW_CONTAINER="sb-pg19-upgrade-$$"
MOVED=0
on_exit() {
  status=$?
  # Both were started with --rm, so stopping them is enough.
  docker stop "$OLD_CONTAINER" "$NEW_CONTAINER" >/dev/null 2>&1 || true
  if [[ $status != 0 && $MOVED == 1 ]]; then
    cat >&2 <<MSG

The upgrade failed. Your data is intact: the old cluster is in $VOLUME under pg18-backup/, and the
dump is $DUMP. To put the volume back as it was:
  docker run --rm -v $VOLUME:/pg --entrypoint mv $OLD_IMAGE /pg/19 /pg/pg19-failed   # if /pg/19 exists
  docker run --rm -v $VOLUME:/pg --entrypoint mv $OLD_IMAGE /pg/pg18-backup /pg/18/docker
MSG
  fi
}
trap on_exit EXIT

# Over TCP, which the temporary server used during first initialisation does not listen on.
wait_ready() {
  for _ in $(seq 1 60); do
    docker exec "$1" pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null && return 0
    sleep 1
  done
  docker logs "$1" >&2 || true
  die "PostgreSQL did not become ready"
}

row_counts() {
  docker exec "$1" psql -U postgres -d "$DB_NAME" -At -v ON_ERROR_STOP=1 -c "
    SELECT format('%s.%s %s', schemaname, tablename,
                  (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename),
                                                       false, true, '')))[1])
    FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1"
}

# The dump holds the whole library: nobody else on this machine may read it.
umask 077
mkdir -p backups
chmod 700 backups
docker run -d --rm --name "$OLD_CONTAINER" -v "$VOLUME:/var/lib/postgresql" \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" "$OLD_IMAGE" >/dev/null
wait_ready "$OLD_CONTAINER"
before="$(row_counts "$OLD_CONTAINER")"
docker exec "$OLD_CONTAINER" pg_dump -U postgres -Fc "$DB_NAME" > "$DUMP"
[[ -s "$DUMP" ]] || die "the dump is empty"
docker stop "$OLD_CONTAINER" >/dev/null
echo "Dumped to $DUMP"

on_volume mv /pg/18/docker /pg/pg18-backup
MOVED=1
docker run -d --rm --name "$NEW_CONTAINER" -v "$VOLUME:/var/lib/postgresql" \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB="$DB_NAME" "$NEW_IMAGE" >/dev/null
wait_ready "$NEW_CONTAINER"
docker exec -i "$NEW_CONTAINER" pg_restore -U postgres -d "$DB_NAME" --no-owner --exit-on-error < "$DUMP"
after="$(row_counts "$NEW_CONTAINER")"
[[ "$before" == "$after" ]] || { diff <(echo "$before") <(echo "$after") >&2 || true; die "row counts differ"; }
docker stop "$NEW_CONTAINER" >/dev/null
MOVED=0

echo "Done. Row counts match. Start the stack with: docker compose up -d"
echo "The old cluster (pg18-backup/ in the volume) and $DUMP can be deleted once you are satisfied."
