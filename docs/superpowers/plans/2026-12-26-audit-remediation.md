# Audit Remediation + Gemini Model Upgrade — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every finding in the 2026-12-26 audit so spoiler-safety, retrieval quality, ingestion, images, the
catch-up UX, and the Docker path actually work as the docs claim, and move to the current Gemini models.

**Architecture:** Same stack and layering (controllers → services → db; Python scripts speak JSONL to
`pythonRunner`). New pieces: a real-Postgres integration suite with future-canary fixtures, a disk-backed story asset
store under one `DATA_DIR`, an `awaiting_confirmation` ingest state for break-less uploads, and a two-field reading
position (current vs furthest).

**Tech Stack:** Express 5 + TS 5.9, React 19 + Vite, PostgreSQL 18 + pgvector, pg-boss, Python 3.12 + uv, `@google/genai`
(→ ^3.12), `google-genai` (→ latest), Vitest, pytest.

**Spec:** `docs/AUDIT_2026-12-26.md` (finding ids P0-n, S-n, §-refs below point there) + maintainer decisions:
1. Upload with **no chapter breaks** ⇒ assume it is a **single chapter** to append to an existing story, and **confirm
   with the user** before loading.
2. Reading position **follows** the reader (can go back) and **furthest-read is tracked separately**.
3. Future chapter titles stay visible (no masking).
4. Images/comics are **core** — fix the pipeline end to end.
5. Move to the **latest Gemini models**.
6. Seed dump must not be public.

## Global Constraints

- CLAUDE.md rules apply to every task: `pnpm --filter backend build` + `pnpm --filter frontend build` clean, `pnpm lint`
  zero warnings, no `any`/`@ts-ignore`/`@ts-expect-error`, no `console.*` in backend `src/` (scripts excepted), vanilla CSS
  only, ≤1000 lines per TS/TSX file (aim <800), tests for happy path + edge + error cases, docs updated.
- Python: run under `uv run --project ingestion`; `uv run --project ingestion python -m pytest ingestion/tests -q` green.
- Migrations: new timestamp-named raw-SQL files in `db/migrations/` (ids allocated in execution order: T5 `…011`, T11b `…012`, T14 `…013`, T15 `…014`, T16b `…015`, T21 `…016`), **idempotent**
  (`IF NOT EXISTS`, guarded DDL), and mirrored into `db/schema.sql`.
- Spoiler invariant: absent/NULL boundary ⇒ deny; NULL `volume_number` ⇒ not a prior volume; NULL
  `first_chapter_order` on an asset ⇒ hidden. Reader-chosen boundaries are honoured (peek-ahead is intended).
- Never select `kg_foreshadow_links.payoff_summary` in a reader-facing query.
- Every Gemini call (TS and Python) records raw token usage to `llm_usage`, fire-and-forget, outside any content
  transaction.
- No live Gemini calls in automated tests. One manual smoke script may call the API.
- Work on branch `fix/audit-remediation` (from `fix/codebase-sweep` HEAD). One commit per task minimum; commit messages
  end with the repo's attribution line.
- **Do not** rewrite git history, force-push, or touch Docker Hub — the seed-dump history purge is a separate,
  maintainer-approved step.

## Model selection (Task 2)

Verified against the live `GET /v1beta/models` list on 2026-12-26 (web pricing sources conflict — prices below are
"verify at ai.google.dev/pricing" entries, dated in code):

| Role | Old default | New default (pinned, env-overridable) |
|---|---|---|
| Main (chat, summary, graph extract, tagging, enrichment) | `gemini-flash-lite-latest` | `gemini-3.8-flash` |
| Lite (rewrite, guard, judge, classify) | `gemini-flash-lite-latest` | `gemini-3.5-flash-lite` |
| Image generation | `gemini-2.5-flash-image` | `gemini-nano-banana-3` (fallback `gemini-3.1-flash-image` if the smoke test shows no image output) |
| Embeddings | `gemini-embedding-2` @1536 | unchanged — already the latest; tag `gemini-embedding-2/1536` unchanged |

The `gemini-4-*` family (argon/carbon/helium/hydrogen/neon) is available but its tiering and prices are unclear and
2–10× higher; it is reachable via `GEMINI_MAIN_MODEL` without code changes.

## Review Focus

1. **A pre-chunking story is re-ingested** → blocks are re-chunked to ~1.2k chars, every text block gets exactly one
   vector, and old whole-chapter vectors are gone (Task 3/6 integration test asserts `count(vectors) == count(text blocks)`).
2. **Two uploads share a filename or image path** (`chapter1.txt`, `page_001.jpg`) → neither story is touched by the
   other (Task 6 test: two stories, same href, both assets survive with their own descriptions).
3. **A break-less upload is confirmed as "chapter" for a story whose last order is N** → it lands at N+1, its images
   are served, it is embedded, and summaries for that story are invalidated (Task 15 integration test).
4. **Reader jumps back from ch 12 to ch 3** → Continue Reading opens ch 3, but chat/recap/graph default boundary stays
   12; an explicit "set furthest to 5" lowers it (Task 16 tests).
5. **Series with volumes 1, 2, 10 and one NULL-volume sibling** → reading vol 2 sees vol 1 only; NULL-volume sibling
   sees nothing prior and is never prior (Task 10 integration test).

---

## Phase 0 — Stack upgrade

### Task 0: Upgrade the whole stack to latest stable

**Files:** root/backend/frontend `package.json` + `pnpm-lock.yaml`, `package.json#packageManager`, `.nvmrc` (create),
`ingestion/pyproject.toml` + `uv.lock` + `.python-version` (create), `Dockerfile`, `docker-compose.yml`,
`.github/workflows/ci.yml`, config files the majors require (`eslint.config.*`, `vite.config.ts`, `vitest.config.ts`,
`tsconfig*.json`, `frontend/src/test/setup.ts`), and any source the majors break.

**Rulings (exact):**
- Node: latest **LTS** = `v26` (26.15.x) — `.nvmrc` `26`, `engines.node >=26`, Docker `node:26-bookworm-slim`, CI
  `node-version: 26`. `@types/node` ^26.
- pnpm: latest (`12.x`) via `packageManager` + corepack; CI pnpm action version to match.
- TypeScript: the **highest stable version inside typescript-eslint's peer range** (currently `>=4.8.4 <6.1.0` ⇒
  `~6.0.3`). TS 7 is out but unsupported by typescript-eslint — do not adopt it.
- Vite: replace the deprecated `rolldown-vite` alias (in `frontend/package.json` dependency + both `overrides`/
  `pnpm.overrides`) with `vite@^8` (Rolldown is built in); `@vitejs/plugin-react@^6`.
- Vitest ^5 (both packages), jsdom ^31, `@testing-library/jest-dom` ^8, ESLint ^10 + `@eslint/js` ^10 +
  typescript-eslint latest + eslint-plugin-react-hooks latest, dotenv ^18, glob ^15 (or remove if unused), zod latest
  4.x, express 5.3, pg-boss latest 12.x, node-pg-migrate ^9, react/react-dom/router latest, everything else to
  `latest`. Do **not** bump `@google/genai` here (Task 2 owns it). Do not delete deps here (Task 21 owns removals).
