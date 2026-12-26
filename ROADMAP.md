# Story Bytes Roadmap

## Vision

A local-first story knowledge base that ingests novels and comics, maintains a vector-indexed content store, and provides an LLM-powered assistant that can answer questions, generate summaries, and surface relevant images -- all while respecting a user-specified spoiler boundary.

---

## Current Architecture

```
dataset/*.epub
    |  (Python: extract_epub.py)
    v
processed/*.json
    |  (Python: load_to_db.py + embeddings)
    v
PostgreSQL (stories, chapters, blocks, embeddings, assets, annotations, external_knowledge)
    |
    v
Express 5 API (TypeScript)
    |-- GET  /api/stories, /api/chapters/:id
    |-- POST /api/chat  -->  RAG: embed query -> vector search -> Gemini 2.5 Flash
    v
React 19 SPA (Vite)
    |-- StoryList page
    |-- Reader page + ChatInterface sidebar
```

### What Works

| Component | Status | Details |
|---|---|---|
| EPUB extraction | Working | Text + images, TOC-spine mapping, raw HTML preserved |
| Database schema | Working | 10 tables with constraints, indexes, CASCADE deletes |
| Backend API | Working | Stories, chapters, chat endpoints; Zod validation |
| Frontend | Working | Story list, chapter reader, chat sidebar |
| Web search | Working | Google Custom Search for external knowledge (theories, wiki) |
| Spoiler filtering | Designed | `findSimilarBlocks` filters by `chapter_order <= currentChapter` |

### All Known Bugs Fixed (v1.0)

- Embedding model mismatch resolved (migrated to `gemini-embedding-001` everywhere)
- pgvector enabled with HNSW indexes
- 49 backend tests + 133 Python tests passing
- Cross-volume spoiler support
- Scene breaks render correctly
- Chapter mismatch fixed

---

## Accounts and private libraries ✅ (API)

`AUTH_MODE=accounts`: login, sessions, per-account libraries, rate limits and usage (no billing).
Next: login UI, quotas, deciding what non-admin accounts may manage in their own library.

## v1.0 Release Features

### Standalone Chat Page ✅ COMPLETE
- `/chat` route — full-page chat interface independent of reader
- Story and chapter selectors at top
- Works without selecting a story (general chat mode)
- Reuses ChatInterface component with optional props

### Admin/Ingestion Page ✅ COMPLETE
- `/admin` route — manage stories and trigger ingestion
- Stories table with chapter/block/embedding/asset counts
- Delete story with cascade cleanup
- Upload EPUB/CBZ/CBR with full 3-step pipeline:
  1. Extract (epub/comic parser)
  2. Load + Pass 1 image tagging
  3. Pass 2 enrichment with full story context
- Re-enriches entire series when adding a new volume

### S3 Storage Abstraction ✅ COMPLETE
- `@aws-sdk/client-s3` integrated
- `backend/src/services/storage.ts` — abstraction layer
- Optional S3 env vars (`AWS_BUCKET`, `AWS_REGION`)
- Local filesystem remains default; S3 is opt-in
- `--upload-s3` flag ready for ingestion pipeline

---

## Phase 1: Foundation Fixes ✅ COMPLETE

> Priority: **CRITICAL** -- nothing else works until this is fixed.

### 1.1 Enable pgvector

- Uncomment `CREATE EXTENSION IF NOT EXISTS vector` in `db/schema.sql`
- Ensure pgvector is installed in local PostgreSQL

### 1.2 Migrate embedding storage

- Change `FLOAT8[]` to native `vector(768)` for:
  - `block_embeddings.vector`
  - `chapter_embeddings.vector`
  - `knowledge_embeddings.vector`
- Create migration: `db/migrations/001_enable_pgvector.sql`

### 1.3 Add HNSW indexes

```sql
CREATE INDEX idx_block_embeddings_vector
  ON block_embeddings USING hnsw (vector vector_cosine_ops);

CREATE INDEX idx_knowledge_embeddings_vector
  ON knowledge_embeddings USING hnsw (vector vector_cosine_ops);
```

### 1.4 Unify embedding model

- Switch `ingestion/load_to_db.py` from `all-MiniLM-L6-v2` to Gemini `gemini-embedding-001`
- Remove `sentence-transformers` dependency, use Google GenAI API with batching
- Re-ingest all 5 processed volumes with correct 768-dim embeddings

