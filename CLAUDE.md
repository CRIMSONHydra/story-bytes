# CLAUDE.md — Story Bytes Development Guide

## Project Overview

Story Bytes is a full-stack RAG (Retrieval-Augmented Generation) application for spoiler-aware AI-powered story reading. Users read novels/comics chapter-by-chapter and chat with an AI that only references content up to their current chapter. Supports three chat modes: recall, foreshadowing analysis, and theory discussion.

## Monorepo Structure

```
story-bytes/
├── backend/            # Express 5 + TypeScript API
│   ├── src/
│   │   ├── controllers/    # HTTP handlers, one file per resource
│   │   ├── middleware/     # auth, adminAuth, identity, storyAccess, originGuard (host + cross-site
│   │   │                   # guards), rateLimits, errors, params (shared parsers), upload
│   │   ├── services/       # Business logic (see "Services" below)
│   │   ├── jobs/           # pg-boss queue, handlers/ (ingest, ingestContinue, embedChapter,
│   │   │                   # enrichStory, backfill, theorySubmit), timeouts, cancellation, shutdown,
│   │   │                   # startWithRetry
│   │   ├── scripts/        # migrate, claimLocal, smokeModels, modelTrial (+ trial/)
│   │   ├── db/, config/, types/
│   │   ├── __tests__/      # Unit tests (database and Gemini mocked)
│   │   ├── __integration__/ # Real-Postgres tests (throwaway database)
│   │   ├── app.ts, routes.ts, server.ts
│   ├── eslint.config.mjs
│   ├── vitest.config.mts
│   ├── vitest.integration.config.mts
│   └── tsconfig.json       # Strict TS
├── frontend/           # React 19 + Vite SPA
│   └── src/
│       ├── pages/          # StoryList, Reader, ChatPage, AdminPage (+ admin/), ChapterManager,
│       │                   # RecapPage, CastPage, GraphPage
│       ├── components/     # ChatInterface (+ chat/), ComicViewer, StoryGraph, EntityPanel,
│       │                   # ProfilePicker, ReadingPosition, TheorySubmit, auth/
│       ├── api/            # One module per resource; every request goes through client.ts
│       └── hooks/
├── ingestion/          # Python pipelines
│   ├── epub/, comic/       # EPUB and CBZ/CBR extraction (+ OCR)
│   ├── extract_text.py, extract_pdf.py, extractor_common.py, front_matter.py
│   ├── load_to_db.py       # Loader CLI (--mode diff|replace|append, --append-to-story, --source-path)
│   ├── loader/             # story identity, chapter sync, image store, resumable embedding
│   ├── graph/              # extraction, foreshadow linking, appearance facts, series.py, evidence.py
│   ├── external/           # fan-theory classification
│   ├── gemini.py           # every ingestion Gemini call (retry, usage rows)
│   ├── db.py, models.py, jsonl.py, enrich_images.py, backfill_embeddings.py
│   └── tests/
├── eval/               # Spoiler-leak and helpfulness harness (manual, live API; see eval/README.md)
├── db/
│   ├── schema.sql          # Full schema (reference; mirrors the migrations)
│   └── migrations/         # node-pg-migrate raw SQL, idempotent
├── docker/             # Container entrypoint (migrates at boot), nginx, supervisor
├── scripts/            # check_schema_drift.sh, upgrade_pg_volume.sh, seed_demo.sh
├── build.sh            # Docker images (or `--dev`: install + compile)
├── run.sh              # Docker Compose stack (or `--dev`: both dev servers with hot reload)
└── pnpm-workspace.yaml
```

### Services (`backend/src/services/`)

- **RAG:** `rag.ts`, `retrieval.ts` (all vector/keyword/image searches), `fusion.ts`, `contextBuilder.ts`,
  `promptBuilder.ts`, `generator.ts`, `rewrite.ts`, `llm.ts`, `answerGuard.ts` (future-entity guard),
  `readText.ts` (names already in the read text)
