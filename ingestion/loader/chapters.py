"""Chapter + block writes: one transaction per chapter, with every dependent cache invalidated in it."""

import hashlib
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, NamedTuple, Optional, Tuple

from psycopg2.extras import Json

from ingestion.front_matter import is_character_page
from ingestion.graph.writer import delete_chapter_links, delete_removed_chapters
from ingestion.jsonl import emit_event
from ingestion.loader.assets import (
    StoredImage, anchor_assets, missing_images, store_image, upsert_asset,
)

# Where a chapter came from: 'file' chapters follow their source file. Anything else ('append', added
# to the story afterwards) is protected: a diff re-ingest never overwrites or removes it.
ORIGIN_FILE = "file"
ORIGIN_APPEND = "append"


class LoadError(Exception):
    """The load cannot proceed without losing or corrupting data."""


@dataclass
class ImageSources:
    json_dir: Path
    target_dir: Path
    stored: int = 0
    skipped: int = 0


def split_into_chunks(text: str, max_chars: int = 1600, target_chars: int = 1200) -> List[str]:
    """Split an over-long text block on paragraph boundaries into ~target_chars sub-chunks (plan
    §3.2.6, M9 D6). Each paragraph lands in exactly one chunk (see ingestion/windowing.py for the
    retrieval context). Blocks <= max_chars are returned unchanged. A single paragraph longer than
    target_chars is kept whole (never split mid-paragraph)."""
    if not text or len(text) <= max_chars:
        return [text]
    paras = [p for p in re.split(r"\n\s*\n", text) if p.strip()]
    if len(paras) <= 1:
        return [text]
    chunks: List[str] = []
    cur: List[str] = []
    cur_len = 0
    for p in paras:
        if cur and cur_len + len(p) > target_chars:
            chunks.append("\n\n".join(cur))
            cur, cur_len = [], 0
        cur.append(p)
        cur_len += len(p)
    if cur:
        chunks.append("\n\n".join(cur))
    return chunks