### 1.5 Verify and test

- Confirm `backend/src/services/db.ts` queries work against pgvector `vector(768)` columns
- Add `backend/src/__tests__/rag.test.ts`: verify `findSimilarBlocks` returns results, spoiler filtering works

### Files

- `db/schema.sql` -- enable extension, migrate types, add indexes
- `db/migrations/001_enable_pgvector.sql` -- migration script
- `ingestion/load_to_db.py` -- switch embedding model
- `backend/src/__tests__/rag.test.ts` -- new integration test

---

## Phase 2: CBZ/CBR Comic Ingestion ✅ COMPLETE

> Extend ingestion to support image-based comics alongside EPUB novels.

### 2.1 Comic archive parser

- New `ingestion/comic/extract_comic.py`
- CBZ: Python `zipfile` stdlib (ZIP of images)
- CBR: `rarfile` package (RAR of images)
- Sort pages numerically, output same JSON structure as EPUB extraction

### 2.2 Chapter detection

- **Default**: Each archive file = one chapter
- **Optional**: User-provided chapter boundary config via CLI (`--chapter-breaks 0,24,50,...`)
- Future: Auto-detect chapter separator pages

### 2.3 OCR pipeline

- New `ingestion/comic/ocr.py`
- Primary: Tesseract via `pytesseract` (local, free)
- Preprocessing: Grayscale + thresholding for cleaner results
- Manga: `manga-ocr` package for Japanese text
- Output: Text blocks alongside image blocks per page

### 2.4 Schema changes

- Add `content_type TEXT CHECK (content_type IN ('novel', 'comic', 'manga'))` to `stories` table
- Migration: `db/migrations/002_story_content_type.sql`

### 2.5 Unified loader

- Extend `ingestion/load_to_db.py` with `--format epub|cbz|cbr` flag
- Both extraction pipelines produce identical JSON structure
- DB loading code stays unified

### Files

- `ingestion/comic/extract_comic.py` -- new comic parser
- `ingestion/comic/ocr.py` -- new OCR pipeline
- `ingestion/load_to_db.py` -- extend with format flag
- `db/schema.sql` + `db/migrations/002_story_content_type.sql`

---

## Phase 3: Image Intelligence Pipeline ✅ COMPLETE

> Multi-pass image analysis to map images to characters, locations, and scenes.

### Pass 1 -- Ingest-time basic tagging

During ingestion, use Gemini vision (multimodal) to generate basic metadata for each image:

- **What**: Raw visual description, detected elements (appearance, setting, mood, action)
- **Store in `assets` table**:
  - `visual_description TEXT` -- "A red-haired girl sparring with a tall dark-skinned woman in a grassy field"
  - `visual_tags JSONB` -- `{"characters_visual": ["red-haired girl", "tall dark-skinned woman"], "setting": "grassy field", "mood": "intense", "action": "sparring"}`
- **Image embeddings**: Embed the visual description text with `gemini-embedding-001`, store in new `asset_embeddings` table with HNSW index
- At this stage, the model doesn't know character names -- only visual features

### Pass 2 -- Post-ingestion enrichment

After all chapters are loaded, run an enrichment script with full story context:

- New script: `ingestion/enrich_images.py`
- For each image, provide the VLLM with:
  - The image itself
  - Surrounding text blocks (before/after in chapter)
  - Character list built from the full story text
  - Chapter context and title
- **Update `assets.enriched_metadata JSONB`**:
  - `{"characters": ["Eris Boreas Greyrat", "Ghislaine Dedoldia"], "location": "Fittoa Region - Boreas estate grounds", "scene": "sword training"}`
- This resolves "red-haired girl" to "Eris Boreas Greyrat"

### Pass 3 -- Query-time image selection

When the RAG pipeline retrieves text context, also surface relevant images:

- `backend/src/services/db.ts`: New `findRelevantImages(embedding, storyId, currentChapter)` -- vector search against `asset_embeddings` with spoiler filtering
- `backend/src/services/rag.ts`: Retrieve candidate images, include their enriched metadata in the LLM prompt, let the LLM judge which images to include
- Response shape changes from `string` to `{ answer, sources, images }`
- Images returned with asset IDs for frontend to fetch and display