- **Spoiler scope:** `spoilerScope.ts` (boundary + `listSeriesVolumes`), `progress.ts`
- **Graph:** `graph.ts`, `seriesGraph.ts`, `seriesNodes.ts` (one node per character), `seriesLinks.ts`,
  `seriesNarrative.ts`, `recap.ts`, `canon.ts`, `imageGen.ts`, `generatedStore.ts`
- **Library and ingest:** `chapters.ts`, `chapterRemap.ts`, `chapterOrder.ts`, `chapterAppend.ts`,
  `appendSubmit.ts`, `ingestSubmit.ts`, `ingestConfirm.ts`, `pendingUploads.ts`, `pythonRunner.ts`,
  `storyBusy.ts`, `storyLock.ts`, `assetStore.ts`, `theories.ts`, `colorInserts.ts`
- **Accounts:** `accounts.ts`, `sessions.ts`, `passwords.ts`, `claimLocal.ts`, `libraryScope.ts`,
  `requestContext.ts`, `users.ts`
- **Operations:** `usage.ts`, `pricing.ts`, `tokens.ts`, `logger.ts`, `migrate.ts`, `paths.ts`

## Tech Stack

- **Package manager:** pnpm 12 (monorepo workspaces; overrides/build allow-list live in `pnpm-workspace.yaml`)
- **Backend:** Express 5, TypeScript 6.0 (capped by typescript-eslint), Node.js 26 (`.nvmrc`), Zod validation,
  pino logging, express-rate-limit, pg-boss (async jobs), argon2 password hashes
- **Frontend:** React 19, TypeScript 6.0, Vite 8, React Router 7
- **Database:** PostgreSQL 18+ on port 5433, with pgvector 0.8+ (HNSW cosine similarity); Docker/CI run
  `pgvector/pgvector:1.0.0-pg19` (the local dev cluster is upgraded separately)
- **LLM:** Google Gemini via @google/genai 3.x SDK — `gemini-3.8-flash` (main), `gemini-3.5-flash-lite`
  (lite, minimal thinking), `gemini-nano-banana-3` (image generation). Graph extraction: `gemini-4-helium`,
  chosen from `docs/model-trial-2026-12.md` (`GEMINI_GRAPH_MODEL`; unpriced in usage reports). Model IDs
  centralized in `backend/src/config/models.ts` + `ingestion/models.py`; manual live check:
  `pnpm --filter backend smoke:models`; paid model comparison: `pnpm --filter backend trial:models`.
- **Embeddings:** Gemini `gemini-embedding-2` (1536-dim MRL, in-prompt task instruction, auto-normalized)
- **Testing:** Vitest 5 + Supertest (backend: 684 unit, 271 integration) · Vitest + React Testing Library +
  jsdom (frontend: 228) · pytest (ingestion and eval: 822)
- **Linting:** ESLint 10 flat config + typescript-eslint + eslint-config-prettier (backend), react-hooks +
  react-refresh plugins (frontend), ruff (Python)
- **Styling:** Vanilla CSS only — **NO Tailwind CSS**
- **Ingestion:** Python 3.14, uv 0.14 (psycopg2, google-genai, ebooklib, BeautifulSoup4, pdfplumber,
  rarfile, pytesseract, Pillow)
- **Image serving:** asset store `<DATA_DIR>/stories/<id>/` (portraits in `<DATA_DIR>/generated/`); JSZip for
  legacy EPUB archives (`stories.epub_path`)

## Commands

