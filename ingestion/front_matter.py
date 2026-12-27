"""Decide whether a chapter is front/back matter (ToC, credits, colour inserts, ...) rather than story."""

import re
from typing import List, Optional, Tuple

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.extractor_common import NUMBER
except ImportError:  # pragma: no cover - standalone CLI
    from extractor_common import NUMBER

# Migrations 021 (and 012) and backend/src/services/colorInserts.ts mirror these lists.
_FRONT_TITLES = frozenset({
    "table of contents", "contents", "copyright", "copyrights", "credits", "cover",
    "title", "about the author", "about the authors", "newsletter", "dedication",
    "acknowledgments", "acknowledgements",
})
# Illustration inserts sit at the front but depict later scenes: hidden as chapters, and their images
# unlock only at the end of the volume (loader/assets.py).
_INSERT_TITLES = frozenset({
    "color insert", "color inserts", "colour insert", "colour inserts",
    "insert illustration", "insert illustrations", "illustrations", "frontispiece",
    "color illustrations", "colour illustrations", "color gallery", "colour gallery",
    "color pages", "colour pages", "insert", "inserts", "illustration gallery",
})
# Character pages are ordinary chapters, read where the book prints them. They only count as front
# matter when the same title also names front matter ("Contents and Characters").
_CHARACTER_TITLES = frozenset({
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


def _title_parts(title: str) -> Tuple[List[str], bool]:
    """("copyrights", "credits") for "Copyrights and Credits", and whether it ended in " page"."""
    normalised = " ".join(title.lower().split())
    has_page = normalised.endswith(" page")
    if has_page:
        normalised = normalised[: -len(" page")]
    return re.split(r" (?:and|&) ", normalised), has_page


def _is_front_matter_title(title: str) -> bool:
    parts, has_page = _title_parts(title)
    hidden = _FRONT_TITLES | _INSERT_TITLES
    # A compound title counts only when every part is known, and not all of it is character pages.
    return (
        any(p in hidden for p in parts)
        and all(p in hidden or p in _CHARACTER_TITLES for p in parts)
        and all(has_page or p not in _NEEDS_PAGE_SUFFIX for p in parts)
    )


def is_character_page(title: Optional[str]) -> bool:
    """True if the title names only character pages ("Characters", "Character Gallery Page")."""
    return all(p in _CHARACTER_TITLES for p in _title_parts(title or "")[0])


def is_color_insert(title: Optional[str]) -> bool:
    """True if any part of the title names a colour insert. Meaningful for front-matter chapters."""
    return any(p in _INSERT_TITLES for p in _title_parts(title or "")[0])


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
