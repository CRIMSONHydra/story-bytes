"""Pure text helpers for extraction: evidence-quote and name validation, long-chapter windowing."""

import re
from typing import Any, List, Optional

MAX_QUOTE_CHARS = 300
MIN_QUOTE_CHARS = 20
MIN_QUOTE_WORDS = 4
MAX_WINDOW_CHARS = 30000

_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"'})


def normalize_text(text: str) -> str:
    """Curly quotes to straight ones, every run of whitespace to one space."""
    return " ".join(text.translate(_QUOTES).split())


def _occurs(needle: str, text: str) -> bool:
    """`needle` is in `text` and neither of its ends cuts a word in two."""
    if not needle:
        return False
    start = r"(?<!\w)" if re.match(r"\w", needle[0]) else ""
    end = r"(?!\w)" if re.match(r"\w", needle[-1]) else ""
    return re.search(start + re.escape(needle) + end, text) is not None


def contains_name(name: str, text: str) -> bool:
    """True if the name or alias is written in `text` (case-insensitive, whole words)."""
    needle = normalize_text(name).casefold()
    # Punctuation alone names nobody.
    return bool(re.search(r"\w", needle)) and _occurs(needle, normalize_text(text).casefold())


def valid_quote(quote: Any, text: str) -> Optional[str]:
    """The quote (trimmed, capped) if it is long enough to support anything and really occurs
    in `text`, else None."""
    if not isinstance(quote, str):
        return None
    wanted = normalize_text(quote)
    words = sum(1 for word in wanted.split() if re.search(r"\w", word))
    if len(wanted) < MIN_QUOTE_CHARS or words < MIN_QUOTE_WORDS or not _occurs(wanted, normalize_text(text)):
        return None
    trimmed = quote.strip()
    if len(trimmed) <= MAX_QUOTE_CHARS:
        return trimmed
    capped = trimmed[:MAX_QUOTE_CHARS]
    if not trimmed[MAX_QUOTE_CHARS].isspace():
        capped = capped.rsplit(None, 1)[0]
    return capped.rstrip()


def _units(text: str, limit: int) -> List[str]:
    """Paragraphs; an over-long one is cut into lines, an over-long line at spaces."""
    units: List[str] = []
    for paragraph in re.split(r"(?<=\n\n)", text):
        if len(paragraph) <= limit:
            units.append(paragraph)
            continue
        for line in paragraph.splitlines(keepends=True):
            while len(line) > limit:
                cut = line.rfind(" ", 0, limit) + 1 or limit
                units.append(line[:cut])
                line = line[cut:]
            units.append(line)
    return units


def split_windows(text: str, limit: int = MAX_WINDOW_CHARS) -> List[str]:
    """Split into windows of at most `limit` chars that concatenate back to `text`."""
    windows: List[str] = []
    current = ""
    for unit in _units(text, limit):
        if current and len(current) + len(unit) > limit:
            windows.append(current)
            current = ""
        current += unit
    if current:
        windows.append(current)
    return windows