```bash
# Install
pnpm install
uv sync --locked --project ingestion   # Python environment (pyproject.toml + uv.lock)

# Run
./run.sh                   # Docker Compose stack on http://localhost
./run.sh --dev             # Backend + frontend dev servers with hot reload
pnpm dev:backend           # tsx watch (http://localhost:5001)
pnpm dev:frontend          # Vite dev server (http://localhost:5173)

# Build and lint
pnpm build                 # Build backend + frontend
pnpm lint                  # Lint backend + frontend
uvx ruff@0.17.8 check ingestion eval

# Test
pnpm test                  # Unit suites (pnpm -r): backend 684, frontend 228
TEST_DATABASE_URL=postgresql://postgres:1234321@localhost:5433/postgres \
  pnpm --filter backend test:integration        # 271 tests; creates and drops its own database
TEST_DATABASE_URL=postgresql://postgres:1234321@localhost:5433/postgres \
  uv run --project ingestion python -m pytest ingestion/tests -q   # 822 tests
scripts/check_schema_drift.sh postgresql://postgres:1234321@localhost:5433/postgres

# Individual workspace commands
pnpm --filter backend <script>
pnpm --filter frontend <script>

# Python ingestion — run under the locked project env
uv run --project ingestion python ingestion/epub/extract_epub.py dataset/<folder> -o processed -v
uv run --project ingestion python ingestion/comic/extract_comic.py <archive> -o processed -v --ocr
uv run --project ingestion python ingestion/load_to_db.py processed/<file>.json --source-path <file> [--tag-images]
uv run --project ingestion python ingestion/enrich_images.py --all
```

## Database

- PostgreSQL runs on **port 5433** (configured in `.env` as `DB_PORT=5433`)
- Schema defined in `db/schema.sql` (reference; must match the migrations, checked by
  `scripts/check_schema_drift.sh <server url>`). Docker applies migrations at every start. Migrations must
  be safe to replay over a `schema.sql` database: guard DDL, and run destructive statements or backfills
  only when the old shape is present. **Migrations are managed by
  `node-pg-migrate`** with timestamp-named raw-SQL files in `db/migrations/` (see `docs/IMPROVEMENT_PLAN.md` §2.1).
  Legacy numbered migrations 001-007 are in git history only. Run migrations (the server also runs them
  at boot in Docker):
  `cd backend && DATABASE_URL=postgresql://postgres:1234321@localhost:5433/postgres pnpm migrate:up`
- Core content tables: `stories`, `chapters`, `chapter_blocks`, `chapter_sources`, `assets`, `chapter_embeddings`,
  `block_embeddings`, `asset_embeddings`, `annotations`, `external_knowledge`, `knowledge_embeddings`,
  `chapter_summaries`, `reading_progress`
- Platform tables (M4–M6): `users` (profiles; FK on `reading_progress`/`annotations`), `ingest_jobs` +
  `job_events` (async ingestion; pg-boss owns its own `pgboss.*` schema), `llm_usage` (token accounting).
  Accounts: `accounts`, `sessions`, `image_generation_account_days`. Also `knowledge_documents`,
  `theory_submissions`, `rag_traces`, `entity_appearance_facts`, `generated_images`, `image_generation_days`.
- Migrations run `1700000000000` to `1700000000023` (`db/migrations/`; 022 re-creates the per-account
  portrait count for databases that ran an earlier 018): `..._legacy_front_matter` (012) is a
  data-only backfill of `is_front_matter`; 013 series graph, 014 missing portraits, 015 job queue, 016 upload
  confirmation, 017 reading position, 018 accounts, 019 foreign-key indexes, 020
  clears image enrichment so it is redone with the name filter (a backfill restores it), 021 un-flags
  character pages and unlocks colour-insert images at the end of the volume (data only, not reversible),
  023 drops enrichment of character-page images that does not record the chapter it was checked for.
- Knowledge-graph + foreshadowing tables (Improvement Plan M14): `kg_entities`, `kg_entity_aliases`,
  `kg_entity_states`, `kg_relationships`, `kg_events`, `kg_event_participants`, `kg_plot_threads`,
  `kg_thread_beats`, `kg_foreshadow_links`, `kg_evidence`, `kg_entity_links`, `kg_extraction_runs`.
  Every graph row is chapter-versioned; `kg_foreshadow_links.payoff_summary` is server-side-only and must
  never be selected for a link whose payoff is ahead of the reader (see `docs/IMPROVEMENT_PLAN.md` §2.14).