- Python: highest CPython for which `uv sync --locked` + full pytest pass (try 3.14, else 3.13); `requires-python`
  floor = that minor; `uv lock --upgrade` (except `google-genai`, Task 2). Pin `uv` in Docker/CI to the installed
  `0.13.x` or newer stable.
- PostgreSQL images (`docker-compose.yml`, CI service): newest `pgvector/pgvector:<pgvector>-pg<major>` tag that
  exists on Docker Hub for the newest PG major (check `https://hub.docker.com/v2/repositories/pgvector/pgvector/tags`);
  if PG 19 has a pgvector image use it, else stay on pg18 with the newest pgvector. The local dev cluster (port 5433)
  is **not** upgraded — note it in docs.
- GitHub Actions: latest major of every action used.
- Upgrade **one major at a time**; after each: `pnpm install`, `pnpm lint`, `pnpm build`, `pnpm test`, pytest. Fix
  breakages properly (no `any`, no disabling rules, no `skip`).

- [ ] Steps: record before/after versions in the report; one commit per major group (e.g. `chore(deps): vite 8`,
  `chore(deps): eslint 10`, `chore(deps): node 26 + pnpm 12`, `chore(deps): python 3.x`, `chore(deps): minor bumps`).
  Final state: all suites green, `pnpm build` with no new warnings.

## Phase A — Foundations

### Task 1: Real-Postgres integration suite with future-canary fixtures

**Files:**
- Create: `backend/vitest.integration.config.mts`, `backend/src/__integration__/setup.ts`,
  `backend/src/__integration__/fixtures.ts`, `backend/src/__integration__/spoilerCanary.int.test.ts`
- Modify: `backend/package.json` (script `test:integration`), `backend/vitest.config.mts` (exclude `__integration__`),
  `.github/workflows/ci.yml` (run it after migrations)

**Interfaces:**
- Produces: `setupIntegrationDb(): Promise<{ pool: Pool; dbName: string }>` — creates `story_bytes_it_<random>` on
  `TEST_DATABASE_URL`'s server, runs `node-pg-migrate up` against it, points `db/pool` at it; `teardownIntegrationDb()`
  drops it. `seedCanaryStory(pool, opts?): Promise<CanaryStory>` where `CanaryStory = { storyId, seriesIds: string[],
  boundary: number, canary: string }` — inserts a 2-volume series (vol 1 fully read; vol 2 chapters 0..6, boundary 3)
  with the literal `FUTURE_CANARY_<table>` planted in every reader-visible table for chapters > boundary and in a later
  volume (blocks, embeddings with a deterministic fake vector, assets + enriched_metadata, kg_* rows incl. alias,
  state, relationship label, thread title, foreshadow setup/hint, external_knowledge, chapter_summaries for a higher
  boundary). Exported `FAKE_VECTOR(seed: number): number[]` (1536-dim, normalized).
- The suite **skips** (describe.skip with a logged reason) when `TEST_DATABASE_URL` is unset; CI sets it.

- [ ] Step 1: Write `spoilerCanary.int.test.ts` covering the canary sweep: call every reader endpoint via supertest
  (`/chat` with `llm` mocked to echo its prompt into the answer, `/recap`, `/summarize`, `/graph`, `/entities`,
  `/entities/:id`, `/threads`, `/cast`, `/series-chapters`, asset image list) at `boundary` and assert
  `JSON.stringify(body)` never contains `FUTURE_CANARY`. Mocking `llm` to echo the prompt makes "what reached the model"
  observable.
- [ ] Step 2: Run `TEST_DATABASE_URL=postgresql://postgres:1234321@localhost:5433/postgres pnpm --filter backend test:integration` — expect failures that map to S1/S3/S5/S6/S7 (record which).
- [ ] Step 3: Implement setup/fixtures until the harness itself works (failures now only from product bugs; mark the
  known-failing cases `it.fails` with the finding id so CI stays green — later tasks flip them to `it`).
- [ ] Step 4: Wire CI: `TEST_DATABASE_URL` from the existing Postgres service; run after unit tests.
- [ ] Step 5: Commit `test(integration): real-Postgres suite with future-canary spoiler sweep`.

### Task 2: Gemini model + SDK upgrade

**Files:**
- Modify: `backend/package.json` (`@google/genai` → `^3.12.0`; drop `@google/generative-ai`),
  `backend/src/config/models.ts`, `backend/src/services/llm.ts`, `backend/src/services/imageGen.ts`,
  `backend/src/services/pricing.ts`, `ingestion/pyproject.toml` + `uv.lock` (`google-genai` floor = latest),
  `ingestion/models.py`, `ingestion/load_to_db.py` + `ingestion/backfill_embeddings.py` (import constants from
  `models.py` instead of redefining), `.env.example`, `backend/src/__tests__/usage.test.ts`
- Create: `backend/src/scripts/smokeModels.ts` (manual; `pnpm --filter backend smoke:models`)

**Interfaces:**
- Produces (TS): `MAIN_MODEL`, `LITE_MODEL`, `IMAGE_GEN_MODEL`, `EMBEDDING_MODEL_ID`, `EMBEDDING_DIMENSIONS` unchanged
  names, new defaults per the table above. `PRICING_VERIFIED_ON = '2026-12-26'` exported from `pricing.ts`.
- Produces (Py): `models.py` gains `LITE_MODEL`, `IMAGE_GEN_MODEL`; `GRAPH_MODEL`/`IMAGE_MODEL` read
  `GEMINI_MAIN_MODEL` with default `gemini-3.8-flash`; `GUARD_MODEL` default `gemini-3.5-flash-lite`.

- [ ] Step 1: Update `usage.test.ts`: `isPriced('gemini-3.8-flash')`, `isPriced('gemini-3.5-flash-lite')`,
  `isPriced(IMAGE_GEN_MODEL)` all true; `costFor('gemini-3.5-flash-lite', 1e6, 1e6) ≈ 0.30 + 2.50`;
  `costFor('gemini-3.8-flash', 1e6, 1e6) ≈ 0.75 + 3.75`. Keep old-model entries (historic usage rows stay priced).
  Image model priced per output image: add `perImage` field and test `costForImage(IMAGE_GEN_MODEL, 1) > 0`.
- [ ] Step 2: Run, expect FAIL; bump SDKs (`pnpm --filter backend add @google/genai@^3.12.0`,
  `uv lock --upgrade-package google-genai --project ingestion`), fix compile breaks in `llm.ts`/`imageGen.ts`.
  Gemini 3.x: set `thinkingConfig` low for LITE calls (rewrite/guard/classify) and default for MAIN; keep
  `responseMimeType: 'application/json'` where used.
- [ ] Step 3: `smokeModels.ts`: one tiny `generateContent` per text model (print `modelVersion` + usage), one
  `embedContent` (assert length 1536), one image generation (assert an inline image part). Run it once manually and
  paste output into the commit body. If Nano Banana 3 returns no image part, switch default to `gemini-3.1-flash-image`.
- [ ] Step 4: Tests + builds green; update `.env.example`, CLAUDE.md/README model lines.
- [ ] Step 5: Commit `feat(models): move to gemini-3.8-flash / 3.5-flash-lite / nano-banana-3; SDK 3.x`.

