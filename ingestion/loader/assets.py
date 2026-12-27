"""Story-scoped image store: `<DATA_DIR>/stories/<story_id>/assets/<sha256>.<ext>` + `assets` rows."""

import hashlib
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from google.genai import errors, types as genai_types
from psycopg2 import Binary
from psycopg2.extras import Json

from ingestion.front_matter import is_color_insert
from ingestion.gemini import generate_json
from ingestion.models import IMAGE_MODEL

PROJECT_ROOT = Path(__file__).resolve().parents[2]

MEDIA_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp",
}

IMAGE_TAG_PROMPT = """Analyze this image from a story/comic and return a JSON object with:
- "description": A concise visual description (1-2 sentences)
- "characters_visual": Array of character visual descriptions (e.g. "red-haired girl", "tall bearded man")
- "setting": Brief setting/location description
- "mood": One word for the mood (e.g. "tense", "peaceful", "comedic")
- "action": Brief description of what's happening

Return ONLY valid JSON, no markdown formatting."""


@dataclass(frozen=True)
class StoredImage:
    href: str
    media_type: str
    sha256: bytes


def resolve_data_dir(cli_value: Optional[str] = None) -> Path:
    """--data-dir, else DATA_DIR (relative to the project root, as the backend does), else <root>/data."""
    if cli_value:
        return Path(cli_value).resolve()
    return (PROJECT_ROOT / (os.getenv("DATA_DIR") or "data")).resolve()


def story_dir(data_dir: Path, story_id: str) -> Path:
    return data_dir / "stories" / str(story_id)


def guess_media_type(path: Path) -> str:
    return MEDIA_TYPES.get(path.suffix.lower(), "image/jpeg")


def _inside(json_dir: Path, source: Path) -> bool:
    return source.is_relative_to(json_dir.resolve()) and source.is_file()


def missing_images(json_dir: Path, chapters: list) -> List[str]:
    """`src` of every image block that should be storable (supported type) but has no file."""
    missing = []
    for block in (b for c in chapters for b in c.get("content", []) if b.get("type") == "image"):
        src = block.get("src")
        if src and Path(src).suffix.lower() in MEDIA_TYPES and not _inside(json_dir, (json_dir / src).resolve()):
            missing.append(src)
    return missing


def store_image(json_dir: Path, src: Optional[str], target_dir: Path) -> Optional[StoredImage]:
    """Copy one extracted image into the story's store. None (and a warning) if it cannot be stored."""
    if not src:
        logging.warning("Skipping an image block with no file")
        return None
    source = (json_dir / src).resolve()
    suffix = source.suffix.lower()
    if suffix not in MEDIA_TYPES:
        logging.warning("Skipping image with unsupported type: %s", src)
        return None
    if not _inside(json_dir, source):
        logging.warning("Skipping missing or out-of-tree image: %s", src)
        return None
    data = source.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    href = f"assets/{digest}{suffix}"
    target = target_dir / href
    if not target.is_file() or target.stat().st_size != len(data):
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_name(target.name + ".part")
        partial.write_bytes(data)
        partial.replace(target)
    return StoredImage(href, MEDIA_TYPES[suffix], bytes.fromhex(digest))


def upsert_asset(cursor, story_id: str, image: StoredImage) -> None:
    cursor.execute(
        """
        INSERT INTO assets (story_id, href, media_type, sha256)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (story_id, href) DO UPDATE
          SET media_type = EXCLUDED.media_type, sha256 = EXCLUDED.sha256, updated_at = NOW()
        """,
        (story_id, image.href, image.media_type, Binary(image.sha256)),
    )


