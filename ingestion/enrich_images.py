"""Phase 3 Pass 2: Post-ingestion image enrichment with full story context.

After all chapters are loaded, this script re-analyzes each image asset
with surrounding text context and a character list to resolve visual
descriptions ("red-haired girl") into named characters ("Eris Boreas Greyrat").

Usage:
    uv run python ingestion/enrich_images.py --story-id <uuid>
    uv run python ingestion/enrich_images.py --all
"""

import argparse
import logging
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, Any, List, Optional

from psycopg2.extras import Json
from google import genai
from google.genai import types as genai_types
from dotenv import load_dotenv

# IMAGE_MODEL is centralized in ingestion/models.py. Dual import supports the package run mode
# (pytest / `python -m`) and the standalone CLI (`uv run python ingestion/enrich_images.py`).
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # project root, for `ingestion.*`
from ingestion.graph.evidence import contains_name  # noqa: E402
from ingestion.graph.prompts import MANUSCRIPT_CLAUSE  # noqa: E402
from ingestion.loader.assets import resolve_data_dir, story_dir  # noqa: E402

try:
    from . import db
    from .gemini import generate_json  # ingestion.enrich_images
    from .jsonl import emit_result
    from .models import IMAGE_MODEL
except ImportError:  # pragma: no cover - standalone CLI
    import db
    from gemini import generate_json
    from jsonl import emit_result
    from models import IMAGE_MODEL

load_dotenv()

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")

# Rate limiting configuration
ENRICHMENT_DELAY = 2.0            # seconds between individual enrichment calls
ENRICHMENT_BATCH_SIZE = 5         # images per batch before longer pause
ENRICHMENT_BATCH_PAUSE = 3.0      # seconds between enrichment batches