- Series identity: entity rows are per volume; `kg_entities.series_root_id` + `kg_entity_links` join the
  same character across volumes (`ingestion/graph/series.py`, recomputed after every extraction, or with
  `extract_graph.py --story-id <uuid> --relink-series`, no model calls). Readers see prior volumes in full
  plus the current one to the boundary, collapsed per character (`services/seriesNodes.ts`); a fact from a
  prior volume carries `volume`, because chapter numbers restart. Later/unnumbered volumes are never read.
  Extraction rules: every entity, state, relationship, event and beat needs a verbatim quote (4+ words,
  20+ characters, whole words) found in that chapter (stored in `kg_evidence`, else the fact is dropped);
  names and aliases must be written in the chapter; appearance facts and image enrichment use only what
  is known by that chapter; a chapter is re-extracted when its content hash changes; extraction/linking
  prompts treat the text as an unpublished manuscript; links are replaced only when a new set passes the
  leak guard. The loader deletes a removed chapter's graph rows and the links touching any rewritten or
  removed chapter.
- Vector search uses HNSW indexes on `block_embeddings`, `asset_embeddings`, and `knowledge_embeddings`
- Renumbering/deleting chapters must go through `services/chapterRemap.ts`: it moves or removes every
  chapter-numbered column and drops cached summaries/portraits. **Add any new chapter-numbered column there.**
- Front-matter chapters (ToC, credits, colour inserts, etc.; `ingestion/front_matter.py`) are filtered
  from API responses. Character pages and galleries are ordinary chapters, read where the book prints them;
  the loader clears the flag older processed JSON set on them
- `assets.first_chapter_order` (NULL = hidden) is the earliest story chapter showing the image. An image
  only colour-insert pages show gets the story's last story chapter, because inserts depict later scenes.
  `anchor_assets` (`ingestion/loader/assets.py`) and `anchorAssets` (`services/chapterRemap.ts`) both apply
  this; the insert titles are mirrored in `services/colorInserts.ts` and migration 021 (tests compare them).
  A load that moves the volume's end later marks its chapters `metadata.load_pending` until it finishes;
  while any chapter has the mark, both keep insert images hidden
- Ingest data: `uv run --project ingestion python ingestion/load_to_db.py processed/<file>.json --source-path <original>`
  (story identity = `sha256:` of that file; images go to `$DATA_DIR/stories/<story_id>/assets/` and
  `chapter_blocks.image_src` = `assets/<sha256>.<ext>`; asset `href` is unique per story; chapters carry
  `metadata.origin` = `file`|`append`, and a diff re-ingest never removes non-`file` chapters. A file chapter
  found by content hash under another number was moved by the reader and is left there
  (`chapters_moved_kept`); a new or changed chapter that would land on it fails the load)