### Schema additions

```sql
-- On assets table
ALTER TABLE assets ADD COLUMN visual_description TEXT;
ALTER TABLE assets ADD COLUMN visual_tags JSONB DEFAULT '{}';
ALTER TABLE assets ADD COLUMN enriched_metadata JSONB DEFAULT '{}';

-- New table
CREATE TABLE asset_embeddings (
  asset_id    UUID REFERENCES assets(asset_id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dimensions  INT NOT NULL,
  vector      vector(768),
  PRIMARY KEY (asset_id, model)
);
CREATE INDEX idx_asset_embeddings_vector
  ON asset_embeddings USING hnsw (vector vector_cosine_ops);
```

### Files

- `ingestion/load_to_db.py` -- add Pass 1 image tagging during load
- `ingestion/enrich_images.py` -- new post-ingestion enrichment script
- `backend/src/services/db.ts` -- add `findRelevantImages`
- `backend/src/services/rag.ts` -- integrate image retrieval + LLM judging
- `db/schema.sql` + `db/migrations/003_image_intelligence.sql`

---

## Phase 4: Enhanced RAG and Spoiler-Free Intelligence ✅ COMPLETE

> Smarter retrieval, summarization, and foreshadowing awareness.

### 4.1 Foreshadowing prompt engineering

Modify the system prompt in `backend/src/services/rag.ts` to handle foreshadowing queries:

- Detect foreshadowing intent (keywords: "hint", "foreshadow", "what could X mean")
- Instruct LLM: examine provided context for recurring symbols, oddly specific statements, unexplained events
- Use hedging language ("This could be setting up...", "The author may be hinting at...")
- Never confirm actual future plot points, even from training data
- Add `mode` parameter to chat request: `'recall' | 'foreshadowing' | 'theory'`

### 4.2 Chapter-aware summarization

- New endpoint: `POST /api/stories/:storyId/summarize` with `{ upToChapter: number }`
- Fetch all `chapters.aggregated_text` where `chapter_order <= upToChapter`
- For long stories: Recursive summarization (summarize chunks, then summarize summaries)
- Include relevant images from Phase 3 in summary output
- Cache in new table: `chapter_summaries(story_id, up_to_chapter, summary_text, model, created_at)`

### 4.3 Hybrid search (keyword + semantic)

- Add PostgreSQL full-text search alongside vector search
- `findBlocksByKeyword(query, storyId, currentChapter)` using `ts_vector` / `ts_query`
- Combined scoring: `0.7 * semantic_similarity + 0.3 * keyword_relevance`
- GIN index on `chapter_blocks.text_content`
- Migration: `db/migrations/004_fulltext_search.sql`

### 4.4 Content-type-aware chunking

- For prose: Re-chunk long blocks at sentence boundaries (~200-400 tokens per chunk)
- For comics: Keep page-level granularity, combine OCR text from adjacent panels

### Files

- `backend/src/services/rag.ts` -- foreshadowing prompts, image-aware responses
- `backend/src/controllers/summary.ts` -- new summarization controller
- `backend/src/routes.ts` -- add summary route
- `backend/src/services/db.ts` -- hybrid search queries
- `db/migrations/004_fulltext_search.sql`

---

## Phase 5: Frontend and UX ✅ COMPLETE

> Make the application pleasant for reading and querying.

### 5.1 Spoiler cutoff selector

- Chapter picker in `ChatInterface.tsx` -- lets users override the auto-detected chapter
- Use case: "I've read ahead to chapter 15 but re-reading chapter 3 -- use 15 as spoiler limit"

### 5.2 Comic reader mode

- New `frontend/src/components/ComicViewer.tsx`
- Full-page image viewer with arrow key / swipe navigation
- Fit-to-width / fit-to-height toggle, zoom + pan
- Detect mode from story `content_type`

### 5.3 Image-aware chat responses

- **Inline images**: Images embedded in chat response where the LLM deemed relevant
- **Gallery view**: Expandable panel showing all relevant images for a response
- New backend endpoint: `GET /api/assets/:assetId/image` to serve stored images
- Add `react-markdown` for formatted responses with image support

### 5.4 Source citations

- RAG responses include `sources: [{ chapterOrder, blockId, title }]`
- Rendered as clickable links navigating to the referenced chapter/block

