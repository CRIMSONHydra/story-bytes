# Ingestion pipelines (Python)

Turns books into searchable, chapter-versioned data. Python 3.14, managed by
[`uv`](https://github.com/astral-sh/uv): `pyproject.toml` and `uv.lock` are the source of truth.

```bash
uv sync --locked --project ingestion
```

The backend runs these scripts itself for uploads; the commands below are for running them by hand.

| Step | Command (prefix `uv run --project ingestion python ingestion/`) |
|------|------------------------------------------------------------------|
| Extract EPUB | `epub/extract_epub.py dataset/<folder> -o processed -v` |
| Extract comic | `comic/extract_comic.py <archive> -o processed -v --ocr` |
| Extract TXT/MD, PDF | `extract_text.py`, `extract_pdf.py` (see `--help`) |
| Load and embed | `load_to_db.py processed/<file>.json --source-path <original> [--tag-images]` |
| Enrich images | `enrich_images.py --all` |
| Knowledge graph | `graph/extract_graph.py --story-id <uuid>`, then `graph/link_foreshadow.py --story-id <uuid>` |
| Relink series characters | `graph/extract_graph.py --story-id <uuid> --relink-series` (no model calls) |
| Portrait appearance facts | `graph/extract_appearance.py` (see `--help`) |
| Re-embed text | `backfill_embeddings.py --story-id <uuid>` or `--all` |

## Layout

- `loader/`: story identity (hash of the source file), chapter sync (`--mode diff|replace|append`), image
  store, resumable embedding
- `graph/`: extraction, evidence checks (`evidence.py`), cross-volume identity (`series.py`), foreshadowing
- `external/`: fan-theory classification
- `gemini.py`: every Gemini call (retries, `llm_usage` rows); `db.py`: Postgres connection;
  `models.py`: model ids; `front_matter.py`: front-matter titles

## Extractor contract

`epub/extract_epub.py`, `comic/extract_comic.py`, `extract_text.py` and `extract_pdf.py` share one output shape:

- top level: `chapter_breaks_detected` (bool) and `volume_number_hint` (int or null);
- per chapter: `is_front_matter` and `is_character_page` (bools, see `front_matter.py`);
- image blocks: `src` is a file under `<out>/<stem>_images/`, relative to the output dir (null if the source
  image is missing); `archive_path` is the path inside the source archive.

Chapter boundaries: EPUB follows the TOC (split at anchors; spine content ahead of the first entry joins the
first chapter; no TOC means one chapter per spine document). Comics get one chapter per folder, unless
`--chapter-breaks` is given. TXT/MD split on Markdown headings `#` to `###` (`####` and deeper do not split), and on chapter-heading lines (`Chapter N`,
`Prologue`, …) that follow a blank line. PDF splits on `Chapter N` /
`Part N` / `Prologue` / `Epilogue` / `Interlude` lines anywhere on a page, ignoring running page headers.

A successful run of any script the backend runs ends its stdout with one JSONL `{"event": "result", ...}` line.
A failed run exits non-zero with diagnostics on stderr, and may emit no result line.

## Tests

```bash
uv run --project ingestion python -m pytest ingestion/tests -q
# set TEST_DATABASE_URL to include the real-Postgres loader tests (throwaway database)
uvx ruff@0.17.8 check ingestion eval
```