### Task 2b: Gemini 4 trial (decision checkpoint)

**Files:** Create `backend/src/scripts/modelTrial.ts` (manual; `pnpm --filter backend trial:models`),
`docs/model-trial-2026-12.md` (results).

- Candidates: `gemini-3.8-flash`, `gemini-3.5-flash-lite`, and every `gemini-4-*` text model the live models list
  returns with `generateContent` (argon, carbon, helium, hydrogen, neon); images: `gemini-nano-banana-3`,
  `gemini-3.1-flash-image`.
- Workloads (fixed inputs from the local DB, read-only; story = the first ingested volume): (a) the 5 golden spoiler
  probes + 5 recall questions through the real chat prompt builder at a fixed boundary; (b) graph extraction JSON for
  3 chapters with the production prompt; (c) the answer guard on 5 known leak / 5 known safe answers; (d) one
  portrait from a fixed canon. Each candidate × workload once.
- Metrics per candidate: valid-JSON rate, judge score 1–5 (judge = `gemini-3.8-flash`, blind to model id), leaks
  flagged, guard accuracy, p50 latency, input/output tokens, estimated cost (pricing table; mark unknown prices).
- Budget guard: abort if estimated spend > $5. Usage rows recorded with context `trial`.
- Output: markdown table + recommendation per role. **Stop for the maintainer's choice**; defaults stay as Task 2
  until then. Commit `chore(models): Gemini 4 trial harness + results`.

---

## Phase B — Ingestion (Python)

### Task 3: Correct batch embedding + shared Gemini helpers with usage

**Files:**
- Create: `ingestion/gemini.py`, `ingestion/tests/test_gemini.py`
- Modify: `ingestion/load_to_db.py`, `ingestion/backfill_embeddings.py`, `ingestion/external/pipeline.py`,
  `ingestion/graph/*.py`, `ingestion/enrich_images.py` (switch to the helpers)

