"""Extract comic archives (CBZ/CBR) into the same JSON format as EPUB extraction.

CBZ files are ZIP archives of page images. CBR files are RAR archives.
Pages are sorted numerically, grouped into chapters, and optionally OCR'd.

Each folder in the archive is a chapter. Page images are written to `<out>/<stem>_images/`.

Output JSON structure (matches EPUB extraction):
{
    "title": "Comic Title",
    "authors": [],
    "identifier": "filename-stem",
    "language": null,
    "content_type": "comic",
    "chapter_breaks_detected": false,
    "volume_number_hint": null,
    "chapters": [
        {
            "title": "Chapter 1",
            "order": 0,
            "is_front_matter": false,
            "is_character_page": false,
            "sources": ["page_001.jpg", ...],
            "source_ids": ["page_001.jpg", ...],
            "content": [
                {"type": "image", "src": "Title_images/<sha256>.jpg",
                 "archive_path": "page_001.jpg", "alt": null},
                {"type": "text", "text": "OCR'd text..."}  // if OCR enabled
            ],
            "text": "aggregated OCR text",
            "raw_html": []
        }
    ]
}
"""

import argparse
import io
import logging
import posixpath
import re
import sys
import zipfile
from pathlib import Path, PurePosixPath
from typing import Dict, Iterable, List, Optional, Tuple

from PIL import Image

try:  # dual import: package (pytest / -m) vs standalone CLI
    from ingestion.extractor_common import ImageWriter, run_extraction, volume_hint, write_output
    from ingestion.front_matter import is_character_page, is_front_matter
except ImportError:  # pragma: no cover - standalone CLI
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from extractor_common import ImageWriter, run_extraction, volume_hint, write_output
    from front_matter import is_character_page, is_front_matter

logger = logging.getLogger(__name__)

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".webp"}


def natural_sort_key(name: str) -> List:
    """Sort key that handles numeric parts naturally (page2 < page10)."""
    return [
        int(part) if part.isdigit() else part.lower()
        for part in re.split(r"(\d+)", name)
    ]


def is_image_file(name: str) -> bool:
    """Check if a filename has an image extension."""
    return Path(name).suffix.lower() in IMAGE_EXTENSIONS


def is_page(name: str) -> bool:
    """An image that is not macOS archive metadata."""
    return is_image_file(name) and not name.startswith("__MACOSX") and not posixpath.basename(name).startswith("._")


def extract_zip_pages(archive_path: Path) -> List[Tuple[str, bytes]]:
    """Extract image pages from a CBZ (ZIP) archive."""
    pages: List[Tuple[str, bytes]] = []
    with zipfile.ZipFile(archive_path, "r") as zf:
        image_names = sorted(
            [n for n in zf.namelist() if is_page(n)],
            key=natural_sort_key,
        )
        for name in image_names:
            pages.append((name, zf.read(name)))
    return pages


def extract_rar_pages(archive_path: Path) -> List[Tuple[str, bytes]]:
    """Extract image pages from a CBR (RAR) archive."""
    try:
        import rarfile
    except ImportError:
        raise ImportError(
            "rarfile package required for CBR support. "
            "Install with: pip install rarfile\n"
            "Also requires unrar binary: sudo apt install unrar"
        )

    pages: List[Tuple[str, bytes]] = []
    with rarfile.RarFile(str(archive_path), "r") as rf:
        image_names = sorted(
            [n for n in rf.namelist() if is_page(n)],
            key=natural_sort_key,
        )
        for name in image_names:
            pages.append((name, rf.read(name)))
    return pages


def extract_pages(archive_path: Path) -> List[Tuple[str, bytes]]:
    """Extract pages from either CBZ or CBR archive."""
    suffix = archive_path.suffix.lower()
    if suffix == ".cbz":
        return extract_zip_pages(archive_path)
    elif suffix == ".cbr":
        return extract_rar_pages(archive_path)
    else:
        raise ValueError(f"Unsupported archive format: {suffix} (expected .cbz or .cbr)")


def parse_chapter_breaks(breaks_str: str, total_pages: int) -> List[int]:
    """Parse comma-separated page indices into chapter break points.

    Each number is the 0-based index of the first page of a new chapter.
    Always starts with 0 if not explicitly provided.
    """
    indices = sorted(set(int(x.strip()) for x in breaks_str.split(",") if x.strip()))
    if not indices or indices[0] != 0:
        indices.insert(0, 0)
    # Filter out indices beyond total pages
    return [i for i in indices if i < total_pages]