def chapter_content_hash(chapter: Dict[str, Any]) -> str:
    """Stable hash of a source chapter. Image paths count by file name (a content hash) only, so the
    same book under another file name hashes the same."""
    blocks = chapter.get("content", [])
    payload = json.dumps(
        {
            "title": chapter.get("title"),
            "text": chapter.get("text"),
            "is_front_matter": bool(chapter.get("is_front_matter", False)),
            "blocks": [
                {"type": b.get("type"), "text": b.get("text"),
                 "src": PurePosixPath(b["src"]).name if b.get("src") else None}
                for b in blocks
            ],
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def decide_chapter_action(existing_hash: Optional[str], new_hash: str, mode: str) -> str:
    """Return 'skip' or 'write' for one chapter: replace always writes, append only writes missing
    orders, diff writes new and changed chapters."""
    if mode == "replace":
        return "write"
    if mode == "append":
        return "write" if existing_hash is None else "skip"
    if existing_hash is None:
        return "write"
    return "skip" if existing_hash == new_hash else "write"


Row = Tuple[str, Optional[str], Optional[str], Optional[str]]  # type, text, image_src, image_alt


def plan_blocks(chapter: Dict[str, Any], images: ImageSources) -> Tuple[List[Row], List[StoredImage]]:
    """The block rows this chapter should have, copying its images into the store on the way."""
    rows: List[Row] = []
    stored: List[StoredImage] = []
    for block in chapter.get("content", []):
        if block.get("type") == "text":
            rows.extend(("text", chunk, None, None) for chunk in split_into_chunks(block.get("text") or ""))
        elif block.get("type") == "image":
            image = store_image(images.json_dir, block.get("src"), images.target_dir)
            if image is None:
                images.skipped += 1
                continue
            images.stored += 1
            stored.append(image)
            rows.append(("image", block.get("text"), image.href, block.get("alt")))
    return rows, stored


def _rows_differ(cursor, chapter_id: str, rows: List[Row]) -> bool:
    """True if the stored blocks are not what we would write now (e.g. loaded before chunking)."""
    cursor.execute(
        """SELECT block_type, text_content, image_src FROM chapter_blocks
           WHERE chapter_id = %s ORDER BY block_index""",
        (chapter_id,),
    )
    return [tuple(r) for r in cursor.fetchall()] != [(r[0], r[1], r[2]) for r in rows]


def insert_chapter(cursor, story_id: str, chapter: Dict[str, Any], order: int, rows: List[Row],
                   origin: str, pending: bool = False) -> None:
    cursor.execute(
        """
        INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, raw_html, metadata,
                              content_hash, is_front_matter)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        RETURNING chapter_id
        """,
        (story_id, order, chapter.get("title"), chapter.get("text"), Json(chapter.get("raw_html", [])),
         Json({"origin": origin, **({"load_pending": True} if pending else {})}), chapter_content_hash(chapter),
         bool(chapter.get("is_front_matter", False))),
    )
    _insert_blocks(cursor, cursor.fetchone()[0], rows)


def _insert_blocks(cursor, chapter_id: str, rows: List[Row]) -> None:
    for index, (block_type, text, image_src, image_alt) in enumerate(rows):
        cursor.execute(
            """INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content,
                                           image_src, image_alt)
               VALUES (%s, %s, %s, %s, %s, %s)""",
            (chapter_id, index, block_type, text, image_src, image_alt),
        )


def _invalidate(cursor, story_id: str, order: int) -> None:
    cursor.execute("DELETE FROM chapter_summaries WHERE story_id = %s", (story_id,))
    cursor.execute("DELETE FROM kg_extraction_runs WHERE story_id = %s AND chapter_order = %s",
                   (story_id, order))
    # Their setup and hint were written from text that is changing, and readers are served them.
    delete_chapter_links(cursor, story_id, order)


def _existing_chapters(cursor, story_id: str) -> Dict[int, Tuple[str, Optional[str], Optional[str]]]:
    cursor.execute(
        """SELECT chapter_order, chapter_id, content_hash, metadata->>'origin'
           FROM chapters WHERE story_id = %s""",
        (story_id,),
    )
    return {r[0]: (r[1], r[2], r[3]) for r in cursor.fetchall()}


def validate_input(json_dir: Path, chapters: List[Dict[str, Any]]) -> None:
    """Reject input that would destroy data. Call before anything is written."""
    orders = [c.get("order") for c in chapters]
    if not orders or any(not isinstance(o, int) for o in orders) or len(set(orders)) != len(orders):
        raise LoadError("The JSON needs at least one chapter and a unique integer order for each")
    missing = missing_images(json_dir, chapters)
    if missing:
        raise LoadError(f"{len(missing)} image file(s) named by the JSON are missing, e.g. "
                        f"{', '.join(missing[:3])}. Re-run the extractor; nothing was changed.")


class PlannedChapter(NamedTuple):
    chapter: Dict[str, Any]
    rows: List[Row]
    stored: List[StoredImage]
    action: str  # 'write', 'skip' or 'moved_kept'


def _plan_chapter(cursor, chapter: Dict[str, Any], images: ImageSources, existing: Dict,
                  moved: Dict[int, int], mode: str) -> PlannedChapter:
    """What a load will do with one chapter of the file (copies its images into the store)."""
    order = chapter["order"]
    rows, stored = plan_blocks(chapter, images)
    if order in moved:
        return PlannedChapter(chapter, rows, stored, "moved_kept")
    old = existing.get(order)
    action = decide_chapter_action(old[1] if old else None, chapter_content_hash(chapter), mode)
    if action == "skip" and mode == "diff" and _rows_differ(cursor, old[0], rows):
        action = "write"
    return PlannedChapter(chapter, rows, stored, action)


def sync_chapters(conn, story_id: str, chapters: List[Dict[str, Any]], images: ImageSources,
                  mode: str, on_write: Callable[[Any], None] = lambda cur: None) -> Dict[str, Any]:
    """Make the story's chapters match the file, committing chapter by chapter. `on_write` runs in the
    transaction of every chapter written."""
    with conn, conn.cursor() as cur:
        existing = _existing_chapters(cur, story_id)
    new_orders = {c["order"] for c in chapters}
    moved: Dict[int, int] = {}
    if mode == "diff":
        moved = _moved_chapters(chapters, existing)
        _check_collisions(chapters, existing, moved)

    counts = {"written": 0, "skipped": 0, "removed": 0}
    total = len(chapters)
    with conn, conn.cursor() as cur:
        planned = [_plan_chapter(cur, chapter, images, existing, moved, mode)
                   for chapter in sorted(chapters, key=lambda c: c["order"])]
        cur.execute("SELECT MAX(chapter_order) FROM chapters WHERE story_id = %s AND NOT is_front_matter",
                    (story_id,))
        stored_end = cur.fetchone()[0]
    # A load that moves the volume's end later marks what it writes until it has finished: colour inserts
    # stay hidden meanwhile, through a crash, an append or a chapter edit (anchor_assets).
    story_end = max((p.chapter["order"] for p in planned
                     if p.action == "write" and not p.chapter.get("is_front_matter")), default=None)
    pending = story_end is not None and (stored_end is None or story_end > stored_end)
    if pending:  # what is already stored too: the load may stop before it writes anything
        with conn, conn.cursor() as cur:
            cur.execute("""UPDATE chapters SET metadata = COALESCE(metadata, '{}') || '{"load_pending": true}'
                           WHERE story_id = %s""", (story_id,))
            anchor_assets(cur, story_id)
    for index, (chapter, rows, stored, action) in enumerate(planned):
        order = chapter["order"]
        with conn, conn.cursor() as cur:
            old = existing.get(order)
            if action == "moved_kept":
                # Its blocks may still be an older loader's. The chapter row, and what hangs off it, stays.
                kept = existing[moved[order]][0]
                if _rows_differ(cur, kept, rows):
                    cur.execute("DELETE FROM chapter_blocks WHERE chapter_id = %s", (kept,))
                    _insert_blocks(cur, kept, rows)
                    on_write(cur)
            for image in stored:
                upsert_asset(cur, story_id, image)
            if action == "write":
                if old:
                    cur.execute("DELETE FROM chapters WHERE chapter_id = %s", (old[0],))
                insert_chapter(cur, story_id, chapter, order, rows, ORIGIN_FILE, pending)
                _invalidate(cur, story_id, order)
                on_write(cur)
                counts["written"] += 1
            else:
                counts["skipped"] += 1
            anchor_assets(cur, story_id)
        emit_event("progress", stage="chapter", title=chapter.get("title"), index=index + 1,
                   total=total, action=action)

    counts["moved_kept"] = sorted(moved.values())
    # A moved chapter is still in the file, whatever its number.
    others = {o: row for o, row in existing.items() if o not in moved.values()}
    # By the number each chapter of the file has in the story, not in the file.
    in_story = {moved.get(order, order) for order in new_orders}
    counts["removed"], counts["kept"] = _remove_stale(conn, story_id, others, in_story, mode)
    # Everything the file holds is in, including what an earlier, interrupted load had written.
    with conn, conn.cursor() as cur:
        cur.execute("UPDATE chapters SET metadata = metadata - 'load_pending' "
                    "WHERE story_id = %s AND metadata ? 'load_pending'", (story_id,))
        if cur.rowcount:
            anchor_assets(cur, story_id)
    return counts


def _moved_chapters(chapters: List[Dict[str, Any]], existing: Dict) -> Dict[int, int]:
    """Chapters of the file that the story holds under another number, as {file order: story order}.

    The user renumbers chapters in the app; the file does not know, so it must not undo that.
    """
    hashes = {c["order"]: chapter_content_hash(c) for c in chapters}
    in_place = {o for o, new in hashes.items()
                if o in existing and existing[o][2] == ORIGIN_FILE and existing[o][1] == new}
    elsewhere: Dict[str, List[int]] = {}
    for order, (_, stored, origin) in sorted(existing.items()):
        if order not in in_place and origin == ORIGIN_FILE and stored:
            elsewhere.setdefault(stored, []).append(order)
    moved = {}
    for order, new in sorted(hashes.items()):
        if order not in in_place and elsewhere.get(new):
            moved[order] = elsewhere[new].pop(0)
    return moved


def _check_collisions(chapters: List[Dict[str, Any]], existing: Dict, moved: Dict[int, int]) -> None:
    """A diff must not overwrite what the user appended, or a chapter they moved."""
    written = {c["order"] for c in chapters if c["order"] not in moved}
    protected = sorted(o for o in written if o in existing and existing[o][2] != ORIGIN_FILE)
    if protected:
        raise LoadError(f"This file would overwrite appended (protected) chapter(s) at order {protected}; "
                        "delete or reorder them, or use --mode replace")
    reordered = sorted(written & set(moved.values()))
    if reordered:
        raise LoadError(f"This file has new or changed chapter(s) at order {reordered}, where chapter(s) you "
                        "reordered now are; restore the file's order, or use --mode replace")


def check_diff_conflicts(cursor, story_id: str, chapters: List[Dict[str, Any]]) -> None:
    """Raise LoadError for a diff load that `sync_chapters` would refuse, before anything is committed."""
    existing = _existing_chapters(cursor, story_id)
    _check_collisions(chapters, existing, _moved_chapters(chapters, existing))


def _remove_stale(conn, story_id: str, existing: Dict, new_orders: set,
                  mode: str) -> Tuple[int, List[int]]:
    """Delete chapters the file no longer has; diff only removes 'file' chapters.
    Returns (number removed, orders kept although the file does not contain them)."""
    gone = [o for o in sorted(existing) if o not in new_orders]
    if mode == "replace":
        removable = gone
    else:
        removable = [o for o in gone if mode == "diff" and existing[o][2] == ORIGIN_FILE]
    kept = [o for o in gone if o not in removable]
    if kept:
        logging.warning("Keeping chapters not in this file, at order %s", kept)
    with conn, conn.cursor() as cur:
        for order in removable:
            cur.execute("DELETE FROM chapters WHERE chapter_id = %s", (existing[order][0],))
            _invalidate(cur, story_id, order)
        delete_removed_chapters(cur, story_id, removable)
        anchor_assets(cur, story_id)
    return len(removable), kept


def append_chapters(conn, story_id: str, chapters: List[Dict[str, Any]], images: ImageSources,
                    on_write: Callable[[Any], None] = lambda cur: None) -> Dict[str, Any]:
    """Add chapters after the story's last one, in file order and in one transaction. A chapter the
    story already holds is skipped, so re-running with the same chapters adds nothing."""
    planned = [(c, *plan_blocks(c, images)) for c in sorted(chapters, key=lambda c: c["order"])]
    added: List[Tuple[Dict[str, Any], int]] = []
    with conn, conn.cursor() as cur:
        # Serialises concurrent appends so max+1 cannot be handed out twice.
        cur.execute("SELECT 1 FROM stories WHERE story_id = %s FOR UPDATE", (story_id,))
        for chapter, rows, stored in planned:
            hashes = [chapter_content_hash(chapter)]
            # A character page appended before it became an ordinary chapter was hashed as front matter.
            if is_character_page(chapter.get("title")):
                hashes.append(chapter_content_hash({**chapter, "is_front_matter": True}))
            cur.execute("SELECT chapter_order FROM chapters WHERE story_id = %s AND content_hash = ANY(%s)",
                        (story_id, hashes))
            duplicate = cur.fetchone()
            if duplicate:
                logging.info("Chapter already present at order %s", duplicate[0])
                continue
            cur.execute("SELECT COALESCE(MAX(chapter_order), 0) + 1 FROM chapters WHERE story_id = %s",
                        (story_id,))
            order = cur.fetchone()[0]
            for image in stored:
                upsert_asset(cur, story_id, image)
            insert_chapter(cur, story_id, chapter, order, rows, ORIGIN_APPEND)
            _invalidate(cur, story_id, order)
            added.append((chapter, order))
        if added:
            anchor_assets(cur, story_id)
            cur.execute("UPDATE stories SET updated_at = NOW() WHERE story_id = %s", (story_id,))
            on_write(cur)
    for index, (chapter, order) in enumerate(added, 1):
        emit_event("progress", stage="chapter", title=chapter.get("title"), index=index, total=len(added),
                   action="write", order=order)
    return {"written": len(added), "skipped": len(chapters) - len(added), "removed": 0, "kept": [],
            "moved_kept": []}
