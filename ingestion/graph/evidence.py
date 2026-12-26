"""Pure text helpers for extraction: evidence-quote validation and long-chapter windowing."""

import re
from typing import Any, List, Optional

MAX_QUOTE_CHARS = 300
MAX_WINDOW_CHARS = 30000

_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"'})


def normalize_text(text: str) -> str:
    """Curly quotes to straight ones, every run of whitespace to one space."""
    return " ".join(text.translate(_QUOTES).split())


def valid_quote(quote: Any, text: str) -> Optional[str]:
    """The quote (trimmed, capped) if it really occurs in `text`, else None."""
    if not isinstance(quote, str):
        return None
    wanted = normalize_text(quote)
    if not wanted or wanted not in normalize_text(text):
        return None
    return quote.strip()[:MAX_QUOTE_CHARS]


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