def group_into_chapters(
    pages: List[Tuple[str, bytes]],
    chapter_breaks: Optional[List[int]] = None,
) -> List[List[Tuple[str, bytes]]]:
    """Group pages into chapters based on break points.

    If no breaks provided, all pages form a single chapter.
    """
    if not chapter_breaks or len(chapter_breaks) <= 1:
        return [pages]

    chapters: List[List[Tuple[str, bytes]]] = []
    for i, start in enumerate(chapter_breaks):
        end = chapter_breaks[i + 1] if i + 1 < len(chapter_breaks) else len(pages)
        chapters.append(pages[start:end])
    return chapters


def group_by_folder(pages: List[Tuple[str, bytes]]) -> List[Tuple[Optional[str], List[Tuple[str, bytes]]]]:
    """(title, pages) per folder, naturally sorted. Fewer than two folders means one untitled chapter."""
    folders: Dict[str, List[Tuple[str, bytes]]] = {}
    loose: List[Tuple[str, bytes]] = []
    for page in pages:
        folder = posixpath.dirname(page[0])
        (folders.setdefault(folder, []) if folder else loose).append(page)
    if len(folders) < 2:
        return [(None, pages)]

    ordered = sorted(folders, key=natural_sort_key)
    groups = [(posixpath.basename(folder), folders[folder]) for folder in ordered]
    first_page = natural_sort_key(groups[0][1][0][0])
    # Loose pages ahead of the first folder open it; any others go last, so none is unlocked early.
    leading = [p for p in loose if natural_sort_key(p[0]) < first_page]
    groups[0][1][:0] = leading
    groups[-1][1].extend(p for p in loose if p not in leading)
    return groups


def build_chapter_data(
    chapter_pages: List[Tuple[str, bytes]],
    chapter_order: int,
    writer: ImageWriter,
    title: Optional[str] = None,
    ocr_lang: str = "eng",
    enable_ocr: bool = False,
    manga_ocr: bool = False,
) -> Dict:
    """Build a chapter dict matching the EPUB extraction JSON format."""
    content_blocks: List[Dict] = []
    source_names: List[str] = []
    ocr_texts: List[str] = []

    skipped = 0
    for page_name, page_data in chapter_pages:
        viewable = _viewable(page_data, page_name)
        if viewable is None:
            skipped += 1
            continue
        source_names.append(page_name)
        stored_data, stored_name = viewable
        # Image block
        content_blocks.append({
            "type": "image",
            "src": writer.write(stored_data, stored_name),
            "archive_path": page_name,
            "alt": None,
        })

        # OCR text block (if enabled)
        if enable_ocr:
            text = _run_ocr(page_data, lang=ocr_lang, manga=manga_ocr)
            if text:
                content_blocks.append({"type": "text", "text": text})
                ocr_texts.append(text)

    aggregated_text = "\n\n".join(ocr_texts).strip()
    chapter_title = title or f"Chapter {chapter_order + 1}"

    return {
        "title": chapter_title,
        "order": chapter_order,
        "is_front_matter": is_front_matter(chapter_title, aggregated_text),
        "is_character_page": is_character_page(chapter_title),
        "sources": source_names,
        "source_ids": source_names,
        "content": content_blocks,
        "text": aggregated_text,
        "raw_html": [],
        "skipped_pages": skipped,
    }


def _viewable(data: bytes, name: str) -> Optional[Tuple[bytes, str]]:
    """TIFF pages become PNG: browsers cannot show TIFF, and the image store does not take it.
    None for a TIFF that cannot be read."""
    if PurePosixPath(name).suffix.lower() not in (".tif", ".tiff"):
        return data, name
    png = io.BytesIO()
    try:
        with Image.open(io.BytesIO(data)) as page:
            page.convert("RGB").save(png, format="PNG")
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        logger.warning("Skipping unreadable page %s: %s", name, error)
        return None
    return png.getvalue(), str(PurePosixPath(name).with_suffix(".png"))


def _run_ocr(image_data: bytes, lang: str = "eng", manga: bool = False) -> Optional[str]:
    """Run OCR on image bytes, returns None if OCR unavailable."""
    try:
        from ingestion.comic.ocr import ocr_image_bytes

        return ocr_image_bytes(image_data, lang=lang, manga=manga)
    except ImportError:
        # Fallback: try direct import when running as script
        try:
            from ocr import ocr_image_bytes

            return ocr_image_bytes(image_data, lang=lang, manga=manga)
        except ImportError:
            logger.warning("OCR module not available — skipping text extraction")
            return None


