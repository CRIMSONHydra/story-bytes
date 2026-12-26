# Stage 1: Build
FROM node:26-bookworm-slim AS build
# Node 25+ no longer bundles corepack; pnpm's version comes from package.json#packageManager.
RUN npm install -g corepack@0.37.0 && corepack enable
WORKDIR /app

# Install dependencies (cached layer)
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN pnpm install --frozen-lockfile

# Compile backend TS → JS
COPY backend/ backend/
RUN pnpm --filter backend build

# Build frontend
COPY frontend/ frontend/
RUN pnpm --filter frontend build

# Stage 2: Production runtime
FROM node:26-bookworm-slim
# supervisor brings the system python3 it needs; the ingestion scripts use uv's own interpreter.
RUN apt-get update && apt-get install -y --no-install-recommends \
    nginx supervisor wget ca-certificates \
    tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*
# Pinned uv, on the system path so the unprivileged user can run it.
COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /uvx /usr/local/bin/
# The interpreter and environment are built once, here. At run time uv must not sync (the files are
# read-only to the app user) and only needs a writable cache.
ENV UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    UV_CACHE_DIR=/tmp/uv-cache
# Node 25+ no longer bundles corepack; pnpm's version comes from package.json#packageManager.
RUN npm install -g corepack@0.37.0 && corepack enable
WORKDIR /app

# Install production Node dependencies (backend only; the frontend is static files)
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN pnpm install --frozen-lockfile --prod --filter backend

# Copy compiled backend
COPY --from=build /app/backend/dist backend/dist

# Copy frontend static bundle
COPY --from=build /app/frontend/dist frontend/dist

# Copy database migrations and ingestion scripts
COPY db/ db/
COPY ingestion/ ingestion/
# Install the pinned, production-only ingestion env from the committed lockfile (M3, F6). Scripts run
# via `uv run --project ingestion python ...` (see backend pythonRunner) against this synced env.
RUN uv sync --locked --no-dev --project ingestion && rm -rf /tmp/uv-cache
ENV UV_NO_SYNC=1 UV_NO_DEV=1

# The backend runs as `app` (uid 1000 unless APP_UID says otherwise, see docker/start.sh). The node
# image's own uid 1000 user is replaced.
RUN userdel --remove node \
    && groupadd --gid 1000 app \
    && useradd --uid 1000 --gid app --create-home --shell /usr/sbin/nologin app \
    && mkdir -p dataset processed data \
    && chown app:app dataset processed data

# Copy Docker configs
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/supervisor.conf /etc/supervisor/conf.d/supervisor.conf
COPY docker/start.sh /start.sh

# Remove default nginx site
RUN rm -f /etc/nginx/sites-enabled/default

VOLUME ["/app/dataset", "/app/processed", "/app/data"]
EXPOSE 80

# start-period covers waiting for the database and running migrations.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
    CMD wget --no-verbose --tries=1 --spider http://127.0.0.1/health || exit 1

ENTRYPOINT ["/start.sh"]