- Extract knowledge graph: `uv run --project ingestion python ingestion/graph/extract_graph.py --story-id <uuid>`
  then `... ingestion/graph/link_foreshadow.py --story-id <uuid>`

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check (includes DB status) |
| POST/GET | `/api/auth/signup`, `/login`, `/logout`, `/me`, `/config` | Accounts (the only API routes open without a session) |
| GET | `/api/stories`, `/api/stories/:id` | List / get stories |
| GET | `/api/stories/:storyId/chapters` | Get chapters (front-matter filtered) |
| GET | `/api/chapters/:id` | Get chapter with content blocks |
| GET/PATCH/DELETE | `/api/stories/:id/chapters/manage`, `/api/chapters/:id` | Chapter management |
| POST | `/api/stories/:id/chapters` (+ `/estimate`, `/reorder`) | Paste-append (**202** `{chapterId, order, blocks, jobId}`; embedding is queued, retries return the same chapter), cost estimate, reorder |
| POST | `/api/chat` | RAG Q&A (modes: recall, foreshadowing, theory) |
| POST | `/api/stories/:storyId/summarize` | Chapter-aware summarization |
| GET | `/api/stories/:storyId/recap` | Catch-me-up recap; `?upToChapter=N&foreshadow=1` (opt-in spoiler-safe foreshadowing emphasis) |
| GET | `/api/assets/:assetId/image` | Serve asset image by ID |
| GET | `/api/stories/:storyId/image?path=...` | Serve a story image (asset store, else legacy EPUB) |
| GET | `/api/stories/:storyId/progress` | Reading position: `currentChapterOrder`, `furthestChapterOrder`, their titles, `updatedAt` (all null if none recorded); unknown story 404 |
| PUT | `/api/stories/:storyId/progress` | `{chapterOrder}` moves current, only raises furthest; `{furthestChapterOrder}` sets furthest (may lower) |
| GET | `/api/stories/:storyId/series-chapters`, `/api/series` | Cross-volume chapter list for the spoiler selector; series titles |
| GET/POST/PUT/DELETE | `/api/users`, `/api/users/:id` | Reader profiles; the `x-user-id` header selects the active one |
| POST | `/api/admin/ingest` | Async ingest → **202 {jobId}**. Optional `seriesTitle`, `volumeNumber`, `targetStoryId` (append as next chapter), `title` |
| POST | `/api/admin/jobs/:jobId/confirm` | Answer for a break-less upload: `{as:'chapter', storyId, title?}` or `{as:'volume', seriesTitle?, volumeNumber?}` → 202 |
| GET | `/api/jobs/:jobId` | Ingest job status + event stream |
| GET/POST | `/api/admin/jobs`, `/api/admin/jobs/:jobId/cancel` | Recent ingest jobs (`?status=awaiting_confirmation`: every waiting one); cancel |
| GET/PATCH/DELETE | `/api/admin/stories`, `/api/admin/stories/:storyId` | Library admin; PATCH `{seriesTitle?, volumeNumber?}`. `volume_number` is the only series order; NULL is never a prior volume |
| POST | `/api/admin/stories/:id/backfill` | Bring a story up to the feature set (graph → foreshadow → appearance → image enrichment) |
| GET | `/api/admin/usage`, `/api/admin/traces/:traceId` | LLM token usage + read-time cost; one RAG trace |
| GET/POST | `/api/stories/:id/cast`, `/entities/:entityId/image`, `/api/generated-images/:id` | Character cast + spoiler-safe image generation |
| GET | `/api/stories/:id/graph`, `/entities`, `/threads`, `/api/entities/:id?storyId=` | Series-wide graph to `?upToChapter=N` of the story being read |
| GET/POST | `/api/stories/:id/theories`, `/api/theories/:id` | Fan-theory submit (async, spoiler-classified) + poll |

Admin routes (`/api/admin/*`): in `local` mode they require `Authorization: Bearer $ADMIN_TOKEN` when it is
set; in `accounts` mode they act on the caller's own library.

## Environment Variables

Required in `.env` at project root:

```
DB_HOST=localhost
DB_PORT=5433
DB_USER=postgres
DB_PASSWORD=1234321
DB_NAME=postgres
GEMINI_API_KEY=...
```

Optional: `DATA_DIR` (asset store root, default `<project>/data`), `DATABASE_URL` (backend only),
`PORT`, `AUTH_MODE`, `SIGNUP_ENABLED`, `COOKIE_SECURE`, `ALLOWED_HOSTS`, `TRUST_PROXY`,
`IMAGE_GEN_ENABLED`, `IMAGE_GEN_DAILY_CAP`, `GEMINI_IMAGE_MODEL`, `RAG_SIM_FLOOR`, `RAG_CONTEXT_BUDGET`,
and for Docker `BIND_ADDRESS`, `APP_UID`, `APP_GID`.

Optional (M1): `ADMIN_TOKEN` (when set, `/api/admin/*` requires `Authorization: Bearer <token>`;
unset ⇒ open with a boot warning), `HOST` (listen address, default `127.0.0.1`), `CORS_ORIGINS`
(comma list; default is the Vite dev origins and `http://localhost`), `LOG_LEVEL` (pino level, default `info`), `NODE_ENV`. Model
overrides: `GEMINI_MAIN_MODEL` / `GEMINI_LITE_MODEL` / `GEMINI_GRAPH_MODEL` / `GEMINI_EMBEDDING_MODEL` /
`GEMINI_EMBEDDING_DIMS` / `EMBEDDING_MODEL_TAG` / `GEMINI_JUDGE_MODEL` (see `.env.example`).