def process_comic(
    archive_path: Path,
    output_dir: Path,
    chapter_breaks: Optional[List[int]] = None,
    ocr_lang: str = "eng",
    enable_ocr: bool = False,
    manga_ocr: bool = False,
    content_type: str = "comic",
) -> Path:
    """Process a comic archive into the standard JSON format.

    Args:
        archive_path: Path to CBZ/CBR file.
        output_dir: Directory for output JSON.
        chapter_breaks: Optional list of page indices marking chapter starts.
        ocr_lang: Tesseract language code for OCR.
        enable_ocr: Whether to run OCR on pages.
        manga_ocr: Use manga-ocr instead of Tesseract.
        content_type: 'comic' or 'manga'.

    Returns:
        Path to the output JSON file.
    """
    logger.info("Processing %s", archive_path)

    pages = extract_pages(archive_path)
    logger.info("Extracted %d pages from %s", len(pages), archive_path.name)

    if not pages:
        raise ValueError(f"No image pages found in {archive_path}")

    if chapter_breaks is None:
        groups = group_by_folder(pages)
        breaks_detected = len(groups) > 1
    else:  # stated by the user, so there is nothing left to confirm
        groups = [(None, chapter) for chapter in group_into_chapters(pages, chapter_breaks)]
        breaks_detected = True
    writer = ImageWriter(output_dir, archive_path.stem)
    logger.info("Organized into %d chapter(s)", len(groups))

    chapters, skipped = [], 0
    for title, chapter_pages in groups:
        chapter = build_chapter_data(
            chapter_pages,
            chapter_order=len(chapters),
            writer=writer,
            title=title,
            ocr_lang=ocr_lang,
            enable_ocr=enable_ocr,
            manga_ocr=manga_ocr,
        )
        skipped += chapter.pop("skipped_pages")
        if not chapter["content"]:  # every page unreadable: not a chapter, nor a boundary
            continue
        chapters.append(chapter)
        logger.info(
            "  Chapter %d: %d pages, %d content blocks",
            len(chapters),
            len(chapter_pages),
            len(chapter["content"]),
        )
    if chapter_breaks is None:
        breaks_detected = len(chapters) > 1

    data = {
        "title": archive_path.stem,
        "authors": [],
        "identifier": archive_path.stem,
        "language": None,
        "content_type": content_type,
        "chapter_breaks_detected": breaks_detected,
        "volume_number_hint": volume_hint(archive_path.stem),
        "skipped_pages": skipped,
        "chapters": chapters,
    }

    return write_output(data, output_dir, archive_path.stem)


def iter_archives(path: Path) -> Iterable[Path]:
    """Yield comic archive files from a path (file or directory)."""
    if path.is_file() and path.suffix.lower() in {".cbz", ".cbr"}:
        yield path
    elif path.is_dir():
        for ext in ("*.cbz", "*.cbr"):
            yield from sorted(path.rglob(ext))
    else:
        raise FileNotFoundError(f"No comic archives found at {path}")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extract comic archives (CBZ/CBR) into JSON for ingestion."
    )
    parser.add_argument(
        "input",
        type=Path,
        help="Path to a CBZ/CBR file or directory containing comic archives.",
    )
    parser.add_argument(
        "-o", "--output",
        type=Path,
        default=Path("processed"),
        help="Directory where extracted JSON files will be saved.",
    )
    parser.add_argument(
        "--chapter-breaks",
        type=str,
        default=None,
        help="Comma-separated 0-based page indices marking chapter starts (e.g. '0,24,50').",
    )
    parser.add_argument(
        "--ocr",
        action="store_true",
        help="Enable OCR text extraction from page images.",
    )
    parser.add_argument(
        "--ocr-lang",
        type=str,
        default="eng",
        help="Tesseract language code for OCR (default: eng).",
    )
    parser.add_argument(
        "--manga",
        action="store_true",
        help="Use manga-ocr for Japanese text (implies --ocr).",
    )
    parser.add_argument(
        "--content-type",
        choices=["comic", "manga"],
        default="comic",
        help="Content type tag for the story (default: comic).",
    )
    parser.add_argument(
        "-v", "--verbose",
        action="store_true",
        help="Enable verbose logging.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()

    level = logging.DEBUG if args.verbose else logging.INFO
    logging.basicConfig(level=level, format="%(asctime)s [%(levelname)s] %(message)s")

    enable_ocr = args.ocr or args.manga

    def process(archive: Path) -> Path:
        breaks = None
        if args.chapter_breaks:
            breaks = parse_chapter_breaks(args.chapter_breaks, len(extract_pages(archive)))
        return process_comic(
            archive,
            args.output,
            chapter_breaks=breaks,
            ocr_lang=args.ocr_lang,
            enable_ocr=enable_ocr,
            manga_ocr=args.manga,
            content_type=args.content_type,
        )

    run_extraction(iter_archives(args.input), process)


if __name__ == "__main__":
    main()
