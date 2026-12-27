import argparse
import html.entities
import logging
import posixpath
import re
import sys
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence
from urllib.parse import unquote, urljoin

from bs4 import BeautifulSoup, Comment, NavigableString, Tag, UnicodeDammit
from ebooklib import ITEM_DOCUMENT, ITEM_IMAGE, epub
from lxml import etree

try:  # dual import: package (pytest / -m) vs standalone CLI
    from ingestion.extractor_common import ImageWriter, run_extraction, volume_hint, write_output
    from ingestion.front_matter import is_character_page, is_front_matter
except ImportError:  # pragma: no cover - standalone CLI
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from extractor_common import ImageWriter, run_extraction, volume_hint, write_output
    from front_matter import is_character_page, is_front_matter

MAX_INFERRED_TITLE_CHARS = 80


def metadata_values(book: epub.EpubBook, namespace: str, name: str) -> List[str]:
    return [entry[0] for entry in book.get_metadata(namespace, name)]


def normalise_whitespace(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()


def resolve_href(base: str, src: Optional[str]) -> Optional[str]:
    if not src:
        return None
    base_dir = posixpath.dirname(base)
    return posixpath.normpath(urljoin(f"{base_dir}/" if base_dir else "", src))


def flatten_toc(toc: Sequence) -> list:
    """TOC entries in reading order, including section headers that link somewhere."""
    items: list = []

    def _walk(entries: Sequence) -> None:
        for entry in entries:
            if isinstance(entry, epub.Link):
                items.append(entry)
            elif isinstance(entry, epub.Section):
                if entry.href:
                    items.append(entry)
            elif isinstance(entry, (list, tuple)):
                _walk(entry)
            else:
                subitems = getattr(entry, "subitems", None)
                if subitems:
                    _walk(subitems)

    _walk(toc)
    return items


# Anything a browser lays out on its own line: words never run together across these.
BLOCK_TAGS = frozenset({
    "address", "article", "aside", "blockquote", "caption", "center", "dd", "div", "dl", "dt", "figcaption",
    "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "nav", "ol", "p", "pre",
    "section", "table", "td", "th", "tr", "ul",
})
SCENE_BREAK_RE = re.compile(r"^\s*(\*{3,}|[—–-]{3,}|#\s*#\s*#)\s*$")
# A drop cap set in its own block: one capital, perhaps behind an opening quote.
DROP_CAP_RE = re.compile(r"[\"'“‘]?[A-Z]")
DROP_CAP_MARK_RE = re.compile(r"drop-?cap|initial|first-letter", re.IGNORECASE)  # in class names
# In a style only the property that makes a drop cap counts: "initial" there is also a CSS reset value.
DROP_CAP_STYLE_RE = re.compile(r"(?:^|;)\s*(?:-\w+-)?initial-letter\s*:", re.IGNORECASE)
DROP_CAP_WRAPPERS = frozenset({"span", "b", "big"})


def is_drop_cap_markup(node: NavigableString) -> bool:
    """True if the text is wrapped inline, or its block or a wrapper is classed or styled as a drop cap."""
    for tag in node.parents:
        if (tag.name.lower() in DROP_CAP_WRAPPERS or DROP_CAP_MARK_RE.search(str(tag.get("class", "")))
                or DROP_CAP_STYLE_RE.search(str(tag.get("style", "")))):
            return True
        if tag.name.lower() in BLOCK_TAGS:
            # A drop-cap container may hold its own paragraph.
            return bool(tag.parent and DROP_CAP_MARK_RE.search(str(tag.parent.get("class", ""))))
    return False


XML_ENTITIES = frozenset({"amp", "lt", "gt", "quot", "apos"})


def document_markup(item: epub.EpubHtml) -> str | bytes:
    """The document as written. ebooklib's get_content() re-indents it, which puts whitespace between
    adjacent inline elements (drop caps); it is only the fallback for documents that are not XML."""
    source = UnicodeDammit(item.content, ["utf-8"]).unicode_markup if item.content else None
    if not source:
        return item.get_content()
    source = re.sub(r"^\s*<\?xml[^>]*\?>", "", source)
    # HTML's named entities are undefined in XML, where the parser would silently drop them.
    source = re.sub(
        r"&([A-Za-z][A-Za-z0-9]*);",
        lambda m: m[0] if m[1] in XML_ENTITIES else html.entities.html5.get(f"{m[1]};", m[0]),
        source,
    )
    try:
        etree.fromstring(source.encode("utf-8"), etree.XMLParser(resolve_entities=False, no_network=True))
    except etree.XMLSyntaxError:
        return item.get_content()
    return source


def extract_blocks_from_html(
    item: epub.EpubHtml, anchors: frozenset = frozenset(), positions: Optional[Dict[str, int]] = None
) -> List[dict]:
    """Blocks of one document. For each id in `anchors`, `positions` gets the block index it starts at."""
    soup = BeautifulSoup(document_markup(item), "lxml-xml")
    body = soup.body or soup
    blocks: List[dict] = []
    paragraphs: List[str] = []  # accumulates paragraphs within a text block
    buffer: List[str] = []  # the paragraph's text nodes, exactly as written
    owner = None  # the block element the last buffered text belongs to
    marked = False  # the buffered paragraph carries drop-cap markup
    drop_cap = False  # the last paragraph is a lone marked capital, awaiting the rest of its word
    spaced = False  # a space was written after that capital

    def flush_paragraph() -> None:
        nonlocal marked, drop_cap, spaced
        if buffer:
            raw = "".join(buffer)
            text = normalise_whitespace(raw)
            if text:
                # Detect scene breaks like *** or ---
                if SCENE_BREAK_RE.match(text):
                    buffer.clear()  # or flush_text() re-enters here with the same words forever
                    flush_text()
                    blocks.append({"type": "text", "text": "***"})
                elif paragraphs and drop_cap and text[0].islower():
                    # A written space ("I" + " was") is a word break; indentation is not.
                    gap = " " if spaced or raw.startswith((" ", "\xa0")) else ""
                    paragraphs[-1] += gap + text
                    drop_cap = False
                else:
                    paragraphs.append(text)
                    drop_cap = marked and DROP_CAP_RE.fullmatch(text) is not None
                    # Trailing space with a line break in it is indentation, not a word break.
                    tail = raw[len(raw.rstrip()):]
                    spaced = bool(tail) and "\n" not in tail
            buffer.clear()
            marked = False

    def flush_text() -> None:
        flush_paragraph()
        if paragraphs:
            blocks.append({"type": "text", "text": "\n\n".join(paragraphs)})
            paragraphs.clear()

    for node in body.descendants:
        if isinstance(node, NavigableString):
            if isinstance(node, Comment):
                continue
            if node.parent and node.parent.name and node.parent.name.lower() in {"script", "style"}:
                continue
            # Inline elements (drop caps, italics) do not separate words; blocks do.
            text = str(node)
            if text.strip():
                block = node.find_parent(list(BLOCK_TAGS))
                if buffer and block is not owner:
                    # Before the block's own leading space, so the drop-cap check still sees it.
                    buffer.append(" ")
                owner = block
                marked = marked or is_drop_cap_markup(node)
            elif not buffer:
                continue  # indentation between blocks: a paragraph starts at its first text
            buffer.append(text)
        elif isinstance(node, Tag) and node.name:
            tag = node.name.lower()
            anchor = node.get("id") or (node.get("name") if tag == "a" else None)
            if positions is not None and anchor in anchors and anchor not in positions:
                flush_text()
                positions[anchor] = len(blocks)
            if tag == "img":
                flush_text()
                src = resolve_href(item.get_name(), node.get("src"))
                blocks.append(
                    {
                        "type": "image",
                        "src": src,
                        "alt": normalise_whitespace(node.get("alt", "")) or None,
                    }
                )
            elif tag == "hr":
                flush_text()
                blocks.append({"type": "text", "text": "***"})
            elif tag == "br":
                flush_paragraph()
            elif tag in BLOCK_TAGS:
                flush_paragraph()
    flush_text()
    return blocks


def aggregate_chapter_text(blocks: List[dict]) -> str:
    texts = [block["text"] for block in blocks if block.get("type") == "text" and block.get("text")]
    return "\n\n".join(texts).strip()


def infer_title_from_blocks(blocks: List[dict]) -> Optional[str]:
    for block in blocks:
        if block.get("type") == "text" and block.get("text"):
            return block["text"][:120]
    return None


def spine_documents(book: epub.EpubBook) -> list:
    spine_ids = [entry[0] if isinstance(entry, tuple) else entry for entry in book.spine]
    items = [book.get_item_with_id(i) for i in spine_ids if i and i != "nav"]
    return [item for item in items if item is not None]


def toc_targets(book: epub.EpubBook, documents: list) -> List[tuple]:
    """(title, spine index, fragment) for each TOC entry that points into the spine."""
    spine_map = {item.get_id(): index for index, item in enumerate(documents)}
    targets = []
    for link in flatten_toc(book.toc):
        href, _, fragment = (link.href or "").partition("#")
        item = (book.get_item_with_href(href) or book.get_item_with_href(unquote(href))) if href else None
        if item is not None and item.get_id() in spine_map:
            targets.append((link.title, spine_map[item.get_id()], unquote(fragment)))
    return targets


def read_spine(documents: list, targets: List[tuple]) -> tuple:
    """One block stream for the whole spine, each document's (start, end) and the anchor positions."""
    stream: List[dict] = []
    ranges: List[tuple] = []
    anchor_positions: Dict[tuple, int] = {}
    for index, item in enumerate(documents):
        start = len(stream)
        if item.get_type() == ITEM_DOCUMENT:
            anchors = frozenset(frag for _, i, frag in targets if i == index and frag)
            found: Dict[str, int] = {}
            stream.extend(extract_blocks_from_html(item, anchors, found))
            anchor_positions.update({(index, frag): start + pos for frag, pos in found.items()})
        elif item.get_type() == ITEM_IMAGE:
            stream.append({"type": "image", "src": item.get_name(), "alt": None})
        ranges.append((start, len(stream)))
    return stream, ranges, anchor_positions


def chapter_starts(targets: List[tuple], ranges: List[tuple], anchor_positions: dict) -> List[tuple]:
    """(spine index, block position, title) where each TOC chapter begins, in reading order."""
    last_in_document: Dict[int, int] = {}
    located = []
    for title, index, fragment in targets:
        position = ranges[index][0]
        if fragment:
            position = anchor_positions.get((index, fragment), -1)
            if position < 0:
                # Unsplittable: give the text to the LATER title so it is never unlocked early.
                logging.warning("TOC anchor #%s not found", fragment)
                position = last_in_document.get(index, ranges[index][0])
        last_in_document[index] = position
        located.append((index, position, title))
    located.sort(key=lambda start: start[:2])
    # Entries at the same spot are one chapter; the last (most specific) title wins.
    return list({(index, position): (index, position, title) for index, position, title in located}.values())


def chapter_title(toc_title: Optional[str], blocks: List[dict], order: int) -> str:
    """The TOC title, else a short first line. Never a slice of prose, which would spoil the chapter."""
    if toc_title:
        return toc_title
    first_line = (infer_title_from_blocks(blocks) or "").split("\n")[0]
    if first_line and len(first_line) <= MAX_INFERRED_TITLE_CHARS:
        return first_line
    return f"Chapter {order + 1}"


def build_chapters(book: epub.EpubBook) -> List[dict]:
    documents = spine_documents(book)
    targets = toc_targets(book, documents)
    stream, ranges, anchor_positions = read_spine(documents, targets)
    if targets:
        starts = chapter_starts(targets, ranges, anchor_positions)
    else:
        starts = [(i, start, None) for i, (start, end) in enumerate(ranges) if end > start]
    if not starts:
        return []

    # The first chapter also owns everything in the spine ahead of it.
    bounds = [(0, 0)] + [start[:2] for start in starts[1:]] + [(len(documents), len(stream))]
    members_by_chapter = [
        [i for i, (start, end) in enumerate(ranges) if lower <= (i, end) and upper > (i, start)]
        for lower, upper in zip(bounds, bounds[1:])
    ]
    # A file split across chapters keeps its raw HTML only with the last of them (spoiler-safe).
    raw_html_owner = {i: order for order, members in enumerate(members_by_chapter) for i in members}

    chapters: List[dict] = []
    for order, ((_, _, toc_title), members) in enumerate(zip(starts, members_by_chapter)):
        blocks = stream[bounds[order][1]:bounds[order + 1][1]]
        text = aggregate_chapter_text(blocks)
        title = chapter_title(toc_title, blocks, order)
        chapters.append(
            {
                "title": title,
                "order": order,
                "is_front_matter": is_front_matter(title, text),
                "is_character_page": is_character_page(title),
                "sources": [documents[i].get_name() for i in members],
                "source_ids": [documents[i].get_id() for i in members],
                "content": blocks,
                "text": text,
                "raw_html": [
                    documents[i].get_content().decode("utf-8", errors="ignore")
                    for i in members
                    if raw_html_owner[i] == order and documents[i].get_type() == ITEM_DOCUMENT
                ],
            }
        )
    return chapters


def volume_number_hint(book: epub.EpubBook, title: Optional[str]) -> Optional[int]:
    """Calibre's series index if it is a whole number, else a volume named in the title."""
    for _, attrs in book.get_metadata("OPF", "meta") + book.get_metadata("OPF", "calibre:series_index"):
        if (attrs or {}).get("name") == "calibre:series_index":
            try:
                index = float(attrs.get("content", ""))
            except ValueError:
                break
            if index.is_integer():
                return int(index)
    return volume_hint(title)


def serialise_book(book: epub.EpubBook) -> dict:
    title_meta = metadata_values(book, "DC", "title")
    creator_meta = metadata_values(book, "DC", "creator")
    identifier_meta = metadata_values(book, "DC", "identifier")
    language_meta = metadata_values(book, "DC", "language")
    title = title_meta[0] if title_meta else getattr(book, "title", None)
    chapters = build_chapters(book)
    return {
        "title": title,
        "authors": creator_meta,
        "identifier": identifier_meta[0] if identifier_meta else getattr(book, "uid", None),
        "language": language_meta[0] if language_meta else None,
        "chapter_breaks_detected": len(chapters) > 1,
        "volume_number_hint": volume_number_hint(book, title),
        "chapters": chapters,
    }


def write_images(book: epub.EpubBook, chapters: List[dict], writer: ImageWriter) -> None:
    """Point each image block's `src` at a written file; `archive_path` keeps the in-EPUB path."""
    for block in (b for chapter in chapters for b in chapter["content"] if b["type"] == "image"):
        path = block["src"]
        block["archive_path"] = path
        item = (book.get_item_with_href(path) or book.get_item_with_href(unquote(path))) if path else None
        if item is None:
            logging.warning("Image not found in EPUB: %s", path)
        block["src"] = writer.write(item.get_content(), item.get_name()) if item is not None else None


def process_epub(epub_path: Path, output_dir: Path) -> Path:
    logging.info("Processing %s", epub_path)
    book = epub.read_epub(str(epub_path))
    data = serialise_book(book)
    write_images(book, data["chapters"], ImageWriter(output_dir, epub_path.stem))
    return write_output(data, output_dir, epub_path.stem)


def iter_epubs(path: Path) -> Iterable[Path]:
    if path.is_file() and path.suffix.lower() == ".epub":
        yield path
    elif path.is_dir():
        yield from sorted(path.rglob("*.epub"))
    else:
        raise FileNotFoundError(f"No EPUB files found at {path}")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Extract text from EPUB files into JSON.")
    parser.add_argument("input", type=Path, help="Path to an EPUB file or directory containing EPUBs.")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=Path("processed"),
        help="Directory where extracted JSON files will be saved.",
    )
    parser.add_argument("-v", "--verbose", action="store_true", help="Enable verbose logging.")
    return parser.parse_args()


def configure_logging(verbose: bool) -> None:
    level = logging.DEBUG if verbose else logging.INFO
    logging.basicConfig(level=level, format="%(asctime)s [%(levelname)s] %(message)s")


def main() -> None:
    args = parse_args()
    configure_logging(args.verbose)
    run_extraction(iter_epubs(args.input), lambda epub_file: process_epub(epub_file, args.output))


if __name__ == "__main__":
    main()

