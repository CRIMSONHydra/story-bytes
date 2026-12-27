"""Decide whether a chapter is front/back matter (ToC, credits, ...) rather than story."""

import re
from typing import Optional

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.extractor_common import NUMBER
except ImportError:  # pragma: no cover - standalone CLI
    from extractor_common import NUMBER

_TITLES = frozenset({
    "table of contents", "contents", "copyright", "copyrights", "credits", "cover",
    "title", "about the author", "about the authors", "newsletter", "dedication",
    "acknowledgments", "acknowledgements",
    # Illustration inserts sit at the front but depict later scenes.
    "color insert", "color inserts", "colour insert", "colour inserts",
    "insert illustration", "insert illustrations", "illustrations", "frontispiece",
    "color illustrations", "colour illustrations", "color gallery", "colour gallery",
    "color pages", "colour pages", "insert", "inserts", "illustration gallery",
    # Character pages introduce people who only appear later.
    "characters", "main characters", "cast of characters", "dramatis personae",
    "character introduction", "character introductions", "character profiles",
    "character gallery", "character design concept gallery",
})
# "Title" alone is a legitimate chapter name, so it only counts as "Title Page".
_NEEDS_PAGE_SUFFIX = frozenset({"title"})
# "Chapter" and "Part" need a number: prose starts lines with "Part of me" too.
_CHAPTER_LINE = re.compile(
    rf"^(?:(?:chapter|part)\s+{NUMBER}|(?:prologue|epilogue|interlude|side story|extra chapter|afterword)\b|ch\.)",
    re.IGNORECASE,
)
_SHORT_TEXT_CHARS = 400
_MIN_LISTING_LINES = 3


def _is_front_matter_title(title: str) -> bool:
    normalised = " ".join(title.lower().split())
    has_page = normalised.endswith(" page")
    if has_page:
        normalised = normalised[: -len(" page")]
    # "Copyrights and Credits" counts only when every part is itself front matter.
    parts = re.split(r" (?:and|&) ", normalised)
    return all(p in _TITLES and (has_page or p not in _NEEDS_PAGE_SUFFIX) for p in parts)


def _is_chapter_listing(text: str) -> bool:
    if len(text) >= _SHORT_TEXT_CHARS:
        return False
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < _MIN_LISTING_LINES:
        return False
    matches = sum(1 for line in lines if _CHAPTER_LINE.match(line))
    return matches / len(lines) >= 0.6


def is_front_matter(title: Optional[str], text: str) -> bool:
    """True for a whole-title match against known front matter, or a short list of chapter titles."""
    return _is_front_matter_title(title or "") or _is_chapter_listing(text or "")
