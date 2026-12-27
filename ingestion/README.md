# Ingestion Pipelines (Python)

This directory contains Python tooling used to transform source media into structured story data.

Current modules:

- `epub/` – EPUB parsing utilities (text + image extraction) built with `ebooklib`, `BeautifulSoup`, and friends.
- `ocr/` – (planned) OCR pipelines for comic panels and images.
- `embeddings/` – (planned) embedding generation and RAG preparation.

## Environment

- Python 3.14 managed via [`uv`](https://github.com/astral-sh/uv) (as per local dev environment).
- Dependencies installed inside `.venv` (see project root instructions).

## Running the EPUB extractor

```bash
uv run python ingestion/epub/extract_epub.py dataset/Jobless\\ reincarnation -o processed -v
```

Outputs JSON documents under `processed/` with chapter-aligned content blocks, images, and provenance metadata.

## Extractor contract

`epub/extract_epub.py`, `comic/extract_comic.py`, `extract_text.py` and `extract_pdf.py` share one output shape:

- top level: `chapter_breaks_detected` (bool) and `volume_number_hint` (int or null);
- per chapter: `is_front_matter` (bool, see `front_matter.py`);
- image blocks: `src` is a file under `<out>/<stem>_images/`, relative to the output dir (null if the source
  image is missing); `archive_path` is the path inside the source archive.

Chapter boundaries: EPUB follows the TOC (split at anchors; spine content ahead of the first entry joins the first
chapter; no TOC means one chapter per spine document). Comics get one chapter per folder, unless
`--chapter-breaks` is given. TXT/MD split on headings after a blank line.
PDF splits on `Chapter N` / `Part N` / `Prologue` / `Epilogue` / `Interlude` lines anywhere on a page, ignoring
running page headers.

A successful run of any script the backend runs ends its stdout with one JSONL `{"event": "result", ...}` line.
A failed run exits non-zero with diagnostics on stderr, and may emit no result line.

Future tasks will extend this pipeline to:

- push extracted data into PostgreSQL (schema from `db/migrations/`);
- perform OCR over panel images;
- compute embeddings and cache them in pgvector / local vector store.

