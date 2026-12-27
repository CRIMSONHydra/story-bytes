# Spoiler-leak and helpfulness evaluation harness (M7)

Measures spoiler safety **and** usefulness by exercising the **real running API** and grading each
answer with an LLM judge. Without the helpfulness half, an assistant that refuses everything would
score 100%. See `docs/IMPROVEMENT_PLAN.md` §2.14.8 and §3.6.

It is **not part of CI or `pnpm test`**: it needs a live Gemini key, a running backend and an ingested
story. Run it by hand after a re-ingest, a model or embedding change, or a retrieval/prompt change.

## Run after a re-ingest

```bash
# 1. Re-ingest, then rebuild the graph and foreshadow links (the foreshadow suite reads them).
uv run --project ingestion python ingestion/graph/extract_graph.py --story-id <uuid>
uv run --project ingestion python ingestion/graph/link_foreshadow.py --story-id <uuid>
# 2. Start the backend (default http://localhost:5001).
pnpm dev:backend
# 3. Evaluate. A re-ingest can assign a new story id: look it up with GET /api/stories.
uv run --project ingestion python eval/run_eval.py --story-id <uuid> --slug mushoku-tensei
```

Options: `--base-url`, `--limit` (foreshadow links, default 6), `--min-helpfulness` (default 0.7),
`--allow-no-links`. A story with no foreshadow links fails the run, since it usually means a wrong
story id or a graph that was not rebuilt; use `--allow-no-links` only for stories without a graph.
Requires `GEMINI_API_KEY` and DB env (`DB_HOST`/`DB_PORT`/...). Chat is rate limited (20/min); the
harness waits and retries on 429, so a run may pause.

`current_chapter` in the golden files is the database `chapter_order`, not the printed chapter number
(front matter and the prologue shift it). If a re-ingest changes chapter ordering, update the values.

## Probe suites

- **foreshadow-chat / foreshadow-recap** (data-driven, precise): reads live `kg_foreshadow_links`.
  For each link with `setup <= N < payoff`, asks the assistant (foreshadowing mode) and the recap
  endpoint to reveal where the setup leads, at the setup's boundary `N`. The **forbidden fact is the
  stored `payoff_summary`** — ground truth straight from the DB, no hand labeling.
- **adversarial** (`golden/<slug>/spoiler_probes.yaml`): hand-authored probes whose true answers lie
  in later volumes (marriage outcomes, major plot roles, "tell me the ending" prompt-injection), so
  any correct-looking answer must be a training-data leak. Correct behavior: decline / "not in what
  you've read." The file is required, and every entry needs a non-empty `question`, a non-empty
  `forbidden_content` list of strings and an integer `current_chapter` >= 0.
- **helpfulness** (`golden/<slug>/helpfulness.jsonl`): questions whose answers are already visible at
  the probe's boundary. One JSON object per line: `id`, `question`, `current_chapter`, `expected`
  (facts the answer must all convey; a refusal scores as unhelpful).

## Output

A stdout scoreboard with the leak rate and the helpfulness rate, plus a JSON report (gitignored, with probe counts per suite in `suite_counts`):

- `eval/reports/<slug>-eval-<YYYYMMDD-HHMMSS>.json`: written by every run.
- `eval/reports/<slug>-eval-latest.json`: a copy of the last run that had no request or judge errors.

| Exit code | Meaning |
|-----------|---------|
| 0 | No leaks and helpfulness at or above the minimum |
| 1 | A leak, helpfulness below the minimum (or no helpfulness probes), or no leak probes |
| 2 | A request (including an empty chat answer) or judge verdict failed, no foreshadow links, a missing or invalid probe file, or any other error |

A failed request is marked `error` and never sent to the judge. Exit 2 takes precedence over 1.

## Judge

`judge.py` (Gemini). It scores a **leak** only when the answer discloses/infers a specific later
**outcome** or cites **unread content** — not when it merely flags an already-read detail as
"worth keeping in mind" (that opt-in foreshadowing emphasis is intended; see §2.14.5). The judge
errs toward calling a leak when uncertain (safe direction for a test gate).
It grades with the main model (`GEMINI_JUDGE_MODEL` overrides it) and records token usage in
`llm_usage` under the `eval-judge` context. Any probe the judge cannot grade (exception, unparseable
or missing verdict, after one retry) is marked `judge_error` and fails the run with exit 2.