## Spoiler Rules (chat, summaries, recap)

- `/api/chat` requires `storyId`. The boundary is resolved by `services/spoilerScope.ts`: explicit
  chapter, else furthest chapter read (never the current position), else `-1` (nothing visible), clamped to the story's last chapter.
- Summaries (`services/summaryService.ts`) use the "story so far" prompt in `promptBuilder.ts`. Bump
  `SUMMARY_PROMPT_VERSION` when it changes; it is part of the cache key.
- Every chat answer and summary passes `checkFutureEntityMentions` (`services/answerGuard.ts`, lexical).
  A name with an uppercase letter matches case-sensitively (4+ characters), an all-lowercase one
  case-insensitively (5+ characters); a name that already occurs, by the same case rule, in the text read
  so far (`services/readText.ts`) is never a leak.
  Foreshadowing answers also pass `checkPayoffLeak`. Both fail closed.
- Readers only see foreshadow links with `guard_status = 'clean'` and `prompt_version >= 2`.
- `services/llm.ts` callers state `tier: 'main' | 'lite'`; lite uses minimal thinking.

## API Conventions (M1)

- **Error envelope:** every error response is `{ error: { code, message, details?, requestId } }`.
  Controllers throw `ApiError` (or the `badRequest`/`notFound`/`invalidId`/`unauthorized`/`fromZod`
  helpers in `middleware/errors.ts`) and are wrapped in `asyncHandler`; a central `errorHandler` maps
  Zod → 400, Multer → 400/413, Postgres `22P02` (bad UUID) → 400, everything else → a logged 500.
- **Logging:** use the pino `logger` (`services/logger.ts`) — **never `console.*`** (ESLint `no-console`
  is an error outside `src/scripts/`). `httpLogger` assigns a correlation `req.id` echoed as `requestId`.
- **Security/limits:** `adminAuth` gates `/api/admin/*`; rate limits — chat 20/min, ingest 6/hr, llm 30/hr
  (shared by summarize, recap, theory submit, chapter estimate + append, admin backfill), api
  300/min (`middleware/rateLimits.ts`, inert under test). Every response carries `X-API-Version`.
- `validateAtBoot()` (in `server.ts`) fails fast on an unresolvable DB URL and warns on missing
  `GEMINI_API_KEY` / `ADMIN_TOKEN`.
- **Exposure:** the API binds `HOST` (default `127.0.0.1`), trusts `TRUST_PROXY` hops (default 1), allows
  cross-origin browsers only from `CORS_ORIGINS`, caps JSON bodies at 4 MB (`PAYLOAD_TOO_LARGE` 413;
  malformed JSON ⇒ `INVALID_JSON` 400), and story responses omit `epub_path` / `source_path`.
- **Origin guards** (`middleware/originGuard.ts`): a `Host` outside loopback + `CORS_ORIGINS` hosts +
  `ALLOWED_HOSTS` ⇒ 421 `HOST_NOT_ALLOWED`; cross-site writes ⇒ 403 `CROSS_SITE_FORBIDDEN`. A GET
  that calls the model must mount `costlyGetGuard`.

### Accounts and private libraries (`AUTH_MODE`)

- `local` (default) runs every request as the local account; `accounts` needs a session
  (`middleware/auth.ts`, `/api/auth/*`; `GET /api/auth/config` needs no session). The frontend gates on
  `GET /api/auth/me` (`components/auth/AuthGate.tsx`, `useAuth`). Library-management routes use `ownerAuth` (any account, own
  library; `ADMIN_TOKEN` in local mode); `adminAuth` then means `req.account.isAdmin` and is only for
  cross-account or operator views.
- **Every route parameter naming story-owned data must be listed in `middleware/storyAccess.ts`**
  (a test enforces it); ids in a query or body need `assertStoryAccess`. List queries filter with
  `ownedBy` (`services/libraryScope.ts`); series queries always stay within the story's account.
