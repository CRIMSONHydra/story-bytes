#!/usr/bin/env bash
# Container entrypoint. Runs as root only to prepare the mounted folders and to start supervisor
# (nginx needs port 80); migrations and the backend run as the unprivileged `app` user.
set -euo pipefail

APP_UID="${APP_UID:-1000}"
APP_GID="${APP_GID:-1000}"
if [[ "$APP_UID" == "0" || "$APP_GID" == "0" ]]; then
    echo "ERROR: APP_UID and APP_GID must not be 0." >&2
    exit 1
fi
# Match the host user who owns the bind mounts.
if [[ "$(id -g app)" != "$APP_GID" ]]; then groupmod --non-unique --gid "$APP_GID" app; fi
if [[ "$(id -u app)" != "$APP_UID" ]]; then usermod --non-unique --uid "$APP_UID" app; fi

as_app() { setpriv --reuid=app --regid=app --init-groups env HOME=/home/app USER=app "$@"; }

for dir in /app/dataset /app/processed /app/data; do
    mkdir -p "$dir"
    # Entries owned by root, by user or group, are folders Docker created or files written by older
    # images that ran as root: they are handed to `app`. Everything else is left alone.
    find "$dir" -xdev \( -user root -o -group root \) -exec chown --no-dereference app:app {} + \
        || echo "WARNING: could not change ownership under $dir" >&2
    if ! as_app test -w "$dir"; then
        echo "WARNING: $dir is not writable by uid $APP_UID; set APP_UID/APP_GID to its owner." >&2
    fi
done

cd /app
echo "Applying database migrations..."
as_app node backend/dist/scripts/migrate.js

exec /usr/bin/supervisord -c /etc/supervisor/conf.d/supervisor.conf