def anchor_assets(cursor, story_id: str) -> None:
    """Set first_chapter_order to the earliest story (not front-matter) chapter showing each asset.

    An asset shown only by colour-insert pages depicts later scenes: it gets the story's last story
    chapter. NULL means hidden. Run in the same transaction as any chapter change, so a crash can never
    leave an asset unlocked earlier than its content. While any chapter is marked `load_pending`, a load
    has not reached the volume's last chapter yet, so those images stay hidden.
    An anchor that moves earlier (hidden counts as latest) drops the image's enrichment: it may name
    characters the reader has not met by then.
    Mirrored by `anchorAssets` in backend/src/services/chapterRemap.ts.
    """
    cursor.execute("SELECT chapter_id, title FROM chapters WHERE story_id = %s AND is_front_matter",
                   (story_id,))
    inserts = [str(chapter_id) for chapter_id, title in cursor.fetchall() if is_color_insert(title)]
    cursor.execute(
        """
        UPDATE assets a SET first_chapter_order = seen.first_order, updated_at = NOW(),
            enriched_metadata = CASE
                WHEN seen.first_order < COALESCE(a.first_chapter_order, 2147483647) THEN NULL
                ELSE a.enriched_metadata END
        FROM (
            SELECT a2.asset_id,
                   COALESCE(
                       MIN(c.chapter_order) FILTER (WHERE NOT c.is_front_matter),
                       CASE WHEN bool_and(c.chapter_id = ANY(%s::uuid[]))
                             AND NOT EXISTS (SELECT 1 FROM chapters
                                             WHERE story_id = %s AND metadata ? 'load_pending') THEN
                           (SELECT MAX(chapter_order) FROM chapters WHERE story_id = %s AND NOT is_front_matter)
                       END) AS first_order
            FROM assets a2
            LEFT JOIN (chapter_blocks cb
                       JOIN chapters c ON c.chapter_id = cb.chapter_id AND c.story_id = %s)
              ON cb.image_src = a2.href
            WHERE a2.story_id = %s
            GROUP BY a2.asset_id
        ) seen
        WHERE a.asset_id = seen.asset_id AND a.first_chapter_order IS DISTINCT FROM seen.first_order
        """,
        (inserts, story_id, story_id, story_id, story_id),
    )


def tag_image_with_vision(client, image_data: bytes, media_type: str,
                          story_id: str) -> Optional[Dict[str, Any]]:
    """Visual tags from Gemini vision. None on failure, except a rate limit, which propagates."""
    try:
        tags = generate_json(
            client, IMAGE_MODEL,
            [genai_types.Content(parts=[
                genai_types.Part(inline_data=genai_types.Blob(mime_type=media_type, data=image_data)),
                genai_types.Part(text=IMAGE_TAG_PROMPT),
            ])],
            tier="main", story_id=story_id, context="image-tag",
        )
    except errors.APIError as e:
        if e.code == 429:
            raise
        logging.warning("Image tagging failed: %s", e)
        return None
    except Exception as e:  # noqa: BLE001 - one bad image must not fail the load
        logging.warning("Image tagging failed: %s", e)
        return None
    if not isinstance(tags, dict):
        logging.warning("Image tagging failed: unparseable model output")
        return None
    return tags


def tag_assets(conn, client, story_id: str, target_dir: Path) -> None:
    """Describe visible, not-yet-described assets; one commit each, so a re-run resumes."""
    with conn, conn.cursor() as cur:
        cur.execute(
            """SELECT asset_id, href, media_type FROM assets
               WHERE story_id = %s AND visual_description IS NULL AND first_chapter_order IS NOT NULL
                 AND href LIKE 'assets/%%'
               ORDER BY first_chapter_order, href""",
            (story_id,),
        )
        pending = cur.fetchall()
    for asset_id, href, media_type in pending:
        path = target_dir / href
        if not path.is_file():
            logging.warning("Asset file missing, not tagged: %s", href)
            continue
        try:
            tags = tag_image_with_vision(client, path.read_bytes(), media_type, story_id)
        except errors.APIError:
            logging.warning("Rate limited: image tagging stopped; re-run to finish")
            return
        if not tags:
            continue
        with conn, conn.cursor() as cur:
            cur.execute(
                """UPDATE assets SET visual_description = %s, visual_tags = %s, updated_at = NOW()
                   WHERE asset_id = %s""",
                (tags.get("description", ""), Json(tags), asset_id),
            )
