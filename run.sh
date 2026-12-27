#!/usr/bin/env bash
# Run Story Bytes.
# Usage: ./run.sh [--dev]
#   --dev   Run backend + frontend dev servers with hot reload (uses local DB)
#   (default) Run via docker compose (app + DB containers, port 80)

cd "$(dirname "$0")" || exit 1

if [[ "${1:-}" == "--dev" ]]; then
  stopping=""

  echo "Starting backend (http://localhost:5001)..."
  pnpm --filter backend dev &
  backend=$!

  echo "Starting frontend (http://localhost:5173)..."
  pnpm --filter frontend dev &
  frontend=$!

  # In a terminal, Ctrl+C reaches every process; signalling them again would make tsx SIGKILL the
  # backend before it has drained, so INT is only waited out. Without a terminal pnpm gives each
  # script a process group of its own and ignores INT, so it has to be told (once, with TERM).
  stop() {
    [[ -n "$stopping" ]] && return
    stopping=1
    kill -TERM "$backend" "$frontend" 2>/dev/null
  }
  if [[ -t 0 ]]; then trap ':' INT; else trap stop INT; fi
  trap stop TERM HUP

  # `wait` returns early when a trap runs, so wait until each process is really gone.
  wait_for() { while kill -0 "$1" 2>/dev/null; do wait "$1"; done; }

  wait_for "$backend"
  wait_for "$frontend"
else
  echo "Starting Story Bytes (http://localhost)..."
  docker compose up
fi
