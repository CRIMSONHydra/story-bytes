# Story Bytes Roadmap

## Vision

A local-first story knowledge base that ingests novels and comics, maintains a vector-indexed content store, and provides an LLM-powered assistant that can answer questions, generate summaries, and surface relevant images -- all while respecting a user-specified spoiler boundary.

---

## Current state (2026-12)

The improvement plan ([`docs/IMPROVEMENT_PLAN.md`](docs/IMPROVEMENT_PLAN.md), M1-M19 + Recap + Backfill) is
built, and the [2026-12-26 audit](docs/AUDIT_2026-12-26.md) of it has been remediated
([plan](docs/superpowers/plans/2026-12-26-audit-remediation.md)) and merged into `master` (PRs #9–#17).

```
upload / CLI  (EPUB, CBZ, CBR, TXT, MD, PDF, pasted text)
    |  pg-boss jobs -> Python: extract -> load (diff/append/replace) -> embed -> tag/enrich images
    |                 knowledge graph -> series links -> foreshadow links -> appearance facts
    v
PostgreSQL + pgvector (+ DATA_DIR for images, portraits and pending uploads)
    v
Express 5 API: spoiler scope -> retrieval (vector + keyword + graph + theories) -> Gemini -> answer guards
    v
React 19 SPA: library, reader/comic viewer, chat, recap, cast, graph, chapter manager, admin, login
```

| Area | State |
|---|---|
| Spoiler-safe chat, summaries, recap | Server-side boundary (furthest chapter read by default; a chosen chapter is honoured), future-entity and payoff guards, fail closed |
| Ingestion | Six formats, background jobs with timeouts, cancel and restart recovery; break-less uploads wait for confirmation; content-hash diff |
| Reading position | Current chapter and furthest chapter read, per profile, editable |
| Knowledge graph | Series-wide, one node per character, every fact quoted from its chapter |
| Images | Disk asset store; spoiler-safe portraits, cached, capped per day, self-healing; character galleries read in place, colour-insert art unlocked at the end of its volume |
| Accounts | Optional `AUTH_MODE=accounts`: login page, sessions, private libraries, per-account limits and usage |
| Models | `gemini-3.8-flash`, `gemini-3.5-flash-lite`, `gemini-nano-banana-3`, `gemini-4-helium` (graph), `gemini-embedding-2` (1536) |
| Operations | Docker Compose (PostgreSQL 19), migrate at boot, unprivileged backend, loopback by default, CI with drift check and image smoke test |
| Tests | Backend 684 unit + 271 integration, frontend 228, Python 822 |

## Known limitations

- Legacy insert titles that migration 012 never flagged ("Color Gallery", "Color Pages", "Insert",
  "Illustration Gallery") stay anchored where the page sits until the story is re-ingested.
- Comic citations reach the chapter, not the cited page.
- No quotas or billing (see "Before opening signup").
- The old seed dump (full book text) is still in git history and in previously published Docker Hub images.
  Purging both is a maintainer step, deferred.
- Renumbering, regrouping, reordering or deleting chapters drops cross-volume character links until
  `extract_graph.py --story-id <uuid> --relink-series` or a backfill is run.
- A character introduced by a description and named only later in a volume, or known only by a title and a
  family name, is not linked to their earlier self.
- `gemini-4-helium` has no price in usage reports; the other prices are unverified estimates.

## Before opening signup

Signup is off by default. Do not turn it on for the public until these are done:

- [ ] Per-account quotas and billing
- [ ] A global cap on image generation across accounts (today's cap is per account, so it grows with signups)

## Next

- [ ] Comic page citations
- [ ] Relink identities automatically after a renumber, regroup or chapter reorder/delete
- [ ] Purge the seed dump from git history and Docker Hub (maintainer step)
- [ ] Local library: rebuild the graph of vols 3-5 and vol 2 chapters 13-14 with the evidence-checked
  extractor (about $27 at about $0.67 per chapter; the Google project's monthly spend cap stopped the
  2026-12-27 run). The new empty-reply warning in the extraction log says whether 13-14 were blocked.
- [ ] Local library (migrations 021-023 are applied): describe the newly visible gallery and colour-insert
  images (none has a description yet, so image search cannot find them): re-extract and re-load each volume
  with `--tag-images`, then run a backfill
- [ ] Rerun the vol 1 eval, not run since the guard gained its read-text exemption and went back to checking
  lowercase names (the Google spend cap was hit; last measured before both: 0/13 leaks, helpfulness 5/8);
  then look at the retrieval miss on `help-green-hair`
- [ ] Graph extraction keeps generic nouns as entity names ("midwife", "magical power"); filter them or
  tighten the prompt before the next full rebuild
- Deferred from the improvement plan: chapter micro-summaries retrieval tier and reranker, comic reference
  images for portraits, live internet fetching of theories (terms of service; pasting covers it)
- Ideas not scheduled: annotations in the reader and in retrieval

## Key Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Embedding model | Gemini `gemini-embedding-2` (1536-dim MRL) | Migrated off `gemini-embedding-001`; in-prompt task instruction, auto-normalized, HNSW-indexable (see IMPROVEMENT_PLAN §11) |
| Vector store | pgvector in PostgreSQL | Single database, HNSW indexes, sufficient for this scale |
| Image analysis | Gemini vision (multimodal) | Same API/billing as text; strong visual understanding |
| Foreshadowing | Offline linking pass, guarded again at query time | Finding a setup needs the whole book; the payoff must never reach the reader |
| Image metadata | Multi-pass (basic -> enriched -> judged) | Ingest-time model lacks context; enrichment with full story resolves ambiguity |
| Image display | Inline in chat + expandable gallery | Best of both worlds for different use cases |