### 5.5 Story progress tracking

- New table: `reading_progress(user_id, story_id, last_chapter_order, updated_at)`
- Endpoint: `PUT /api/stories/:storyId/progress`
- "Continue Reading" button on story list
- Done: current position (follows the reader) is tracked apart from furthest-read (default spoiler boundary); the Reader/StoryList UI for it is still to come.

### 5.6 Responsive layout

- Mobile breakpoints: collapse sidebar to bottom sheet
- Keyboard navigation (arrow keys for chapters)

### Files

- `frontend/src/components/ChatInterface.tsx` -- spoiler selector, image display, citations
- `frontend/src/components/ComicViewer.tsx` -- new comic reader
- `frontend/src/pages/Reader.tsx` -- comic mode detection, keyboard nav
- `frontend/src/pages/StoryList.tsx` -- progress tracking UI
- `backend/src/controllers/assets.ts` -- new image serving endpoint

---

## Phase 6: Advanced Features

> Deep intelligence for serious readers.

### 6.1 Character knowledge graphs

- Tables: `characters`, `character_relationships`
- Extraction: Gemini analyzes chapter text + Phase 3's enriched image metadata
- Query integration: Character context pulled into RAG prompts
- Frontend: D3.js / vis.js network graph visualization

### 6.2 Plot thread tracking

- Table: `plot_threads(thread_id, story_id, title, status, started_chapter, resolved_chapter)`
- LLM-assisted extraction of narrative threads
- Frontend: Timeline visualization

### 6.3 Multi-volume / series support

- Table: `series(series_id, title)` + `stories.series_id`, `stories.volume_number`
- Cross-volume search up to current reading position
- Updated routing: `/series/:seriesId/volume/:vol/chapter/:order`

### 6.4 Annotations integrated with RAG

- Backend CRUD endpoints for the existing `annotations` table
- Text selection annotation popup in reader
- Annotation embeddings included in semantic search

---

## Phase 7+: Improvement Plan (spoiler-safe recap, incremental ingestion, theories, knowledge graph, image generation)

The next major body of work — self-serve incremental ingestion, spoiler-safe RAG hardening + a catch-up/recap
experience, a chapter-versioned knowledge graph, on-demand image generation, internet-theory external knowledge, and
the platform/quality foundation to support them — is planned in detail in **[`docs/IMPROVEMENT_PLAN.md`](docs/IMPROVEMENT_PLAN.md)**.

That document is the authoritative, dependency-ordered execution plan (milestones M1–M19 + Recap + Backfill), and it
reconciles the ~12 cross-pillar conflicts (one migration scheme, one entity table, one job queue, one extraction pass,
one external-knowledge subsystem, one usage table). The full underlying pillar designs and subsystem maps are in
[`docs/improvement-plan/pillar-designs-and-maps.md`](docs/improvement-plan/pillar-designs-and-maps.md). Start with the
"walking skeleton" (M1–M10b) which delivers the catch-up experience without the four heavy feature pillars.

**Status (2026-07): the improvement plan (M1–M19 + Recap + Backfill) is COMPLETE.**
- **Platform (M1–M6):** error/log/security spine, node-pg-migrate, Python runtime contract + `uv` packaging,
  users/profiles + identity + frontend API client + FE test framework, async ingestion (pg-boss), cost tracking + CI smoke.
- **RAG (M7–M10b) + Recap:** eval harness, spoiler hardening, citations/confidence/traces, retrieval quality ladder
  (query rewrite, RRF, budgeted context, chat history), answer guard, spoiler-safe recap with foreshadowing. embedding-2.
- **Incremental ingestion (M11–M13):** content-hash diff/append/replace, chapter management, paste-append, .txt/.md/.pdf, cost gate.
- **Knowledge graph (M14/M15):** chapter-versioned entities/relationships/threads/foreshadowing, GraphRAG, graph UI.
- **Image pillar (M16/M17):** appearance canon (spoiler-sliced) + live Nano-Banana portraits (cached, capped, private) + Cast UI.
- **Theories pillar (M18/M19):** paste → spoiler-classified (default-deny) external knowledge + theory-mode retrieval + submit UI.
- **M-Backfill:** one job brings an existing story up to the feature set (graph → foreshadow → appearance).