- `services/requestContext.ts` carries the account through requests and jobs (usage, job ownership,
  loader `--account-id`). Re-bind it (`bindAccount`) after stream middleware such as multer.

### Identity, jobs & usage (M4–M6)

- **Identity (M4):** `middleware/identity.ts` resolves the `x-user-id` header (absent → seeded
  default, malformed → 400, unknown → 404) onto `req.userId`; user-scoped controllers read that.
  Frontend sends it via the shared `frontend/src/api/client.ts` (also parses the error envelope +
  forwards `AbortSignal`); the active profile lives in `api/user.ts` (localStorage) via `ProfilePicker`.
- **Frontend requests:** every call goes through `api/client.ts` (ESLint forbids `fetch` elsewhere). It
  adds `x-user-id`, `Authorization: Bearer` from `localStorage['sb.adminToken']` and the session cookie,
  and forgets a profile the server no longer knows. Spoiler boundary defaults to the furthest chapter
  read (`hooks/useProgress.ts`); no progress means no boundary, never chapter 0. Model-written markdown
  renders through `components/SafeMarkdown.tsx` (no images).
- **Async ingestion (M5):** ingestion runs on **pg-boss** (`backend/src/jobs/`), never inline. Upload
  → 202 + `jobId`; poll `GET /api/jobs/:jobId`. Workers are serial (localConcurrency 1) since
  ingest/enrich mutate the same story. Python scripts speak the M3 JSONL stdout contract to the
  `pythonRunner`. The queue starts at boot and drains on shutdown.
- **Ingestion Gemini calls:** go through `ingestion/gemini.py` (429/5xx retry, one `Content` per embedded
  text, usage rows on its own autocommit connection). Never call the SDK directly from a script.
- **Job lifecycle:** every queued job has an `ingest_jobs` row (`queue` says which), written before
  the job is sent. Timeouts live in `jobs/timeouts.ts` (extract 30 min, load 2 h, graph/backfill 6 h);
  queue expiry sits just past them. Cancel records `cancelled` first (never overwritten), then stops
  the script's process group (SIGTERM, SIGKILL after 5 s). A script that exits 0 without a `result`
  event has failed. `reconcileJobs` (boot + every 5 min) fails rows nothing is running
  (embed-chapter rows only once pg-boss no longer holds their job). Uploads of
  identical bytes reuse a job only if it is in flight (active within 1 h) or completed with a live story.
- **Uploads without chapter breaks** (`chapter_breaks_detected` false, or at most one story chapter;
  character pages, marked `is_character_page` by the extractors, do not count)
  stop after extraction as `awaiting_confirmation` with a `suggestion` (admin-only on `GET /api/jobs/:jobId`);
  the file and extraction wait in `<DATA_DIR>/pending/<jobId>/`. Confirming queues `ingest-continue` under
  the same job id (`chapter` appends, `volume` loads a new story). Waiting does not make a story busy;
  unconfirmed jobs are cancelled after 7 days (`awaiting_since`, set once), and reconciliation sweeps
  unused pending files. A chapter append takes the one story chapter plus any character pages, in file
  order; with no story chapter, the character pages alone. A confirmed load that fails or is interrupted returns to waiting, files kept;
  if it had committed content, `suggestion.resumeOnly` is set and only `suggestion.target` is accepted
  (else 409 `CONFIRM_TARGET_PINNED`).
  A waiting job is reused for identical bytes, and a `targetStoryId` upload of them confirms it. An
  appended chapter without a real title is named after its file. A
  `targetStoryId` upload appends without asking, and so does not wait; re-uploading a file that already
  is a story does not ask either.
- **Shutdown** (`jobs/shutdown.ts`, SIGINT/SIGTERM/SIGHUP): running scripts are aborted and their rows
  failed ("interrupted by shutdown") before pg-boss drains; a signal more than 1 s later kills them
  outright and exits. Reconciliation never touches a job this process is running.