def _format_duration(seconds: float) -> str:
    """Format a duration in seconds to a human-readable string."""
    if seconds < 60:
        return f"{seconds:.1f}s"
    minutes = int(seconds // 60)
    secs = seconds % 60
    return f"{minutes}m {secs:.0f}s"


GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

ENRICHMENT_PROMPT = MANUSCRIPT_CLAUSE + """

You are analyzing an image from a story. You have:
1. The image itself
2. Surrounding text context (before and after in the chapter)
3. A list of known characters from the story

Based on ALL of this information, return a JSON object with:
- "characters": Array of full character names identified in the image

If you can't identify anyone with confidence, use an empty array.
Return ONLY valid JSON, no markdown formatting.

SURROUNDING TEXT:
{context}

KNOWN CHARACTERS:
{characters}
"""


def get_db_connection():
    return db.connect()


def get_story_characters(cursor, story_id: str, max_chapter: Optional[int]) -> List[str]:
    """Return the character names a reader knows by `max_chapter` (none if it is unknown).

    Prefers the extracted knowledge graph (kg_entities) — the canonical character list with
    aliases — and falls back to the capitalized-name frequency heuristic only when the story has
    no graph yet (M15: this replaces the old regex-only approach).
    """
    if max_chapter is None:
        return []
    try:
        cursor.execute(
            """
            SELECT e.canonical_name,
                   COALESCE(array_agg(DISTINCT a.alias) FILTER (WHERE a.alias IS NOT NULL), '{}')
            FROM kg_entities e
            LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id AND a.first_chapter_order <= %s
            WHERE e.story_id = %s AND e.entity_type = 'character' AND e.first_chapter_order <= %s
            GROUP BY e.canonical_name
            ORDER BY e.canonical_name
            """,
            (max_chapter, story_id, max_chapter),
        )
        rows = cursor.fetchall()
        if rows:
            names: List[str] = []
            for canonical, aliases in rows:
                names.append(canonical)
                names.extend(a for a in (aliases or []) if a)
            return names[:100]
    except Exception as e:  # noqa: BLE001 - kg tables may be absent on very old DBs; fall back.
        logging.warning(f"kg_entities lookup failed ({e}); falling back to name heuristic.")

    # Fallback heuristic: frequent capitalized multi-word names from the text.
    cursor.execute(
        "SELECT aggregated_text FROM chapters WHERE story_id = %s AND chapter_order <= %s ORDER BY chapter_order",
        (story_id, max_chapter),
    )
    all_text = " ".join(row[0] or "" for row in cursor.fetchall())

    # Simple heuristic: extract capitalized word sequences (2-4 words)
    import re
    name_pattern = re.compile(r"\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b")
    candidates: Dict[str, int] = {}
    for match in name_pattern.finditer(all_text):
        name = match.group(1)
        # Filter out common non-names
        if name.split()[0] in ("The", "This", "That", "When", "After", "Before", "Chapter"):
            continue
        candidates[name] = candidates.get(name, 0) + 1

    # Return names appearing 3+ times, sorted by frequency
    return [name for name, count in sorted(candidates.items(), key=lambda x: -x[1]) if count >= 3][:50]


def get_surrounding_text(cursor, story_id: str, href: str, chapter_order: int) -> str:
    """Text blocks surrounding the image in the chapter where it first appears."""
    cursor.execute(
        """
        SELECT cb2.text_content
        FROM chapter_blocks cb1
        JOIN chapters c ON cb1.chapter_id = c.chapter_id
        JOIN chapter_blocks cb2 ON cb2.chapter_id = cb1.chapter_id
        WHERE c.story_id = %s
          AND c.chapter_order = %s
          AND cb1.image_src = %s
          AND cb2.block_type = 'text'
          AND cb2.text_content IS NOT NULL
          AND ABS(cb2.block_index - cb1.block_index) <= 3
        ORDER BY cb2.block_index
        LIMIT 6
        """,
        (story_id, chapter_order, href),
    )
    return "\n".join(row[0] for row in cursor.fetchall())


def get_assets_to_enrich(cursor, story_id: str) -> List[Dict[str, Any]]:
    """Get assets that have visual_description but no enriched_metadata."""
    cursor.execute(
        """
        SELECT asset_id, href, visual_description, visual_tags, first_chapter_order
        FROM assets
        WHERE story_id = %s
          AND visual_description IS NOT NULL
          AND first_chapter_order IS NOT NULL
          AND (enriched_metadata IS NULL OR enriched_metadata = '{}')
        ORDER BY href
        """,
        (story_id,),
    )
    return [
        {"asset_id": r[0], "href": r[1], "visual_description": r[2], "visual_tags": r[3],
         "first_chapter_order": r[4]}
        for r in cursor.fetchall()
    ]


def enrich_image(
    client: genai.Client,
    image_path: Optional[str],
    visual_description: str,
    context: str,
    characters: List[str],
    story_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Use Gemini to enrich an image with full story context."""
    prompt = ENRICHMENT_PROMPT.format(
        context=context or "(no surrounding text found)",
        characters=", ".join(characters[:30]) if characters else "(no character list available)",
    )

    parts = []

    # Include the image if we can find it on disk
    if image_path:
        p = Path(image_path)
        if story_id and image_path.startswith("assets/"):
            p = story_dir(resolve_data_dir(), story_id) / image_path
        if not p.exists():
            for prefix in ("processed", "dataset"):
                candidate = Path(prefix) / image_path
                if candidate.exists():
                    p = candidate
                    break

        if p.exists():
            ext = p.suffix.lower()
            mime = {"jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
                    "gif": "image/gif", "webp": "image/webp"}.get(ext.lstrip("."), "image/jpeg")
            try:
                data = p.read_bytes()
            except OSError as e:
                logging.warning(f"Enrichment failed: cannot read {p}: {e}")
                return None
            parts.append(genai_types.Part(inline_data=genai_types.Blob(mime_type=mime, data=data)))

    # Always include the text prompt (even without image, the visual description + context helps)
    if not parts:
        prompt = f"Based on this visual description: \"{visual_description}\"\n\n" + prompt

    parts.append(genai_types.Part(text=prompt))

    try:
        enriched = generate_json(
            client, IMAGE_MODEL, [genai_types.Content(parts=parts)],
            tier="main", story_id=story_id, context="enrich")
        if not isinstance(enriched, dict):
            logging.warning("Enrichment failed: the model output is not a JSON object")
            return None
        return enriched
    except Exception as e:
        logging.warning(f"Enrichment failed: {e}")
        return None


def keep_supported_names(enriched: Dict[str, Any], known: List[str], context: str) -> int:
    """Drop the character names that neither the chapter-bounded list nor the surrounding text writes:
    the model knows them from outside what the reader has read. Free text cannot be checked that way, so
    any location or scene it volunteers is dropped too. Returns how many names were dropped."""
    for field in ("location", "scene"):
        enriched.pop(field, None)
    raw = enriched.get("characters")
    names = raw if isinstance(raw, list) else ([raw] if raw else [])
    kept = [
        name for name in names
        if isinstance(name, str)
        and (contains_name(name, context) or any(contains_name(name, other) for other in known))
    ]
    enriched["characters"] = kept
    return len(names) - len(kept)


def enrich_story(story_id: str, client: genai.Client):
    """Enrich all un-enriched assets for a story, one transaction per asset so a re-run resumes."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cursor:
            assets = get_assets_to_enrich(cursor, story_id)
        conn.commit()
        asset_total = len(assets)
        counts = {"enriched": 0, "failed": 0, "dropped_names": 0}
        if asset_total == 0:
            logging.info("No assets to enrich — skipping.")
            return counts

        num_batches = math.ceil(asset_total / ENRICHMENT_BATCH_SIZE)
        logging.info(f"Enriching {asset_total} assets in {num_batches} batches of {ENRICHMENT_BATCH_SIZE}...")
        start_time = time.time()

        for index, asset in enumerate(assets):
            done = index + 1
            item_start = time.time()
            chapter = asset["first_chapter_order"]
            with conn.cursor() as cursor:
                context = get_surrounding_text(cursor, story_id, asset["href"], chapter)
                characters = get_story_characters(cursor, story_id, chapter)
            conn.commit()  # no transaction held open across the model call

            enriched = enrich_image(
                client, asset["href"], asset["visual_description"] or "", context, characters, story_id,
            )

            if enriched:
                counts["dropped_names"] += keep_supported_names(enriched, characters, context)
                with conn.cursor() as cursor:
                    cursor.execute(
                        "UPDATE assets SET enriched_metadata = %s, updated_at = NOW() WHERE asset_id = %s",
                        # `names_checked` tells migration 020 these names were filtered; `checked_at`
                        # tells 023 for which chapter.
                        (Json({**enriched, "names_checked": True, "checked_at": chapter}), asset["asset_id"]),
                    )
                conn.commit()
                counts["enriched"] += 1
                remaining = (time.time() - start_time) / done * (asset_total - done)
                logging.info(f"  [{done}/{asset_total}] Enriched: {asset['href']} "
                             f"({_format_duration(time.time() - item_start)}, "
                             f"~{_format_duration(remaining)} remaining)")
            else:
                counts["failed"] += 1
                logging.warning(f"  [{done}/{asset_total}] Failed: {asset['href']}")

            time.sleep(ENRICHMENT_DELAY)
            if done % ENRICHMENT_BATCH_SIZE == 0 and done < asset_total:
                logging.info(f"  Batch {done // ENRICHMENT_BATCH_SIZE}/{num_batches} complete; "
                             f"pausing {ENRICHMENT_BATCH_PAUSE:.0f}s")
                time.sleep(ENRICHMENT_BATCH_PAUSE)

        logging.info(f"Enrichment complete: {counts['enriched']} enriched, {counts['failed']} failed, "
                     f"{counts['dropped_names']} unsupported names dropped "
                     f"({_format_duration(time.time() - start_time)})")
        return counts
    finally:
        conn.close()


def _finish(all_counts, **result) -> None:
    """Emit the result line; exit 1 when assets were attempted and every one failed."""
    failed = sum(c.get("failed", 0) for c in all_counts)
    if failed and not any(c.get("enriched", 0) for c in all_counts):
        emit_result(status="error", error=f"all {failed} attempted image(s) failed", **result)
        sys.exit(1)
    emit_result(**result)


def main():
    parser = argparse.ArgumentParser(description="Enrich image assets with full story context.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--story-id", type=str, help="UUID of the story to enrich.")
    group.add_argument("--all", action="store_true", help="Enrich all stories.")
    args = parser.parse_args()

    if not GEMINI_API_KEY:
        logging.error("GEMINI_API_KEY not set — cannot enrich images.")
        sys.exit(1)

    client = genai.Client(api_key=GEMINI_API_KEY)

    if args.all:
        conn = get_db_connection()
        try:
            with conn.cursor() as cursor:
                cursor.execute("SELECT story_id, title FROM stories ORDER BY title")
                stories = cursor.fetchall()
        finally:
            conn.close()

        results = {}
        for story_id, title in stories:
            logging.info(f"\n=== Enriching: {title} ({story_id}) ===")
            results[str(story_id)] = enrich_story(str(story_id), client)
        _finish(results.values(), stories=results)
    else:
        counts = enrich_story(args.story_id, client)
        _finish([counts], story_id=args.story_id, **counts)


if __name__ == "__main__":
    main()
