"""Story identity and the `stories` row.

A story is identified by the hash of its source file (`external_id = sha256:<hex>`), never by the
file name, so two uploads called `chapter1.txt` can never overwrite each other. Rows loaded before
that rule keep their old `external_id`; they are adopted only on evidence that it is the same work.

Identity is per account: the same file in another library is a different story, and is never found,
adopted or updated from here.
"""

import hashlib
import logging
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from ingestion.graph.evidence import normalize_text
from ingestion.graph.series import clear_series_links

HASH_PREFIX = "sha256:"
# Owns everything loaded without --account-id (services/requestContext.ts).
LOCAL_ACCOUNT_ID = "00000000-0000-0000-0000-0000000000a1"
# Shorter texts (title pages, notices) are too easily identical between different works.
MIN_EVIDENCE_CHARS = 500


@dataclass
class StoryOptions:
    content_type: str
    source_sha256: str
    source_path: Optional[str] = None
    source_stem: str = ""
    series_title: str = ""
    volume_number: Optional[int] = None
    account_id: str = LOCAL_ACCOUNT_ID


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def resolve_content_type(story_data: Dict[str, Any], cli_format: Optional[str]) -> str:
    """Determine content_type from the CLI --format flag or the JSON data."""
    if cli_format in ("cbz", "cbr", "comic"):
        return "comic"
    if cli_format == "manga":
        return "manga"
    content_type = story_data.get("content_type")
    return content_type if content_type in ("comic", "manga") else "novel"


def compute_series_title(title: str) -> str:
    """Strip volume suffixes and normalize separators to produce a series grouping key."""
    result = re.sub(r"[-–—:\s]*(Volume|Vol\.?)\s*\d+.*$", "", title, flags=re.IGNORECASE)
    result = re.sub(r"\s*[-–—:]\s*$", "", result)
    result = re.sub(r"\s*[-–—]\s*", ": ", result)
    return result.strip()


def _comparable(text: Optional[str]) -> str:
    """Chapter text as compared across extractors, which differ in quote style and whitespace."""
    return normalize_text(unicodedata.normalize("NFKC", text or ""))


def _fingerprint(comparable: str) -> str:
    """Older extractors also put spaces inside words ("W hen", "splash , the"), so none are compared."""
    return comparable.replace(" ", "")


def _shares_chapter_text(cursor, story_id: str, data: Dict[str, Any]) -> bool:
    """True if a substantial story chapter (not front matter) has the same words in both."""
    texts = {_comparable(c.get("text")) for c in data.get("chapters", []) if not c.get("is_front_matter")}
    texts = {_fingerprint(t) for t in texts if len(t) >= MIN_EVIDENCE_CHARS}
    if not texts:
        return False
    cursor.execute(
        "SELECT aggregated_text FROM chapters WHERE story_id = %s AND NOT is_front_matter",
        (story_id,),
    )
    return any(_fingerprint(_comparable(stored)) in texts for (stored,) in cursor.fetchall())


def _find_legacy_story(cursor, data: Dict[str, Any], options: StoryOptions) -> Optional[str]:
    """A pre-hash row under the extractor's identifier, if it is demonstrably the same work.

    Shared chapter text is always required: publishers and tools reuse identifiers and titles. A real
    embedded identifier (not just the file name) must also carry the same title.
    """
    identifier = data.get("identifier")
    if not identifier or str(identifier).startswith(HASH_PREFIX):
        return None
    # Locked: a load that is adopting the row is waited for, after which it no longer matches.
    cursor.execute("SELECT story_id, title FROM stories WHERE external_id = %s AND account_id = %s FOR UPDATE",
                   (identifier, options.account_id))
    row = cursor.fetchone()
    if not row:
        return None
    story_id, title = row
    same = ((identifier == options.source_stem or title == data.get("title"))
            and _shares_chapter_text(cursor, story_id, data))
    if not same:
        logging.warning("A story with identifier %r exists but looks like a different work; "
                        "loading this file as a new story", identifier)
    return story_id if same else None


def find_story(cursor, data: Dict[str, Any], options: StoryOptions) -> Optional[str]:
    cursor.execute("SELECT story_id FROM stories WHERE external_id = %s AND account_id = %s",
                   (HASH_PREFIX + options.source_sha256, options.account_id))
    row = cursor.fetchone()
    return row[0] if row else _find_legacy_story(cursor, data, options)


def upsert_story(cursor, data: Dict[str, Any], options: StoryOptions) -> str:
    """Insert or update the story row and return its id. `epub_path` is legacy and never written."""
    external_id = HASH_PREFIX + options.source_sha256
    title = data.get("title")
    hint = data.get("volume_number_hint")
    story_id = find_story(cursor, data, options)

    if story_id:
        logging.info("Story already exists. Updating...")
        # An explicit flag wins. Inferred values only fill the gaps of a row being adopted from before
        # hash identity: afterwards an empty field may have been cleared on purpose.
        cursor.execute(
            """
            UPDATE stories AS s
            SET external_id = %s, title = %s, authors = %s, language = %s, content_type = %s,
                series_title = COALESCE(%s, series_title, CASE WHEN external_id <> %s THEN %s::text END),
                volume_number = COALESCE(%s, volume_number, CASE WHEN external_id <> %s THEN %s::int END),
                source_sha256 = %s, source_path = COALESCE(%s, source_path), updated_at = NOW()
            FROM (SELECT story_id AS id, series_title AS old_series, volume_number AS old_volume
                  FROM stories WHERE story_id = %s FOR UPDATE) AS old
            WHERE s.story_id = old.id
            RETURNING old.old_series, old.old_volume, s.series_title, s.volume_number
            """,
            (external_id, title, data.get("authors", []), data.get("language"), options.content_type,
             options.series_title or None, external_id, compute_series_title(title or ""),
             options.volume_number, external_id, hint,
             options.source_sha256, options.source_path, story_id),
        )
        old_series, old_volume, series_title, volume_number = cursor.fetchone()
        if (old_series, old_volume) != (series_title, volume_number):
            clear_series_links(cursor, story_id, [old_series, series_title])
            logging.warning("Series or volume number changed: identity links cleared; "
                            "run extract_graph.py --relink-series")
        return str(story_id)

    logging.info("Inserting new story: %s", title)
    volume = options.volume_number if options.volume_number is not None else hint
    cursor.execute(
        """
        INSERT INTO stories (external_id, title, authors, language, content_type, series_title,
                             volume_number, source_sha256, source_path, account_id)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        RETURNING story_id
        """,
        (external_id, title, data.get("authors", []), data.get("language"), options.content_type,
         options.series_title or compute_series_title(title or ""), volume,
         options.source_sha256, options.source_path, options.account_id),
    )
    return str(cursor.fetchone()[0])
