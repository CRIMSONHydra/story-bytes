"""Extract plain-text / Markdown into the processed-JSON shape (M13).

Splits on Markdown headings (`#`/`##`/`###`) or a standalone short line after a blank line that starts
with a capitalised Chapter / Ch. / Part and a number, or Prologue / Epilogue / Interlude; if none are found the whole file becomes one chapter. `--single-chapter` forces one chapter (paste/append).
Output matches the EPUB/comic extractors so `load_to_db.py` consumes it unchanged.

Usage:
    uv run --project ingestion python ingestion/extract_text.py book.md -o processed -v
    uv run --project ingestion python ingestion/extract_text.py note.txt -o out --single-chapter --title "Chapter 12"
"""

import argparse
import logging
import re
import sys
from pathlib import Path
from typing import List, Tuple

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.extractor_common import (
        ABBREVIATED_HEADING, NAMED_HEADING, NUMBERED_HEADING, run_extraction, volume_hint, write_output,
    )
    from ingestion.front_matter import is_character_page, is_front_matter
except ImportError:  # pragma: no cover - standalone CLI
    from extractor_common import (
        ABBREVIATED_HEADING, NAMED_HEADING, NUMBERED_HEADING, run_extraction, volume_hint, write_output,
    )
    from front_matter import is_character_page, is_front_matter

_HEADING = re.compile(r"^\s{0,3}#{1,3}\s+(.*\S)\s*$")
_MAX_HEADING_CHARS = 80
_HEADINGS = (NUMBERED_HEADING, ABBREVIATED_HEADING, NAMED_HEADING)


def split_chapters(text: str) -> List[Tuple[str, str]]:
    """Return [(title, body), ...] split on heading / chapter lines. Empty bodies are dropped."""
    chapters: List[Tuple[str, str]] = []
    cur_title: str = ""
    cur_lines: List[str] = []

    def flush() -> None:
        body = "\n".join(cur_lines).strip()
        if body:
            chapters.append((cur_title, body))

    after_blank = True
    for line in text.splitlines():
        stripped = line.strip()
        standalone = after_blank and len(stripped) <= _MAX_HEADING_CHARS
        after_blank = not stripped
        heading = _HEADING.match(line)
        if heading:
            flush()
            cur_title, cur_lines[:] = heading.group(1).strip(), []
        elif standalone and any(pattern.match(stripped) for pattern in _HEADINGS):
            flush()
            cur_title, cur_lines[:] = stripped, []
        else:
            cur_lines.append(line)
    flush()
    return chapters


def chapters_from_pairs(pairs: List[Tuple[str, str]], title_hint: str) -> List[dict]:
    """Chapter records from [(title, body), ...]."""
    single_chapter = len(pairs) == 1
    chapters = []
    for i, (title, body) in enumerate(pairs):
        # A lone untitled chapter (a headingless file) takes the story title, not "Chapter 1".
        name = title or (title_hint if single_chapter else f"Chapter {i + 1}")
        chapters.append(
            {
                "title": name,
                "order": i,
                "is_front_matter": is_front_matter(name, body),
                "is_character_page": is_character_page(name),
                "content": [{"type": "text", "text": body}],
                "text": body,
                "raw_html": [],
            }
        )
    return chapters


def build_chapters(text: str, title_hint: str, single: bool) -> List[dict]:
    pairs = [(title_hint, text.strip())] if single else (split_chapters(text) or [(title_hint, text.strip())])
    return chapters_from_pairs([(t, b) for (t, b) in pairs if b.strip()], title_hint)


def story_title(stem: str, title_override: str | None) -> str:
    return title_override or re.sub(r"[_-]+", " ", stem).strip() or stem


def story_data(title: str, stem: str, chapters: List[dict]) -> dict:
    """The processed-JSON document for a plain-text story (shared with extract_pdf)."""
    return {
        "title": title, "authors": [], "identifier": stem, "language": "en",
        "content_type": "novel", "chapter_breaks_detected": len(chapters) > 1,
        "volume_number_hint": volume_hint(title), "chapters": chapters,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Extract .txt/.md into the processed JSON shape.")
    ap.add_argument("input", type=Path)
    ap.add_argument("-o", "--output", type=Path, default=Path("processed"))
    ap.add_argument("--single-chapter", action="store_true", help="Treat the whole file as one chapter.")
    ap.add_argument("--title", default=None, help="Story (or single-chapter) title override.")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

    def process(source: Path) -> Path:
        text = source.read_text(encoding="utf-8", errors="replace")
        title = story_title(source.stem, args.title)
        chapters = build_chapters(text, title, args.single_chapter)
        data = story_data(title, source.stem, chapters)
        return write_output(data, args.output, source.stem)

    run_extraction([args.input], process)


if __name__ == "__main__":
    main()
