"""Extract a PDF into the processed-JSON shape (M13), using pdfplumber (MIT — not AGPL PyMuPDF).

Pulls text per page, joins it, and reuses `extract_text.story_data` for chapter splitting so
`.pdf` behaves like `.txt/.md`. Scanned/image-only PDFs yield little text (no OCR here).

Usage:
    uv run --project ingestion python ingestion/extract_pdf.py book.pdf -o processed -v
"""

import argparse
import logging
import sys
from pathlib import Path

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.extract_text import story_data
    from ingestion.extractor_common import run_extraction, write_output
except ImportError:  # pragma: no cover
    from extract_text import story_data
    from extractor_common import run_extraction, write_output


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
        data = story_data(text, source.stem, args.title, args.single_chapter)
        return write_output(data, args.output, source.stem)

    run_extraction([args.input], process)


if __name__ == "__main__":
    main()
