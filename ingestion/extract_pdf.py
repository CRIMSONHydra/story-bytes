"""Extract a PDF into the processed-JSON shape (M13), using pdfplumber (MIT — not AGPL PyMuPDF).

Pulls text per page. PDF text has no reliable blank lines, so chapters are detected line by line with a
stricter heading form than `.txt/.md` uses, and running page headers are ignored. Scanned/image-only PDFs yield little text (no OCR here).

Usage:
    uv run --project ingestion python ingestion/extract_pdf.py book.pdf -o processed -v
"""

import argparse
import logging
import re
import sys
from pathlib import Path
from typing import List, Tuple

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.extract_text import build_chapters, chapters_from_pairs, story_data, story_title
    from ingestion.extractor_common import run_extraction, write_output
except ImportError:  # pragma: no cover
    from extract_text import build_chapters, chapters_from_pairs, story_data, story_title
    from extractor_common import run_extraction, write_output

_NUMBER_WORDS = (
    "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|"
    "sixteen|seventeen|eighteen|nineteen|twenty"
)
_NUMBERED = re.compile(rf"^(?:chapter|part)\s+(?:\d+|[ivxlcdm]+|{_NUMBER_WORDS})\b", re.IGNORECASE)
_NAMED = re.compile(r"^(?:prologue|epilogue|interlude)\b", re.IGNORECASE)
_MAX_HEADING_CHARS = 80


def _normalise(line: str) -> str:
    return " ".join(line.split()).lower()


def _is_heading(line: str) -> bool:
    return len(line) <= _MAX_HEADING_CHARS and bool(_NUMBERED.match(line) or _NAMED.match(line))


def split_pages(pages: List[str]) -> List[Tuple[str, str]]:
    """[(title, body), ...] across page texts. Empty bodies are dropped.

    A heading at the top of a page is a running header, not a new chapter, if the previous page had the
    same top line, or if it repeats the current numbered heading.
    """
    chapters: List[Tuple[str, str]] = []
    title, lines, previous_top = "", [], ""

    def flush() -> None:
        body = "\n".join(lines).strip()
        if body:
            chapters.append((title, body))

    for page in pages:
        top = ""
        for line in page.splitlines():
            stripped = line.strip()
            is_top = bool(stripped) and not top
            if is_top:
                top = _normalise(stripped)
            if not _is_heading(stripped):
                lines.append(line)
                continue
            repeats_current = top == _normalise(title) and bool(_NUMBERED.match(stripped))
            if is_top and (top == previous_top or repeats_current):
                continue
            flush()
            title, lines = stripped, []
        previous_top = top
    flush()
    return chapters


def main() -> None:
    ap = argparse.ArgumentParser(description="Extract a PDF into the processed JSON shape.")
    ap.add_argument("input", type=Path)
    ap.add_argument("-o", "--output", type=Path, default=Path("processed"))
    ap.add_argument("--single-chapter", action="store_true", help="Treat the whole PDF as one chapter.")
    ap.add_argument("--title", default=None, help="Story title override.")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

    def process(source: Path) -> Path:
        import pdfplumber  # local import so the module loads even if the dep is missing until installed

        with pdfplumber.open(str(source)) as pdf:
            pages = [page.extract_text() or "" for page in pdf.pages]
        text = "\n\n".join(pages).strip()
        if not text:
            raise ValueError("No extractable text (scanned/image-only PDF?)")
        title = story_title(source.stem, args.title)
        pairs = [] if args.single_chapter else split_pages(pages)
        # No headings (or --single-chapter): the whole document is one chapter.
        chapters = chapters_from_pairs(pairs, title) if pairs else build_chapters(text, title, True)
        data = story_data(title, source.stem, chapters)
        return write_output(data, args.output, source.stem)

    run_extraction([args.input], process)


if __name__ == "__main__":
    main()