Deferred within the plan (noted, non-blocking): `chapter_micro_summaries` retrieval tier + reranker flag (M10),
comic reference images (M17), live internet-fetch for theories (M19, ToS-gated — paste covers it), seed-dump `SEED_DEMO`
reconciliation (§7, human decision).

- ✅ (2026-12-26) Models pinned to `gemini-3.8-flash` / `gemini-3.5-flash-lite` / `gemini-nano-banana-3`;
  `@google/genai` and `google-genai` on 3.x.

---

## Phase Dependencies

```
Phase 1 (Fix embeddings)
  |
  +---> Phase 2 (Comic ingestion) ---> Phase 3 (Image intelligence)
  |                                       |
  |                                       +---> Phase 4 (Enhanced RAG)
  |                                       |        |
  +---> Phase 5 (Frontend) <-------------/--------/
          |
          +---> Phase 6 (Advanced features)
          |
          +---> Phase 7+ (Improvement Plan — see docs/IMPROVEMENT_PLAN.md)
```

## Audit remediation

- [x] Chapter reorder/delete carry all chapter-numbered data with them; paste-append is queued and
  idempotent.
- [x] Loader: hash-based story identity, volume numbers, diff-by-default re-ingest, append-to-story,
  story-scoped image store, resumable embedding (migration 1700000000011)
- [x] Retrieval: OR keyword search, similarity-ranked images, `is_front_matter` flag everywhere, surfaced
  search errors, HNSW iterative scan (migration 1700000000012 backfills the flag; run `pnpm migrate:up`)
- [x] Spoiler hardening: chat requires a story, story-so-far summaries, fail-closed future-entity and
  payoff guards, guarded foreshadow links only, boundaries clamped with a `-1` default
- [x] One volume-ordering rule: `volume_number` only, NULL never prior; recap and chat summaries cover prior
  volumes; later/unnumbered volumes' entities are guarded; admin can set series and volume number
- [x] Series-wide knowledge graph: cross-volume identity, one node per character in graph, cast, recap and
  chat (migration 1700000000013; run `pnpm migrate:up`, then `extract_graph.py --relink-series`)
- [ ] Relink identities automatically after a renumber, regroup or chapter reorder/delete (links are dropped today)
- [x] Serve images from the asset store (`DATA_DIR`); portraits persisted there, self-healing, with an atomic
  daily cap (migration 1700000000014; run `pnpm migrate:up`)
- [x] Uploads without chapter breaks wait to be confirmed as a chapter or a volume (API; migration
  1700000000016, run `pnpm migrate:up`)
- [x] Upload UI for confirming them; series/volume, append-to-story and `.txt/.md/.pdf` on the upload form
- [x] Reading position shown and editable (Reader, Recap), "last read", cast cards open the entity panel
- [x] Login/signup page for `AUTH_MODE=accounts`; inline series/volume edit; append embedding progress
- [x] Docker applies idempotent migrations at start (no init SQL, no seed data), runs the backend
  unprivileged, publishes on loopback; CI checks schema drift and pushes the smoked image
- [x] Seed dump removed from the tree (`scripts/seed_demo.sh` instead)
- [x] Frontend: one API client, chat history, spoiler limit defaulting to the furthest chapter read, working
  citations, Reader/comic robustness, links to Recap/Cast/Graph from the Reader
- [x] Field to enter the admin token
- [ ] Citations into comics do not jump to the cited page
- [ ] Purge the seed dump from git history (maintainer step)

## Key Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Embedding model | Gemini `gemini-embedding-2` (1536-dim MRL) | Migrated off `gemini-embedding-001`; in-prompt task instruction, auto-normalized, HNSW-indexable (see IMPROVEMENT_PLAN §11) |
| Vector store | pgvector in PostgreSQL | Single database, HNSW indexes, sufficient for this scale |
| Image analysis | Gemini vision (multimodal) | Same API/billing as text; strong visual understanding |
| Foreshadowing | LLM prompt engineering at query time | Simpler than ingest-time tagging; more flexible |
| Image metadata | Multi-pass (basic -> enriched -> judged) | Ingest-time model lacks context; enrichment with full story resolves ambiguity |
| Image display | Inline in chat + expandable gallery | Best of both worlds for different use cases |