**Interfaces:**
- Produces: `embed_documents(client, texts: list[str], *, story_id: str | None, context: str) -> list[list[float]]` —
  sends **one `types.Content` per text** (`contents=[types.Content(parts=[types.Part(text=embedding_input(t))]) ...]`),
  raises `EmbeddingCountMismatch` if `len(result) != len(texts)`, retries 429/5xx with exponential backoff (max 5,
  base 2 s, jitter), records usage. `generate_json(client, model, prompt, *, story_id, context, schema=None) -> Any`
  and `generate_text(...)` with the same retry + usage. `record_usage(model, context, input_tokens, output_tokens,
  story_id)` writes via its **own autocommit connection** (never the caller's transaction; failures logged, swallowed).

- [ ] Step 1: Tests: `test_embed_documents_sends_one_content_per_text` (intercept `client._api_client.request`, assert
  `len(body["requests"]) == 3`, each with one part); `test_embed_documents_raises_on_count_mismatch`;
  `test_retry_on_429_then_success`; `test_record_usage_does_not_touch_caller_transaction` (fake conn asserts no execute);
  `test_generate_json_strips_fences`.
- [ ] Step 2: Run → FAIL. Implement `gemini.py`. Replace `generate_embeddings_batch` and every ad-hoc
  `generate_content`/`embed_content` call + duplicated `_parse_json`/retry helpers in the listed scripts.
- [ ] Step 3: pytest green; `grep -rn "embed_content\|generate_content" ingestion --include=*.py | grep -v gemini.py | grep -v tests` → empty.
- [ ] Step 4: Commit `fix(ingestion): one vector per block; shared retrying Gemini helpers with usage accounting`.

### Task 4: Extractor contract — failures, breaks, front matter, images on disk

**Files:**
- Modify: `ingestion/epub/extract_epub.py`, `ingestion/comic/extract_comic.py`, `ingestion/extract_text.py`,
  `ingestion/extract_pdf.py`, `ingestion/graph/extract_graph.py` (+ other graph scripts' result line)
- Create: `ingestion/front_matter.py`
- Test: `ingestion/tests/test_extract_epub.py`, `test_extract_comic.py`, new `test_extract_text.py`, `test_front_matter.py`

**Interfaces:**
- Output JSON gains: `"chapter_breaks_detected": bool`, `"volume_number_hint": int | null` (from EPUB
  `calibre:series_index`/title regex `(?:vol(?:ume)?\.?|book)\s*(\d+)`), per-chapter `"is_front_matter": bool`, and for
  image blocks `"src"` = path **relative to the output dir** of a written file under `<out>/<stem>_images/`.
- `front_matter.py`: `is_front_matter(title: str | None, text: str) -> bool` — exact/anchored title match against
  {table of contents, contents, copyright(s), credits, cover, title page, about the author, newsletter, …} **or**
  (short text < 400 chars and ≥60% lines look like chapter titles). No substring matching ("Discovery" ≠ cover).
- All extractors: uncaught error ⇒ log + `sys.exit(1)`; success ⇒ final JSONL `{"event":"result", ...}` line. Graph
  scripts emit JSONL `result` instead of `GRAPH_RESULT`.
- EPUB: no TOC ⇒ one chapter per spine document (breaks detected = true if >1); spine docs before the first TOC entry
  are prepended to the first chapter; several TOC anchors into one file split at the anchors.
- Comic: archive with subfolders ⇒ one chapter per folder (natural sort), breaks = true; flat archive ⇒ one chapter,
  breaks = false; `--chapter-breaks` still overrides.
- Text/PDF: heading must be a standalone short line (≤ 80 chars) preceded by a blank line and matching
  `^(chapter|ch\.|part|prologue|epilogue|interlude)\b`; no headings ⇒ one chapter, breaks = false.

- [ ] Step 1: Tests: EPUB without TOC → N spine chapters; pre-TOC spine content kept; multi-anchor split; corrupted
  EPUB → exit code 1; flat CBZ → `chapter_breaks_detected is False` and image files exist on disk; foldered CBZ →
  2 chapters; text with "chapter of my life was over." mid-paragraph → 1 chapter; front_matter: "The Discovery" False,
  "Table of Contents" True, "Cover" True.
- [ ] Step 2: Run → FAIL; implement; pytest green.
- [ ] Step 3: Commit `fix(extract): non-zero exits, break detection, front-matter flag, images written to disk`.

### Task 5: Loader — identity, volume, modes, append-to-story, asset store, resumable embedding

**Files:**
- Modify: `ingestion/load_to_db.py` (split: create `ingestion/loader/story.py`, `ingestion/loader/chapters.py`,
  `ingestion/loader/assets.py`, `ingestion/loader/embed.py`; `load_to_db.py` becomes the CLI)
- Create: `db/migrations/1700000000011_asset_store_and_identity.sql`
- Test: `ingestion/tests/test_load_to_db.py` + new `test_loader_assets.py`

**Interfaces:**
- Migration 011: drop global `assets.href` UNIQUE, add `UNIQUE (story_id, href)`; `stories.source_sha256 TEXT`,
  `stories.source_path TEXT` (keep `epub_path` as legacy read-only); ensure `chapters.is_front_matter` default false
  exists; `kg_extraction_runs.content_hash TEXT`.
- CLI flags: `--mode replace|diff|append` (default `diff`), `--series-title`, `--volume-number N`,
  `--append-to-story UUID` (requires exactly one chapter in the JSON; inserts at `max(chapter_order)+1`),
  `--data-dir PATH` (default env `DATA_DIR` or `<root>/data`), `--source-path PATH`.
- Story identity: `external_id = "sha256:<file hash>"` (hash from `--source-path`), never the filename stem; legacy
  rows matched by old external_id still update.
- Volume: `--volume-number` else `volume_number_hint` else NULL; `series_title` written on insert too.
- Assets: every image block's file is copied to `<DATA_DIR>/stories/<story_id>/assets/<sha256>.<ext>`;
  `chapter_blocks.image_src` = `assets/<sha256>.<ext>`; `assets` upsert `ON CONFLICT (story_id, href)` with
  `first_chapter_order` = the chapter it first appears in.
- Content then embeddings: chapters/blocks committed per chapter; embeddings run afterwards in batches of 100 via
  `embed_documents`, each batch committed; `diff` mode embeds any text block lacking a vector for the current tag
  (this is how a crash or 429 resumes). Removed tail chapters are deleted in `diff`. Changed/removed chapters ⇒
  `DELETE FROM chapter_summaries WHERE story_id = …` and `kg_extraction_runs` rows for those chapters deleted.
- Emits progress JSONL per chapter and a `result` with `story_id`, counts, and `embedded == text_blocks`.

- [ ] Step 1: Tests (against a temp Postgres if `TEST_DATABASE_URL` set, else the existing fake-cursor style):
  two stories same href both keep their asset; `chapter1.txt` twice with different content ⇒ two stories;
  append-to-story places at max+1; diff with a removed tail deletes it; re-run after a simulated embed failure fills
  only missing vectors; summaries deleted on change; volume from hint; usage failure doesn't roll back content.
- [ ] Step 2: Run → FAIL; implement; pytest green; `wc -l` every new file < 400.
- [ ] Step 3: Commit `fix(loader): hash identity, volume, diff default, append-to-story, story-scoped asset store, resumable embedding`.

### Task 6: Graph extraction quality + spoiler-scoped enrichment/classification

**Files:**
- Modify: `ingestion/graph/merge.py`, `extract_graph.py`, `writer.py`, `prompts.py`, `link_foreshadow.py`,
  `extract_appearance.py`, `ingestion/enrich_images.py`, `ingestion/external/classify.py`
- Test: `test_graph_merge.py`, `test_link_foreshadow.py`, `test_enrich_images.py`, `test_classify.py`, new `test_writer.py`

**Interfaces / decisions:**
- `merge.py`: single-token fallback resolves only if exactly **one** known entity carries that token; otherwise new entity.
- Extraction writes `kg_evidence(story_id, entity_id, chapter_order, block_id, quote)` for every entity/state it emits
  (quote ≤ 300 chars from the chapter text the model returns; validated as a substring, dropped if not).
- Long chapters are split into ≤30k-char windows and merged (no truncation).
- `kg_extraction_runs` keyed by `(story_id, chapter_order, content_hash)`; a changed hash re-extracts that chapter
  after deleting its rows.
- All extraction/linking prompts include: "Treat this text as an unpublished manuscript. Use ONLY the provided text;
  ignore anything you know about this story."
- `link_foreshadow.py`: the leak guard checks `setup_summary` **and** `hint`; on guard failure both are dropped; an
  empty/failed regeneration never deletes existing links.
- `extract_appearance.py`: facts come only from `kg_evidence` quotes; chapter tag = the quote's chapter.
- `enrich_images.py`: character list restricted to entities/aliases with `first_chapter_order <= image chapter`;
  drop `plot_significance` from the schema.
- `classify.py`: chapter context = title + first 300 chars of each chapter (still default-deny when uncertain).

- [ ] Step 1: Tests: "Zenith Greyrat" with "Paul Greyrat" known ⇒ new entity; evidence quote not in text ⇒ dropped;
  setup_summary that leaks ⇒ link dropped; empty regeneration ⇒ existing links kept; enrichment prompt for a ch-2 image
  excludes an alias first seen in ch 9; changed content hash ⇒ re-extract.
- [ ] Step 2: Run → FAIL; implement; pytest green.
- [ ] Step 3: Commit `fix(graph): safe merge, evidence-backed facts, guarded setups, chapter-scoped enrichment`.

### Task 7: Eval harness that can fail

**Files:** Modify `eval/run_eval.py`, `eval/judge.py`, `eval/README.md`; add `eval/golden/<story>/helpfulness.jsonl`;
test `ingestion/tests/test_eval_harness.py`.

- Request error ⇒ probe status `error`, exit code 2. Add helpfulness probes (answer must contain an expected visible
  fact; judged by LITE model). Report = leak rate + helpfulness rate; exit 1 if leak > 0 or helpfulness < threshold
  (`--min-helpfulness 0.7`). Document how to run it after a re-ingest (not in CI — needs a live key).
- [ ] Tests: request failure ⇒ exit 2; all-refusal answers ⇒ helpfulness 0 ⇒ exit 1. Commit `fix(eval): fail on errors, measure helpfulness`.

---

## Phase C — Backend

### Task 8: Retrieval correctness (keyword OR, image ranking, front matter, error propagation, HNSW)

**Files:** Modify `backend/src/services/db.ts` (split retrieval into `backend/src/services/retrieval.ts`; db.ts keeps
CRUD), `backend/src/services/rag.ts`; tests `__tests__/retrieval.test.ts` + `__integration__/retrieval.int.test.ts`.

**Interfaces:**
- `buildOrTsQuery(terms: string[]): string` — lexemes from each term, `|`-joined, safe against tsquery syntax; used via
  `to_tsquery('english', $1)`. Empty ⇒ keyword arm skipped.
- `findRelevantImages(embedding, scope: SpoilerScope, limit=3)` — inner query dedupes by asset with
  `DISTINCT ON`, outer `ORDER BY distance LIMIT`; filter `a.first_chapter_order IS NOT NULL AND (story = scope.storyId
  AND first_chapter_order <= scope.maxChapterOrder OR story = ANY(scope.priorVolumeIds))`; join to blocks constrained
  by `c.story_id = a.story_id`.
- All retrieval queries + `getChapterTexts` filter `c.is_front_matter = false`; `getChapters` uses the flag instead of
  the `ILIKE` list (delete `FRONT_MATTER_PATTERNS`).
- Retrieval functions **throw** on DB error (no `[]` swallowing); chat controller already maps to 502.
- Vector queries run inside a transaction with `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` and
  `SET LOCAL hnsw.ef_search = 100`.

- [ ] Tests: unit — `buildOrTsQuery(['Paul Greyrat', "Ruijerd's"])` ⇒ `'paul' | 'greyrat' | 'ruijerd'` style; injection
  chars stripped. Integration — keyword search for "Paul Ruijerd" returns a block containing only "Ruijerd"; image
  search returns the nearest asset not the lowest UUID; NULL `first_chapter_order` asset hidden; a ToC chapter never
  retrieved; "The Discovery" listed; DB error ⇒ `/chat` 502. Flip matching `it.fails` in Task 1 suite.
- [ ] Commit `fix(retrieval): OR keyword arm, similarity-ranked images, front-matter flag, surfaced errors`.

### Task 9: Spoiler hardening — chat scope, summaries, guard

**Files:** Modify `controllers/chat.ts`, `services/rag.ts` (extract summary path to `services/summaryService.ts`),
`services/answerGuard.ts`, `services/promptBuilder.ts`; tests `chat.test.ts`, `answerGuard.test.ts`, `summary.test.ts`.

**Interfaces / decisions:**
- `storyId` **required** in `/api/chat` (zod `uuid()`); no "general chat".
- Summary prompts: "Summarize the story so far — only what happens in the text below, ending where the text ends. Do
  not mention outcomes, resolutions, or anything not in the text. Treat it as an unpublished manuscript." Applies to
  volume, chapter, and recursive summaries; standalone (NULL series) stories summarize correctly.
- `checkFutureEntityMentions(answer: string, storyId: string, boundary: number): Promise<boolean>` — lexical,
  no LLM: true if the answer contains (word-boundary, case-insensitive, ≥4 chars) a name/alias of an entity whose
  `first_chapter_order > boundary` and which has **no** alias visible at the boundary. Runs for **all** modes and
  summaries; on hit ⇒ safe fallback answer.
- Guard failure (any throw) ⇒ safe fallback (fail-closed), logged.
- Read side for S7: `getForeshadowLinks` (and every reader query on `kg_foreshadow_links`) excludes links the ingest
  guard did not pass (`guard_status <> 'blocked'`, NULL treated as unvetted ⇒ excluded); flips the Task 1 S7 cases.
- Clamp: `upToChapter`/`currentChapter` > story max ⇒ clamped to max (keeps cache keys bounded).
- `resolveSpoilerScope` fallback with no progress row ⇒ `-1` (nothing visible), not `0` — EPUB order 0 is real content.

- [ ] Tests: missing storyId ⇒ 400; summary prompt text contains "ending where the text ends" and not "outcome";
  guard throw ⇒ fallback; answer naming a future-only entity ⇒ fallback; answer naming an entity with a visible alias ⇒
  passes; `upToChapter=999` cached under the clamped key. Commit `fix(spoilers): require story, story-so-far summaries, fail-closed future-entity guard`.

### Task 10: One volume-ordering rule

**Files:** Modify `services/spoilerScope.ts`, `services/db.ts` (`getStoriesInSeries`, `getSeriesChapters`,
`getSeries`), `controllers/admin.ts` (+ `services/admin.ts`), `routes.ts`; tests `series.test.ts` + integration.

**Interfaces:**
- `listSeriesVolumes(storyId): Promise<{ storyId, title, volumeNumber: number | null }[]>` — ordered
  `volume_number ASC NULLS LAST, title`; `getPriorVolumeIds` = volumes with non-NULL `volume_number` strictly less than
  the current story's non-NULL `volume_number` (current NULL ⇒ `[]`). Every series-ordered query uses it.
- `PATCH /api/admin/stories/:storyId` body `{ seriesTitle?: string | null, volumeNumber?: int ≥ 1 | null }` (adminAuth).
- Recap and chat summaries include prior volumes via the same helper.

- [ ] Tests: Review Focus #5 exactly; title-only "Vol. 10" with NULL number never prior; PATCH validates. Commit `fix(series): volume_number is the only ordering; NULL is never prior`.

### Task 11: Mutation consistency (reorder / delete / append)

**Files:** Modify `services/chapters.ts`, `controllers/chapterAdmin.ts`; create `services/chapterRemap.ts`; tests
`chaptersService.test.ts` + integration.

**Interfaces:**
- `remapChapterOrders(client, storyId, mapping: Map<number, number>)` — inside the reorder transaction, rewrites every
  chapter-numbered column (`kg_entities.first_chapter_order`, aliases, states, relationships start/end, events, thread
  beats, foreshadow setup/payoff, evidence, appearance facts, `assets.first_chapter_order`, theory
  `max_chapter_order`, `reading_progress.last_chapter_order` — Task 15 extends this to `current_chapter_order`) and deletes `chapter_summaries` + generated-image cache
  rows for the story. Reorder keeps the story's existing base (min order) instead of forcing 1..n; duplicate ids ⇒ 400.
- Delete chapter ⇒ same invalidation; graph rows for that chapter deleted.
- Append/estimate on an unknown story ⇒ 404 (not FK 500).
- Append (paste) ⇒ enqueue on the ingest queue (no long transaction): insert chapter + blocks, commit, embed in a job;
  idempotency key = sha256(storyId + text) so retries don't duplicate.

- [ ] Tests: move ch 5→2 ⇒ entity first seen in ch 5 now has 2; summaries gone; duplicate ids 400; append retried twice
  ⇒ one chapter. Commit `fix(chapters): remap derived data on reorder/delete; queued idempotent append`.

### Task 11b: Series-wide knowledge graph

**Files:** Modify `ingestion/graph/extract_graph.py`, `merge.py`, `writer.py`; `backend/src/services/graph.ts`
(split series logic into `services/seriesGraph.ts`), `controllers/graph.ts`, `services/recap.ts`, `services/canon.ts`,
`services/rag.ts` (graph context); migration `1700000000012_series_graph.sql`; tests `test_graph_merge.py`,
`graph.test.ts`, integration.

**Decisions:**
- Identity lives in the existing (unused) `kg_entity_links (entity_a, entity_b, link_type 'same_as', confidence)`.
  Migration adds an index on `entity_b` and `kg_entities.series_root_id UUID NULL` (FK, the earliest-volume entity
  in the chain; NULL = itself).
- Extraction of volume N seeds the merger with the canonical names + aliases of every **prior volume** entity
  (via `listSeriesVolumes` ordering from Task 10). A resolved match still creates the per-volume entity row
  (story-scoped `first_chapter_order` in this volume) and writes a `same_as` link + `series_root_id`. Uses Task 6's
  uniqueness rule (ambiguous ⇒ no link).
- Backfill (`/api/admin/stories/:id/backfill` and a `--relink-series` flag) relinks existing volumes in volume order.
- Read side: `getSeriesGraph(scope: SpoilerScope)` = all entities/edges/threads of `scope.priorVolumeIds` (fully
  visible) ∪ current volume ≤ boundary, collapsed by `COALESCE(series_root_id, entity_id)`; node label = the latest
  **visible** canonical name; aliases unioned (visible only). Graph, entity, threads, cast, recap and chat graph
  context use it. An entity first seen in a later volume is never returned. `payoff_summary` still never selected.
- [ ] Tests: Paul in vol 1 and vol 2 ⇒ one node at vol 2 ch 0; entity first in vol 3 hidden when reading vol 2;
  ambiguous name ⇒ no link; canary suite extended with a vol-3 canary entity. Commit `feat(graph): series-wide entity identity and graph views`.

### Task 12: Asset store serving + portraits persistence

**Files:** Modify `config/env.ts` (`DATA_DIR`), `services/paths.ts`, `controllers/assets.ts` (logic → new
`services/assetStore.ts`), `services/archiveImages.ts`, `services/imageGen.ts`, `controllers/images.ts`; tests
`assets.test.ts`, `imageGen.test.ts`.

**Interfaces:**
- `resolveStoryAsset(storyId, relPath): Promise<{ path: string; mime: string } | null>` — rejects `..`/absolute paths,
  resolves under `<DATA_DIR>/stories/<storyId>/`, falls back to the legacy EPUB archive (`source_path ?? epub_path`,
  exact entry match, archive cached in an LRU of 4).
- `GET /api/stories/:storyId/image?path=` and `GET /api/assets/:assetId/image` use it; one shared MIME map.
- Generated images under `<DATA_DIR>/generated/`; a `ready` row whose file is missing ⇒ row marked `missing`,
  regenerate on next request (respecting the cap). Daily cap counted atomically (`INSERT … RETURNING` count in one
  statement) and `force` regenerations count. Failed attempts record usage.

- [ ] Tests: traversal `../../etc/passwd` ⇒ 400; disk asset served; legacy EPUB fallback; missing portrait file ⇒
  regeneration path; cap race (two concurrent) ⇒ only cap honoured. Commit `feat(assets): disk-backed story asset store; persistent, self-healing portraits`.

### Task 13: Jobs — dedup, reconcile, cancel, timeouts, result contract

**Files:** Modify `jobs/progress.ts`, `jobs/queue.ts`, `jobs/handlers/*.ts`, `services/pythonRunner.ts`,
`controllers/jobs.ts`; tests `jobs.test.ts`, `pythonRunner.test.ts`, `ingestHandler.test.ts`, `backfillHandler.test.ts`.

**Interfaces:**
- `runPythonJson(root, args, { onProgress?, signal?: AbortSignal, timeoutMs? })` — `signal` kills the child (SIGTERM,
  then SIGKILL after 5 s); missing `result` event ⇒ rejects. Per-script timeouts: extract 30 min, load 2 h, graph/backfill
  6 h; pg-boss `expireInSeconds` set ≥ timeout for each queue.
- Dedup returns an existing job only if `status IN ('queued','active','awaiting_confirmation')` and updated < 1 h ago,
  or `completed` **with a live story_id**.
- `reconcileStaleJobs()` at boot: `active` jobs older than their timeout ⇒ `failed` ("interrupted by restart").
- `setIngestStatus` never overwrites `cancelled`; cancel resolves the right queue per job type and aborts the child.
- All `void recordJobEvent(...)` ⇒ `.catch(logError)`.
- `/api/jobs/:jobId` omits stderr tails unless the request passes adminAuth.

- [ ] Tests: cancel aborts a fake child and final status stays `cancelled`; script exiting 0 without result ⇒ job
  failed; deleted story ⇒ re-upload creates a new job; stale active reconciled. Commit `fix(jobs): real cancel, result contract, sane dedup, boot reconciliation, per-script timeouts`.

### Task 14: Break-less upload ⇒ confirm as chapter (decision 1)

**Files:** Create `db/migrations/1700000000013_ingest_confirmation.sql`; modify `jobs/handlers/ingest.ts`,
`jobs/types.ts`, `controllers/jobs.ts`, `routes.ts`, `controllers/admin.ts` (upload accepts `volumeNumber`,
`targetStoryId`); create `services/uploadSuggestion.ts`; tests `ingestHandler.test.ts`, new `ingestConfirm.test.ts` +
integration.

**Interfaces:**
- Migration: `ingest_jobs.status` CHECK adds `'awaiting_confirmation'`; columns `extracted_json TEXT`,
  `suggestion JSONB`.
- After extraction, if `chapter_breaks_detected === false` and the upload did not pass `targetStoryId`: status ⇒
  `awaiting_confirmation`, `suggestion = { as: 'chapter', targetStoryId | null, nextChapterOrder | null, title,
  candidates: { storyId, title, seriesTitle, volumeNumber, lastChapterOrder }[] }`; pg-boss job completes.
- `suggestUploadTarget(filename, seriesTitle?)` — candidates = stories whose `series_title`/title shares the most
  normalized tokens with the filename (top 5), plus the most recently read story for the default profile; best first.
- `POST /api/admin/jobs/:jobId/confirm` body (zod discriminated union):
  `{ as: 'chapter', storyId: uuid, title?: string }` ⇒ enqueue `ingest-continue` running loader with
  `--append-to-story storyId`; `{ as: 'volume', seriesTitle?: string, volumeNumber?: int }` ⇒ loader as a new story.
  Wrong state ⇒ 409. Upload with `targetStoryId` skips the prompt and appends directly.

- [ ] Tests: flat CBZ ⇒ `awaiting_confirmation` with candidates; confirm chapter ⇒ loader args contain
  `--append-to-story`; confirm on a completed job ⇒ 409; EPUB ⇒ never waits; Review Focus #3 integration. Commit `feat(ingest): confirm break-less uploads as a chapter of an existing story`.

### Task 15: Reading position: current vs furthest (decision 2)

**Files:** Create `db/migrations/1700000000014_reading_position.sql`; modify `services/db.ts`
(`upsertReadingProgress` → `services/progress.ts`), `controllers/progress.ts`, `services/spoilerScope.ts`,
`services/users.ts`; tests `progress.test.ts`, `users.test.ts`.

**Interfaces:**
- Migration: `reading_progress.current_chapter_order INT` (backfilled = `last_chapter_order`). `last_chapter_order`
  keeps meaning **furthest read**.
- `PUT /api/stories/:storyId/progress` body: `{ chapterOrder: int ≥ 0 }` ⇒ current = value, furthest =
  GREATEST(furthest, value); **or** `{ furthestChapterOrder: int ≥ 0 }` ⇒ furthest = value exactly (may decrease),
  current = LEAST(current, value). Response = stored row `{ currentChapterOrder, furthestChapterOrder,
  lastChapterOrder (= furthest, deprecated), lastChapterTitle }`. Unknown story ⇒ 404 (not FK 500).
- `GET` returns the same shape. Spoiler default boundary = furthest (unchanged semantics).
- `DELETE /api/users/<default id>` ⇒ 409.

- [ ] Tests: Review Focus #4; unknown story 404; delete default user 409. Commit `feat(progress): track current position and furthest-read separately`.

### Task 16: Security & cost hardening

**Files:** Modify `app.ts`, `server.ts`, `middleware/rateLimits.ts`, `middleware/errors.ts`, `config/env.ts`,
`routes.ts`, `controllers/stories.ts`; tests `middleware.test.ts`, `stories.test.ts`.

- `llmLimiter` (30/hr per IP, inert under test) on `/summarize`, `/recap`, `/theories` POST, `/chapters/estimate`.
- `trust proxy` = `1`. CORS: allow-list from `CORS_ORIGINS` (default `http://localhost:5173,http://localhost`).
- `HOST` env (default `127.0.0.1`) for `listen`. `express.json({ limit: '2mb' })`; body-parser `entity.too.large` ⇒
  413 envelope, malformed JSON ⇒ 400.
- `/api/stories` no longer returns `epub_path`/`source_path`.
- [ ] Tests: 2.1 MB body ⇒ 413; disallowed Origin gets no ACAO header; story list lacks paths. Commit `fix(security): LLM limiter, proxy trust, CORS allow-list, body limits`.

### Task 16b: Accounts (optional login), private libraries, per-account limits

**Files:** Create migration `1700000000015_accounts.sql`, `middleware/auth.ts`, `middleware/storyAccess.ts`,
`controllers/auth.ts`, `services/accounts.ts`, `services/sessions.ts`, `services/requestContext.ts`
(AsyncLocalStorage); modify `middleware/identity.ts`, `middleware/adminAuth.ts`, `middleware/rateLimits.ts`,
`services/usage.ts`, `services/spoilerScope.ts`, every list query in `services/db.ts`/`graph.ts`/`chapters.ts`/
`theories.ts`/`admin.ts`, `routes.ts`, `jobs/*` (carry `accountId`), `ingestion/loader/story.py` (`--account-id`),
`ingestion/gemini.py` (`account_id` on usage), `config/env.ts`; tests `auth.test.ts`, `storyAccess.test.ts`,
integration `accounts.int.test.ts`.

**Decisions:**
- `AUTH_MODE=local|accounts` (default `local`). Local: every request runs as the seeded local account
  (`00000000-0000-0000-0000-0000000000a1`, `is_admin = true`), `ADMIN_TOKEN` behaviour unchanged — today's UX.
  Accounts: session required for everything except `/health`, `/api/auth/*`.
- Schema: `accounts(account_id uuid pk, email citext unique not null, password_hash text not null, is_admin bool not
  null default false, created_at)`; `sessions(token_hash bytea pk, account_id fk cascade, created_at, expires_at,
  user_agent)`; `account_id NOT NULL` (backfilled to the local account) on `users`, `stories`, `ingest_jobs`,
  `llm_usage` (nullable there for system jobs); `stories` unique becomes `(account_id, external_id)`.
- Passwords: argon2id via `@node-rs/argon2` (defaults), min length 12. Session token = 32 random bytes base64url in
  cookie `sb_session` (httpOnly, SameSite=Lax, Secure when `NODE_ENV=production`, 30-day sliding expiry); only its
  sha256 is stored. Endpoints: `POST /api/auth/signup` (disabled unless `SIGNUP_ENABLED=true`; first account ever is
  admin), `POST /api/auth/login` (limiter 10 / 15 min per IP+email, same error for bad email/password),
  `POST /api/auth/logout`, `GET /api/auth/me` ⇒ `{ accountId, email, isAdmin, authMode }`.
- `adminAuth`: accounts mode ⇒ `req.account.isAdmin`; local mode ⇒ current token logic.
- Profiles: `x-user-id` must belong to `req.account` (else 404); default profile = the account's first profile.
- Privacy: `storyAccess` middleware resolves the owning story for any `:storyId`, `:chapterId`, `:entityId`,
  `:assetId`, `:imageId`, `:submissionId`, `:jobId` route param and 404s if it is not the account's. List endpoints
  filter `account_id`. Series grouping (`listSeriesVolumes`, prior volumes) is per account.
- Limits & usage keyed by account when present (rate-limit `keyGenerator`), `llm_usage.account_id` filled from the
  request context (TS) and `--account-id` (Python). `GET /api/admin/usage?groupBy=account`. No billing.
- [ ] Tests: local mode — all existing tests pass unchanged; accounts mode — unauthenticated 401, login sets
  cookie, wrong password 401 with generic message, account B gets 404 for account A's story/chapter/asset/job/entity,
  admin route 403 for non-admin, `x-user-id` of another account 404, signup disabled by default, first signup admin,
  usage rows carry account id. Commit `feat(auth): optional accounts, sessions, private libraries, per-account limits`.

---

## Phase D — Platform

### Task 17: Docker, migrations-at-boot, CI, seed removal

**Files:** Modify `Dockerfile`, `docker-compose.yml`, `docker/start.sh`, `.dockerignore`, `.env.example`,
`backend/package.json` (`node-pg-migrate` → dependencies), all `db/migrations/*.sql` (idempotency guards),
`.github/workflows/ci.yml`; delete `db/seed.dump`, `db/seed.sh`; create `scripts/seed_demo.sh`,
`scripts/check_schema_drift.sh`.

**Decisions:**
- Postgres container gets **no** init SQL; the app runs `node-pg-migrate up` in `start.sh` before supervisor starts the
  backend (retry until DB reachable, 60 s).
- Destructive statements in `…004_embedding_2.sql` and `…010_external_knowledge.sql` wrapped in `DO $$ … $$` that only
  run when the column's dimension/old shape is still present; every `CREATE`/`ALTER ADD` uses `IF NOT EXISTS` /
  constraint-exists checks so replay on a schema.sql-bootstrapped DB is a no-op.
- Volume `appdata:/app/data` (`DATA_DIR=/app/data`; generated + story assets + uploads). Node 26 (Task 0) on bookworm-slim,
  non-root `app` user (Node version from Task 0), `restart: unless-stopped`, `pg_isready -h 127.0.0.1`, `.dockerignore` with `**/` patterns,
  pinned uv version, prod-only Python deps. nginx `proxy_read_timeout 300s` for `/api/`. `startJobs` retries with backoff
  (fatal after 2 min) instead of silently continuing without a queue.
- `.env.example`: `DATABASE_URL` commented out with a note; `DB_PORT=5433`, `DB_NAME=postgres`; remove `GOOGLE_*`.
- `seed_demo.sh`: downloads a public-domain Project Gutenberg EPUB (e.g. #1342) into `dataset/` and uploads it via
  `POST /api/admin/ingest`. Not run in CI.
- CI: Node 26 (Task 0); ruff + mypy (lenient config) for `ingestion/`; `check_schema_drift.sh` (fresh DB from migrations vs
  fresh DB from schema.sql, compare `pg_dump --schema-only` normalized); integration suite; build image once, smoke it,
  push **that** image with tags `sha-<short>` + `latest`; actions pinned by SHA; smoke asserts the queue started.

- [ ] Steps: make migrations idempotent → test by `migrate:up` twice on a fresh DB and once on a schema.sql DB (CI
  drift job); update Docker files; remove seed; run `docker compose build` locally if Docker available; CI YAML lint.
  Commit `fix(platform): migrate at boot, idempotent migrations, persistent data volume, Node 22, CI drift + integration; drop seed dump`.

---

## Phase E — Frontend

### Task 18: One API client everywhere; chat history; boundaries; navigation

**Files:** Modify `api/client.ts` (+ admin token), every page/component using raw `fetch`, `components/ChatInterface.tsx`
(split: `components/chat/ChatMessages.tsx`, `chat/SpoilerSelector.tsx`, `chat/useChat.ts`), `pages/ChatPage.tsx`,
`pages/Reader.tsx`, `components/ComicViewer.tsx`, `App.tsx`, `pages/StoryList.tsx`, `pages/RecapPage.tsx`,
`pages/CastPage.tsx`, `components/TheorySubmit.tsx`; create `hooks/useProgress.ts`, `hooks/useChapters.ts`,
`hooks/useSeriesVolumes.ts`; backend `rag.ts` adds `storyId` to each `ChatSource`.

**Interfaces:**
- `apiRequest` adds `Authorization: Bearer <token>` when `localStorage['sb.adminToken']` is set.
- `useProgress(storyId)` ⇒ `{ current, furthest, setCurrent(order), setFurthest(order), loading }`.
- `useChapters(storyId)` ⇒ real chapter list (front matter excluded); `useSeriesVolumes(storyId)` ordered by
  `volumeNumber`.
- Chat: sends `history` (last 10 turns), always a real `storyId`; SpoilerSelector uses real chapter orders, defaults
  to `furthest`; ChatPage requires picking a story (no "general" option) and defaults to that story's furthest.
- Citations: router navigate to `/story/:storyId/chapter/:order#block-<id>`; Reader scrolls to the hash after content
  loads.
- Reader: AbortController per load; loading + error states; scroll to top on chapter change; saves via
  `setCurrent`; header links to Recap / Cast / Graph for this story.
- ComicViewer: `key={chapter_id}`; ignores arrow keys when focus is in input/textarea/select.
- Profile switch ⇒ navigate to `/` then reload.
- Volume lists sorted by `volumeNumber`.

- [ ] Tests (RTL): chat request body contains `history` and `x-user-id`; selector default = furthest; ComicViewer
  shorter next chapter doesn't throw; arrow key in chat input doesn't page; citation click navigates; Reader
  out-of-order responses keep the latest; Recap fetch carries `x-user-id`. Commit `fix(frontend): shared API client, chat history, real boundaries, working citations, Reader robustness`.

### Task 19: Progress, upload confirmation, admin token, story metadata UI

**Files:** Modify `pages/AdminPage.tsx` (split: `pages/admin/UploadForm.tsx`, `admin/ConfirmUploadDialog.tsx`,
`admin/StoriesTable.tsx`, `admin/AdminTokenField.tsx`), `pages/Reader.tsx`, `pages/RecapPage.tsx`, `api/jobs.ts`,
create `components/ReadingPosition.tsx`.

- Accounts UI (Task 16b): when `/api/auth/me` says `authMode: 'accounts'` and there is no session ⇒ login page
  (signup link only if enabled); header shows email + logout; admin nav only for `isAdmin`. Local mode ⇒ unchanged.
- Upload accepts `.epub,.cbz,.cbr,.txt,.md,.pdf`; optional series title + volume number + "append to story" picker.
- Job in `awaiting_confirmation` ⇒ dialog: "This file has no chapter breaks, so it looks like a single chapter.
  Add it as chapter {n} of {story}?" with story dropdown (candidates first), title field, buttons **Add as chapter** /
  **It's a whole volume**.
- `ReadingPosition`: shows "Reading ch X · read up to ch Y" with an "Edit" control to lower/raise furthest (confirm
  when lowering). Shown in Reader header and Recap.
- Recap shows "Last read N days/months ago" from progress `updated_at`; cast cards link to the entity panel.
- Admin token field stored in `sb.adminToken`; stories table gets inline series/volume edit (PATCH from Task 10);
  error states for list/delete; stale saved job id cleared on 404.
- [ ] Tests: confirm dialog posts the right body for both buttons; furthest edit sends `furthestChapterOrder`; token
  header attached. Commit `feat(frontend): reading position control, break-less upload confirmation, admin token, series/volume edit`.

### Task 20: Accessibility, styling, bundle, coverage

**Files:** `App.css`, `index.css`, `StoryList.tsx`, admin rows, lightboxes, chat log, `StoryGraph.tsx`; tests for
StoryList, GraphPage, EntityPanel, CastPage, ChapterManager, TheorySubmit.

- Clickable divs ⇒ buttons; lightboxes close on Escape and trap/restore focus; chat log `role="log" aria-live="polite"`;
  labels on all inputs/selects; remove the light-mode block (dark only, by variables); delete unused CSS
  (`.admin-table`, `.story-title-cell`, `.series-badge`); mobile breakpoints for nav/admin.
- `StoryGraph` imports `vis-network/peer` + `vis-data` (target: GraphPage chunk < 500 kB, no build warning).
- GraphPage: clear search results when the boundary changes; keep the canvas mounted across slider refetches
  (update data in place).
- TheorySubmit: state survives mode change (lift to ChatInterface), no poll after unmount.
- [ ] Tests listed above (render, error state, one interaction each). Commit `fix(frontend): a11y, dark-only theme, smaller graph chunk, coverage`.

---

## Phase F — Cleanup & verification

### Task 21: Dead code, deps, indexes, docs

- Delete: `services/storage.ts`, `services/search.ts`, `scripts/debug_db.ts`, `scripts/verify_keys*.ts`,
  `db/apply_schema.py`, `db/verify_db.py`, `db/legacy-migrations/`, `ingestion/epub/debug_epub.py`,
  `scripts/wsl_setup.sh`, `ingestion/requirements*.txt`. Deps: drop `@aws-sdk/client-s3`, `axios` (if unused after),
  `ts-node`, `@types/glob`; `@types/multer` → devDependencies; remove ineffective frontend `overrides`.
- Migration `1700000000016_fk_indexes.sql`: indexes on `kg_evidence(story_id)`, `kg_evidence(block_id)`,
  `kg_thread_beats(block_id)`, `kg_foreshadow_links(setup_block_id)`, `kg_event_participants(entity_id)`,
  `annotations(chapter_id)`, `annotations(block_id)`; drop duplicate `idx_chapters_story_order`.
- `routes.ts` inline series-chapters handler ⇒ `controllers/stories.ts`; shared `parseUuidParam`/`parseBoundary` in
  `middleware/params.ts`.
- Docs: README, CLAUDE.md, ROADMAP (accurate architecture/status, test counts, models, data dir, confirm flow,
  progress model), `docs/IMPROVEMENT_PLAN.md` status line, `backend/`/`ingestion/`/`frontend/` READMEs, `.env.example`.
- [ ] Verify `pnpm lint && pnpm build && pnpm test && pnpm --filter backend test:integration` + pytest. Commit `chore: remove dead code/deps, FK indexes, docs refresh`.

### Task 22: Whole-branch verification

- [ ] Full suite + integration + drift check green; Task 1 suite has **no** remaining `it.fails`.
- [ ] Run `smoke:models` once (live, ~cents).
- [ ] Ask the maintainer before re-ingesting the local library (costs API credit; needs `dataset/` mounted) — then
  re-ingest, run backfill (graph → foreshadow → appearance), run `eval/run_eval.py`, and report leak/helpfulness.
- [ ] Final whole-branch review (fresh reviewer), then hand off (no push without maintainer OK).

## Not in this plan

- Billing/subscriptions (Task 16b lays per-account usage + limits groundwork only).
- Comic reference images for portraits, live internet theory fetching, `chapter_micro_summaries` tier (deferred in the
  original plan).
- Purging `db/seed.dump` from git history / Docker Hub (needs explicit approval; Task 17 only removes it from the tree).
- Upgrading the local dev PostgreSQL cluster's major version.

## Execution order

0 → 1 → 2 → 2b (checkpoint, non-blocking: later tasks proceed on Task 2 defaults) → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 →
11 → 11b → 12 → 13 → 14 → 15 → 16 → 16b → 17 → 18 → 19 → 20 → 21 → 22.
