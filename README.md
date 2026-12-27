# Story Bytes

Local-first toolkit for reading novels (EPUB) and comics (CBZ/CBR) with a **spoiler-aware** AI companion. Ingest a story, embed it with Gemini, and chat, summarize, or get a catch-me-up recap — the assistant only ever references content up to your current chapter, so it never spoils what's ahead.

### Key capabilities

- **Spoiler-safe RAG chat** — three modes (recall, foreshadowing analysis, theory), grounded answers with citations, a confidence signal, and a fail-closed spoiler guard. Retrieval is bounded server-side by your reading position.
- **Catch-me-up recap** — a "story so far" up to chapter N, with opt-in, spoiler-safe foreshadowing emphasis (setup + a vetted hint; the payoff is never revealed).
- **Chapter-versioned knowledge graph** — entities, relationships, events, and plot threads, all gated so an unrevealed entity is a 404, not a leak. Browsable in an interactive graph UI.
- **Reading position** — the chapter you are on and the furthest you have read are tracked separately and can be edited; the spoiler boundary defaults to the furthest.
- **Multi-profile** — local reader profiles; reading progress and chat scope follow the selected profile.
- **Optional accounts** — `AUTH_MODE=accounts` adds login and private libraries.
- **Async self-serve ingestion** — upload an EPUB/CBZ/CBR/**TXT/MD/PDF**; the pipeline (extract → embed → tag/enrich images) runs in the background with live progress. Manage chapters (rename, reorder, front-matter, paste-append) with a pre-flight cost estimate.
- **Break-less uploads are confirmed** — a file with no chapter breaks waits until you say whether it is the next chapter of a story or a new volume.
- **Character cast + AI portraits** — spoiler-safe generated portraits (Nano-Banana) built only from appearance facts revealed up to your chapter; cached, capped, private.
- **Fan theories** — paste a theory; it's classified so only parts about chapters you've read can ever surface in theory-mode chat (default-deny). Internet fetching is intentionally not shipped (ToS) — paste covers it.
- **Operable** — structured error envelope + request ids, pino logging, admin auth, rate limits, and read-time LLM cost accounting.

## Quick Start (Docker)

```bash
cp .env.example .env    # Add your API keys
./build.sh              # Build Docker images
./run.sh                # Start app + DB → http://localhost (this machine only)
```

Or run the pre-built image from Docker Hub (tags `latest` and `sha-<short commit>`):

```bash
docker pull naverdo/story-bytes:latest
APP_IMAGE=naverdo/story-bytes:latest docker compose up --no-build
```

**Caveat:** `latest` on Docker Hub changes only when CI pushes from `master`. Until it has pushed an image
built from this code, `latest` is an older build that does not match this README, so build locally.

The library starts empty. `scripts/seed_demo.sh` downloads a public-domain book from Project Gutenberg
and uploads it (needs a real `GEMINI_API_KEY`).

## Quick Start (Dev)

```bash
pnpm install
./run.sh --dev          # Hot reload → http://localhost:5173
```

## Architecture

```
┌─────────────────────────────────┐
│  docker compose                 │
│                                 │
│  ┌──────────┐   ┌───────────┐  │
│  │ db       │   │ app       │  │
│  │ PG 19 +  │◄──│ nginx :80 │  │
│  │ pgvector │   │ express   │  │
│  └──────────┘   │ python    │  │
│                 └───────────┘  │
└─────────────────────────────────┘
```

- **Prod:** `docker compose up` — nginx on port 80, PostgreSQL in container
- **Dev:** `./run.sh --dev` — backend :5001 + frontend :5173, local PostgreSQL

## Tech Stack

| Concern            | Choice                                                      |
|--------------------|-------------------------------------------------------------|
| Backend API        | Express 5 + TypeScript (Node 26+)                           |
| Frontend           | React 19 + TypeScript via Vite (Rolldown)                   |
| Data Pipelines     | Python 3.14+ (managed via `uv`, `pyproject.toml` + `uv.lock`)|
| Database           | PostgreSQL 19 in Docker (18+ locally) with `pgvector`; migrations via node-pg-migrate |
| Embeddings         | Google Gemini `gemini-embedding-2` (1536-dim MRL)           |
| LLM                | Google Gemini `gemini-3.8-flash` (main), `gemini-3.5-flash-lite` (lite); graph extraction: `gemini-4-helium`, chosen from `docs/model-trial-2026-12.md`; override via env |
| Image generation   | Google Gemini `gemini-nano-banana-3`                        |
| Vector Search      | pgvector HNSW cosine similarity                             |
| Async jobs         | pg-boss (background ingestion/enrichment)                   |
| Logging / limits   | pino + pino-http, express-rate-limit                        |
| Container          | Docker Compose (app + DB)                                   |
| CI/CD              | GitHub Actions (lint · build · drift check · tests · image smoke) |

## Repo Layout

```
backend/          Express API (TypeScript)
frontend/         React + Vite client
ingestion/        Python pipelines (extraction, loading, embeddings, knowledge graph)
eval/             Spoiler-leak and helpfulness harness (manual)
db/               SQL schema & migrations
docker/           nginx, supervisor, start script
scripts/          Schema drift check, PostgreSQL volume upgrade, demo seed
data/             Asset store (DATA_DIR): story images, portraits, pending uploads (git-ignored)
dataset/          Source EPUBs/comics for command-line ingestion (git-ignored)
processed/        JSON output from ingestion (git-ignored)
```

## Prerequisites

### Docker (recommended)

| Tool | Version | Purpose |
|------|---------|---------|
| Docker | 24+ | Container runtime |
| Docker Compose | v2+ | Multi-container orchestration |

### Local Development

| Tool | Version | Purpose |
|------|---------|---------|
| Node.js | 26+ | Backend API & frontend build |
| [pnpm](https://pnpm.io/) | 12+ | Package management |
| Python | 3.14+ | Data ingestion pipelines |
| [uv](https://github.com/astral-sh/uv) | 0.14 | Python package/venv manager |
| PostgreSQL | 18+ | Primary database (local dev only) |
| pgvector | 0.8+ | Vector similarity search extension |

### API Keys (in `.env`)

| Key | Source | Purpose |
|-----|--------|---------|
| `GEMINI_API_KEY` | [Google AI Studio](https://aistudio.google.com/apikey) | Embeddings + LLM generation |
| `ADMIN_TOKEN` _(optional)_ | you choose | If set, `/api/admin/*` requires `Authorization: Bearer <token>` (unset ⇒ open, with a boot warning) |
| `HOST` _(optional)_ | you choose | Listen address, default `127.0.0.1`. `0.0.0.0` exposes the API to your network (in `local` mode it has no user authentication) |
| `AUTH_MODE` _(optional)_ | you choose | `local` (default, no login) or `accounts` (login and private libraries), see [Accounts](#accounts-optional) |
| `SIGNUP_ENABLED` _(optional)_ | you choose | `true` allows `POST /api/auth/signup` in accounts mode; off by default |
| `CORS_ORIGINS` _(optional)_ | you choose | Comma-separated browser origins allowed cross-origin; default is the Vite dev server and `http://localhost` |
| `ALLOWED_HOSTS` _(optional)_ | you choose | Extra host names the API answers to. **Required for a public or LAN deploy** (loopback and `CORS_ORIGINS` hosts are always allowed) |
| `TRUST_PROXY` _(optional)_ | you choose | Proxy hops in front of the API, default `1` (bundled nginx); `2` with a TLS proxy in front of it |
| `BIND_ADDRESS` _(Docker, optional)_ | you choose | Address port 80 is published on, default `127.0.0.1` |
| `APP_UID` / `APP_GID` _(Docker, optional)_ | `id -u` / `id -g` | User the backend runs as, default `1000`; match the owner of `./data` |

Optional model/logging overrides (`GEMINI_MAIN_MODEL`, `GEMINI_EMBEDDING_DIMS`, `LOG_LEVEL`, …) are documented in `.env.example`.

## Accounts (optional)

By default (`AUTH_MODE=local`) there is no login: one library, several reading profiles. With
`AUTH_MODE=accounts`:

- Everything under `/api` except `/api/auth/*` needs a session (`/health` stays open).
  `POST /api/auth/signup` (only with `SIGNUP_ENABLED=true`; passwords of 12+ characters),
  `POST /api/auth/login` (10 tries per 15 minutes per address and email), `POST /api/auth/logout`,
  `GET /api/auth/me`, and `GET /api/auth/config` (`{authMode, signupEnabled}`, for the login page).
  The web app shows a login page (with a signup link only when signup is enabled). Passwords are stored as argon2id hashes; the session cookie is httpOnly,
  SameSite=Lax, `Secure` in production, and lasts 30 days from last use.
- Each account's library is private: stories, series, progress, profiles, jobs, images and traces.
  Another account's id answers 404, and uploading the same file makes your own copy.
- Every account manages its own library: upload, confirm and cancel its jobs, edit and delete its
  chapters and stories, backfill, generate portraits. The paths are unchanged (several are still under
  `/api/admin/`). `ADMIN_TOKEN` is not used.
- The first account to sign up is the administrator. Only it can see every account's usage
  (`GET /api/admin/usage`; others get their own from the same path), list every account's jobs
  (`GET /api/admin/jobs?scope=all`: ids, state and owner, nothing about the upload), cancel any job,
  and read RAG traces of its own stories. It cannot read or change another account's library.
- Rate limits and the daily portrait cap (`IMAGE_GEN_DAILY_CAP`) are per account, and the
  administrator's `GET /api/admin/usage?groupBy=account` reports token usage per account.
- While signup is enabled, signing up with a registered email answers 409, so anyone can learn whether
  an email has an account. Leave `SIGNUP_ENABLED` off except while creating accounts.
- **Plain HTTP (for example on a LAN):** the session cookie is `Secure` in production (the Docker
  image), so browsers drop it over `http://` on any host but localhost and login appears not to stick.
  Put HTTPS in front, or set `COOKIE_SECURE=false` knowing that cookies and passwords then cross the
  network unencrypted. The server warns at boot when nothing in its configuration suggests HTTPS.
- Signup is limited to 5 an hour per address. Logging in again ends the session the browser presented.
- There is no billing or per-account quota beyond the rate limits and portrait cap, so keep signup
  closed on a server others can reach.

Apply the migrations first (`pnpm build && node backend/dist/scripts/migrate.js`, which reads the root
`.env`; Docker does this at every start).
Books loaded from the command line go to the local account unless
`load_to_db.py --account-id <uuid>` says otherwise.

**Your existing library** belongs to the built-in local account, which cannot be logged into, so it is
not visible after switching. Sign up, then hand it to your account (back up first; there is no command
to move it back):

```bash
pnpm --filter backend accounts:claim-local -- --email you@example.com
# in Docker:  docker compose exec -u app app node backend/dist/scripts/claimLocal.js --email you@example.com
```

It moves stories, profiles (with their reading progress), jobs and usage in one transaction. The
built-in default profile stays behind for local mode; your account gets a copy that takes over its
progress, notes and theories. It refuses an unknown email, a library with an upload, backfill or theory
still queued or running, or a file the account already has, and running it again does nothing.

Images a browser fetched before the claim can stay in its cache for up to a day.

Moving back to `local` mode shows only the local account's library, never another account's.

## Getting Started

### Option A: Docker (recommended)

The `app` container waits for the database, applies `db/migrations/` and then starts the backend (as the
unprivileged `app` user) and nginx. Upgrading is `git pull && docker compose up -d --build`; see below
for the one-off step an install from before PostgreSQL 19 needs.

```bash
# 1. Set up environment
cp .env.example .env
# Edit .env with your API keys

# 2. Build and run
./build.sh    # Builds Docker images
./run.sh      # Starts app + DB → http://localhost

# 3. Ingest content via admin page
# Navigate to http://localhost → Admin tab → Upload EPUB/CBZ
```

#### Upgrading an install from before PostgreSQL 19

Do these in order. Older images kept images and portraits **inside the container**, which
`docker compose down` or a rebuild throws away, so copy them out first:

```bash
git pull
docker compose stop
mkdir -p data/generated
docker compose cp app:/app/data/. ./data/                 # skip whichever says "no such file"
docker compose cp app:/app/generated/. ./data/generated/
docker compose down                                       # never with -v: that deletes the database
scripts/upgrade_pg_volume.sh --dry-run                    # checks the volume, changes nothing
scripts/upgrade_pg_volume.sh                              # PostgreSQL 18 volume -> 19
docker compose up -d --build                              # applies the migrations on start
```

**Fan theories from an old install.** If your database is older than chapter-scoped theories (its
`external_knowledge` table has no `max_chapter_order` column), the first start deletes every stored
theory: none can be checked for spoilers. The upgrade script's dump in `backups/` still holds them, so
keep that file if you want the text:
`docker compose exec -T db pg_restore --data-only -t external_knowledge -f - < backups/<file>.dump > theories.sql`

If your `.env` set `DATA_DIR`, images and pending uploads are in that folder instead (a relative one is
under `/app`): copy it too, with `docker compose cp app:/app/<DATA_DIR>/. ./data/`, and check that
`data/` holds what you expect **before** `docker compose down`. The new setup always uses `/app/data`.

The upgrade script dumps the database to `backups/`, moves the old cluster to `pg18-backup/` inside
the same volume, restores into a new PostgreSQL 19 cluster and compares row counts. It deletes nothing;
remove both copies yourself once you are satisfied.

The first start after upgrading runs every migration over your existing database. Stored vectors and
reader edits are kept, as are fan theories saved with a chapter scope. Chapters still titled like front
matter ("Cover", "Color Inserts", …) are flagged as such once; unflag any you want back in chapter
management. Character pages and galleries stay ordinary chapters. Pictures from colour inserts, which show
later scenes, can turn up in answers once you have read the volume's last chapter.

**Databases from before 1536-dimension embeddings** (768-dim vectors): the migrations delete every old
vector, and fan theories saved without a chapter scope, since neither can be converted. Re-embed the text
afterwards, or search finds nothing:

```bash
uv run --project ingestion python ingestion/backfill_embeddings.py --all
# in Docker:  docker compose exec -u app app uv run --project ingestion python ingestion/backfill_embeddings.py --all
```

Image vectors are filled in when a book is loaded again with image tagging (`load_to_db.py --tag-images`,
default diff mode; an upload through the Admin page does this). Paste lost theories again.

#### Reaching it from other machines

Port 80 is published on `127.0.0.1` only. For a LAN or public deploy set all three in `.env`, then
`docker compose up -d`:

```bash
BIND_ADDRESS=0.0.0.0
ALLOWED_HOSTS=192.168.1.20            # the name(s) or address(es) people type
CORS_ORIGINS=http://192.168.1.20      # the origin(s) the page is served from
```

In `local` mode there is no login: anyone who can reach the port can use the whole library, so set
`ADMIN_TOKEN` or use `AUTH_MODE=accounts` (see [Accounts](#accounts-optional) about plain HTTP).

#### Command-line tools in the container

Run them as the app user so the files they write stay readable by the backend:
`docker compose exec -u app app uv run --project ingestion python ingestion/...`

### Option B: Local Development

```bash
# 1. Environment
cp .env.example .env
# Edit .env — set DB_PORT=5433, API keys

# 2. Install dependencies
pnpm install
uv sync --project ingestion          # installs the locked Python env

# 3. Database — apply migrations (node-pg-migrate)
sudo service postgresql start
cd backend && DATABASE_URL=postgresql://postgres:1234321@localhost:5433/postgres pnpm migrate:up && cd ..

# 4. Run with hot reload
./run.sh --dev
# Backend: http://localhost:5001
# Frontend: http://localhost:5173
```

Schema changes go in `db/migrations/` (safe to replay: guard every statement) and are mirrored into
`db/schema.sql`, the readable reference. `scripts/check_schema_drift.sh <server url>` checks both.

### Ingest Content

The simplest path is the **Admin page** (http://localhost → Admin): upload an EPUB/CBZ/CBR/TXT/MD/PDF and
watch the async job progress. When a file has no chapter breaks, the page asks whether it is the next
chapter of a story or a new volume; unanswered uploads stay in a pending list for 7 days. If a confirmed
load fails after writing content, it can only be resumed into the same target. Or run the pipeline steps directly under the locked project env:

```bash
uv run --project ingestion python ingestion/epub/extract_epub.py dataset/<book_folder> -o processed -v
uv run --project ingestion python ingestion/load_to_db.py processed/<filename>.json \
  --source-path dataset/<book_folder>/<book>.epub --tag-images
uv run --project ingestion python ingestion/enrich_images.py --all
```

The loader identifies a story by the hash of `--source-path`, so two files with the same name are two
stories. Images are copied to `$DATA_DIR/stories/<story_id>/assets/` (default `data/`) and served from there;
uploads are not kept in `dataset/`. Generated portraits live in `$DATA_DIR/generated/`. **Back up `data/`** (or the directory your `DATA_DIR` names)
(Docker Compose mounts `./data:/app/data`). Portraits from the old `generated/` folder are moved on the first
server start; one whose file is lost is rendered again on the next request (within `IMAGE_GEN_DAILY_CAP`,
which counts every generation started, including forced and failed ones). Stories loaded before the asset
store are still served from the EPUB named by `stories.epub_path`; there is no filename search, so a legacy
story with an empty `epub_path` needs re-ingesting. `--mode diff`
(default) writes only new or changed chapters and resumes missing embeddings; `replace` rewrites all;
`append` only adds missing chapter orders. `--append-to-story <uuid>` adds a one-chapter file to the end
of a story, and `--volume-number` / `--series-title` set series grouping.

**Series order** is `volume_number` alone. Only volumes with a lower number than the one being read count as
already read; a volume without a number sees nothing before it and is never counted as earlier. Fix a
story's series or number with `PATCH /api/admin/stories/:storyId`
(`{"seriesTitle": "...", "volumeNumber": 2}`; either field may be omitted, `null` clears it).

**The knowledge graph is series-wide.** Graph extraction links a character to the same one in earlier
volumes, and readers see prior volumes in full plus the current one up to their chapter. To link volumes
extracted earlier, or after renumbering, without any model calls:
`uv run --project ingestion python ingestion/graph/extract_graph.py --story-id <uuid> --relink-series`.

Renumbering or regrouping a volume (the `PATCH` above, which then answers `needsRelink: true`, or a
re-ingest with a different `--volume-number` / `--series-title`) and
reordering or deleting chapters **drop** the series' links, so a name cannot merge two characters before
the story reveals it. They show as separate characters until you run `--relink-series` or the backfill
(`POST /api/admin/stories/:storyId/backfill`). Either covers one series: after moving a volume to another
series, run it for a volume of the new series and for one left in the old. A backfill also names the
characters in any image that has none yet (needed once after upgrading, which clears the earlier names).

Known limitation: a returning character who is introduced by a description and only named later in a
volume is not linked to their earlier self.
Nor is one known by a title and a single name ("Lord Greyrat"), since that could be any family member.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check (includes DB status) |
| GET | `/api/stories` | List all stories |
| GET | `/api/stories/:id` | Get story by ID |
| GET | `/api/stories/:storyId/chapters` | Get chapters (filters front-matter) |
| GET | `/api/chapters/:id` | Get chapter with content blocks |
| POST | `/api/chat` | RAG-powered Q&A (spoiler-aware; recall/foreshadowing/theory; `storyId` required) |
| POST | `/api/stories/:storyId/summarize` | Generate chapter summary |
| GET | `/api/stories/:storyId/recap` | Catch-me-up recap (`?upToChapter=N&foreshadow=1`) |
| GET | `/api/stories/:storyId/graph` · `/entities` · `/threads` · `/api/entities/:id?storyId=` | Spoiler-gated, series-wide knowledge graph (M15) |
| GET/POST | `/api/stories/:id/cast` · `/entities/:id/image` · `/generated-images/:id` | Cast + spoiler-safe AI portraits (M17) |
| POST/GET | `/api/stories/:id/theories` · `/api/theories/:id` | Fan-theory submit (async classify) + poll (M19) |
| GET/POST/PATCH/DELETE | `/api/stories/:id/chapters/manage` · `/api/stories/:id/chapters` (+ `/estimate`, `/reorder`) · `/api/chapters/:id` | Chapter management + paste-append (M13); append returns 202 + `jobId` and embeds in the background |
| GET | `/api/assets/:assetId/image` · `/api/stories/:storyId/image?path=...` | Serve images |
| GET/PUT | `/api/stories/:storyId/progress` | Current position and furthest chapter read (per profile) |
| GET | `/api/stories/:storyId/series-chapters` · `/api/series` | Cross-volume / series listing |
| GET/POST/PUT/DELETE | `/api/users`, `/api/users/:id` | Profiles CRUD (M4) |
| POST/GET | `/api/auth/signup` · `/login` · `/logout` · `/me` · `/config` | Accounts (see above) |
| POST | `/api/admin/ingest` | **Async** upload → `202 {jobId}` (M5); optional `seriesTitle`, `volumeNumber`, `targetStoryId`, `title` |
| POST | `/api/admin/jobs/:jobId/confirm` | A file without chapter breaks waits (`awaiting_confirmation`): `{as:'chapter', storyId, title?}` or `{as:'volume', seriesTitle?, volumeNumber?}` |
| GET | `/api/jobs/:jobId` | Ingest job status + progress events (M5); script stderr only for admins |
| POST | `/api/admin/jobs/:jobId/cancel` | Cancel a queued or running job (stops its script) |
| GET | `/api/admin/stories` · `/api/admin/jobs` · `/api/admin/usage` | Admin: stories · jobs · LLM cost |
| PATCH | `/api/admin/stories/:storyId` | Admin: set series title / volume number |
| DELETE | `/api/admin/stories/:storyId` | Admin: delete story |

While a job is queued or running for a story, edits that renumber its chapters or change its series
answer `409 STORY_BUSY`.

`/api/admin/*` requires `Authorization: Bearer $ADMIN_TOKEN` when `ADMIN_TOKEN` is set. All errors use a
single envelope: `{ error: { code, message, details?, requestId } }`.

## Scripts

| Script | Description |
|--------|-------------|
| `./build.sh` | Build Docker images |
| `./build.sh --dev` | Install deps + compile TypeScript locally |
| `./run.sh` | Run via Docker Compose (port 80) |
| `./run.sh --dev` | Run dev servers with hot reload |

## Development

### Running Tests

```bash
pnpm test                                              # backend (684) + frontend (228) via pnpm -r
uv run --project ingestion python -m pytest ingestion/tests/ -v   # Python tests (822)
# set TEST_DATABASE_URL to include the real-Postgres loader tests (throwaway story_bytes_py_* database)
pnpm lint                                              # Lint both packages (zero-warning policy)
pnpm build                                             # Type-check + build both
```

Backend tests use Vitest + Supertest (`backend/src/__tests__/`); frontend uses Vitest + React Testing
Library + jsdom (`*.test.tsx` beside the code).

The real-Postgres integration suite (`backend/src/__integration__/`, spoiler canary sweep) creates and drops
its own `story_bytes_it_*` database on the given server (271 tests), and skips when `TEST_DATABASE_URL` is unset:

```bash
TEST_DATABASE_URL=postgresql://postgres:<password>@localhost:5433/postgres pnpm --filter backend test:integration
```

### Evaluating spoiler safety

`eval/run_eval.py` probes a running server with a real Gemini key and grades the answers (not part of CI).
Exit 0 passes, 1 means a leak or too little help, 2 means the run could not be judged. See
[`eval/README.md`](eval/README.md).

### CI/CD

GitHub Actions (actions pinned by commit) runs on pushes to `master` and `feat/**`, on pull
requests, and on manual dispatch:
1. **test** — lint → build → migration replay and schema drift check → unit tests →
   ruff over `ingestion/` and `eval/` → integration tests → Python tests
2. **image** — build the image once, start it with `docker compose`, assert it migrated, the job queue
   started, the ingestion environment works as the app user and the API contract holds
3. On `master` only, push that same image to Docker Hub as `sha-<short>` and `latest`