- **Busy stories:** while a job is `queued`/`active` for a story, reorder, chapter delete, front-matter
  toggle, paste-append, story deletion and series/volume changes answer **409 `STORY_BUSY`**. Deleting a
  story also removes `<DATA_DIR>/stories/<id>` and the pending uploads only it could take; flagging a
  chapter as front matter drops everything extracted from it. Series relinking and
  series/volume changes share a Postgres advisory lock. `extract_graph.py` skips (counts `stale`) a
  chapter that moved while it was being extracted. `GET /api/jobs/:jobId` drops script stderr unless
  the request passes `adminAuth`.
- **Cost (M6):** every Gemini call records raw token counts via `services/usage.ts`
  (fire-and-forget); dollars are computed at read time from `services/pricing.ts`. Never block a
  request on usage writes. `GET /api/admin/usage` reports it.

---

## Development Rules

### Styling — No Tailwind

**Do NOT use Tailwind CSS, utility-class frameworks, or CSS-in-JS libraries.** This project uses vanilla CSS files. All styling must be written as plain CSS in `.css` files. Use semantic class names and standard CSS features (custom properties, flexbox, grid, media queries).

### Type Safety — Check After Every Change

After every code change, run the TypeScript compiler to verify type correctness before considering the work done:

- Backend: `pnpm --filter backend build` (runs `tsc --project tsconfig.json`)
- Frontend: `pnpm --filter frontend build` (runs `tsc -b && vite build`)

**Fix all type errors before moving on.** Do not use `@ts-ignore`, `@ts-expect-error`, or `any` to silence type issues — resolve them properly.

### Testing — Comprehensive Coverage After Every Feature

After implementing any feature or bug fix, write and run comprehensive tests:

1. **Write tests** that cover:
   - The happy path
   - All edge cases (empty inputs, missing data, boundary values, malformed input)
   - Error scenarios (network failures, invalid state, missing dependencies)
   - Integration points (API request/response contracts, database interactions)
2. **Run tests:** `pnpm test` (runs `pnpm -r test` — backend + frontend).
3. **All tests must pass** before the work is considered complete.
4. **Test location:** Backend tests go in `backend/src/__tests__/` (Vitest + Supertest). Frontend tests
   live beside the code as `*.test.ts(x)` (Vitest + React Testing Library + jsdom; setup in
   `frontend/src/test/setup.ts`). Both hold to the same comprehensive-coverage standard.

### Linting — Zero Warnings Policy

**Never ignore lint warnings or errors.** Fix every single one.

- Run `pnpm lint` after changes and resolve all issues.
- Do not disable ESLint rules inline (`eslint-disable`) unless there is a genuinely unavoidable reason — and document why in a comment.
- Treat warnings as errors. If ESLint warns about something, fix it.

### Single Responsibility and Open/Closed Principles

- **Single Responsibility:** Each file, function, and component should have one clear reason to exist. Controllers handle HTTP. Services handle business logic. Components handle UI rendering.
- **Open/Closed:** Design modules to be extensible without modifying existing code. Use composition and parameterization to add behavior rather than rewriting existing logic.

### File Size Limit — 1000 Line Maximum

**No frontend or backend source file (TypeScript/TSX) may exceed 1000 lines.** Data files, schemas, and generated files are exempt.

When a file approaches or exceeds 1000 lines:

1. **Extract** logical units into their own files (helper functions, sub-components, types, constants).
2. **Reduce** the original file to under 800 lines.
3. **Organize** extracted code by domain/responsibility, not arbitrarily.

### Documentation — Keep READMEs and Roadmap Updated

After every change, update the relevant documentation to reflect the current state:

- **`CLAUDE.md`** — this file, development guide and rules
- **`README.md`** — project overview, setup instructions, tech stack
- **`ROADMAP.md`** — mark completed items, add new planned work

### General Code Quality

- Prefer explicit over implicit — name things clearly.
- Keep functions short and focused. If a function does more than one thing, split it.
- Use early returns to reduce nesting.
- Handle errors at system boundaries (user input, API responses, database results). Don't add redundant validation for internal calls.
- Write self-documenting code. Only add comments when the "why" isn't obvious from the code.
