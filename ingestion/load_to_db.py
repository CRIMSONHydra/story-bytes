"""Load extractor JSON into Postgres (CLI). The work lives in `ingestion/loader/`.

Usage:
    uv run --project ingestion python ingestion/load_to_db.py processed/<file>.json \\
        --source-path <original file> [--mode diff|replace|append] [--tag-images]
    uv run --project ingestion python ingestion/load_to_db.py out/<chapter>.json \\
        --append-to-story <story uuid> --source-path <original file>

STDOUT is a JSONL event stream (`progress`, then one `result`) for the backend; logs go to STDERR.
"""

import argparse
import json
import logging
import os
import sys
import uuid
from pathlib import Path
from typing import Any, Dict, Optional

from dotenv import load_dotenv
from google import genai

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # project root, for `ingestion.*`

from ingestion import db, gemini  # noqa: E402
from ingestion.jsonl import emit_event  # noqa: E402
from ingestion.front_matter import is_character_page  # noqa: E402
from ingestion.loader.assets import resolve_data_dir, story_dir, tag_assets  # noqa: E402
from ingestion.loader.chapters import (  # noqa: E402
    ImageSources, LoadError, append_chapters, check_diff_conflicts, sync_chapters, validate_input,
)
from ingestion.loader.embed import block_coverage, embed_assets, embed_blocks  # noqa: E402
from ingestion.loader.story import (  # noqa: E402
    LOCAL_ACCOUNT_ID, StoryOptions, file_sha256, resolve_content_type, upsert_story,
)


def load_json_data(file_path: Path) -> Dict[str, Any]:
    with open(file_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    # JSON extracted before character pages became ordinary chapters still flags them.
    for chapter in data.get("chapters", []):
        if is_character_page(chapter.get("title")):
            chapter["is_front_matter"] = False
    return data


def _commit_marker(job_id: Optional[str]):
    """What a confirmed upload's load writes in the same transaction as its content, so that even a
    killed process leaves proof of the commit (jobs/progress.ts pins the job's target on it)."""
    def mark(cursor) -> None:
        if job_id:
            cursor.execute(
                """INSERT INTO job_events (job_id, queue, event, stage, payload)
                   VALUES (%s, 'ingest-continue', 'committed', 'load', '{"stage": "chapter"}')""",
                (job_id,),
            )
    return mark


def _write_content(conn, args: argparse.Namespace, data: Dict[str, Any]) -> tuple:
    """Story row, chapters and images. Returns (story_id, title, content_type, counts, images)."""
    chapters = data.get("chapters", [])
    data_dir = resolve_data_dir(args.data_dir)
    json_dir = args.input.resolve().parent
    validate_input(json_dir, chapters)

    if args.append_to_story:
        story_chapters = [c for c in chapters if not is_character_page(c.get("title"))]
        if len(chapters) != 1 and len(story_chapters) > 1:
            raise LoadError("--append-to-story takes at most one chapter besides character pages, "
                            f"the JSON has {len(story_chapters)}")
        with conn, conn.cursor() as cur:
            cur.execute("SELECT story_id, title, content_type FROM stories "
                        "WHERE story_id = %s AND account_id = %s",
                        (args.append_to_story, args.account_id))
            row = cur.fetchone()
        if not row:
            raise LoadError(f"No story {args.append_to_story}")
        story_id, title, content_type = str(row[0]), row[1], row[2]
        emit_event("progress", stage="story", story_id=story_id)
        images = ImageSources(json_dir, story_dir(data_dir, story_id))
        counts = append_chapters(conn, story_id, chapters, images, _commit_marker(args.job_id))
        return story_id, title, content_type, counts, images

    if args.source_path and not args.source_path.is_file():
        raise LoadError(f"Source file not found: {args.source_path.name}")
    options = StoryOptions(
        content_type=resolve_content_type(data, args.format),
        # Without the original file, the extracted JSON is the best stand-in; never the file name.
        source_sha256=file_sha256(args.source_path or args.input),
        source_path=str(args.source_path.resolve()) if args.source_path else None,
        source_stem=(args.source_path or args.input).stem,
        series_title=args.series_title,
        volume_number=args.volume_number,
        account_id=args.account_id,
    )
    with conn, conn.cursor() as cur:
        story_id = upsert_story(cur, data, options)
        # Inside the same transaction: a refused load leaves the story row as it was.
        if args.mode == "diff":
            check_diff_conflicts(cur, story_id, chapters)
    # Committed: tells the backend which story is being written, so it can hold off chapter edits.
    emit_event("progress", stage="story", story_id=story_id)
    images = ImageSources(json_dir, story_dir(data_dir, story_id))
    counts = sync_chapters(conn, story_id, chapters, images, args.mode, _commit_marker(args.job_id))
    return story_id, data.get("title", "Unknown"), options.content_type, counts, images


def run_load(conn, client: Optional[genai.Client], args: argparse.Namespace) -> Dict[str, Any]:
    """Load one JSON file and return the fields of the `result` event."""
    data = load_json_data(args.input)
    chapters = data.get("chapters", [])
    total_blocks = sum(len(c.get("content", [])) for c in chapters)
    emit_event("progress", stage="loading", title=data.get("title", "Unknown"),
               chapters=len(chapters), blocks=total_blocks)

    story_id, title, content_type, counts, images = _write_content(conn, args, data)

    # Content is committed; everything below is resumable by re-running.
    rate_limited = False
    if client:
        emit_event("progress", stage="embedding", title=title)
        rate_limited = not embed_blocks(conn, client, story_id)
        if args.tag_images and not rate_limited:
            emit_event("progress", stage="tagging", title=title)
            tag_assets(conn, client, story_id, images.target_dir)
            rate_limited = not embed_assets(conn, client, story_id)

    text_blocks, embedded = block_coverage(conn, story_id)
    result = dict(
        status="ok", story_id=story_id, title=title, content_type=content_type,
        chapters=len(chapters), blocks=total_blocks,
        mode="append-to-story" if args.append_to_story else args.mode,
        chapters_written=counts["written"], chapters_skipped=counts["skipped"],
        chapters_removed=counts["removed"], chapters_kept=counts["kept"],
        chapters_moved_kept=counts["moved_kept"], images_stored=images.stored,
        images_skipped=images.skipped, text_blocks=text_blocks, embedded=embedded,
        # A refused run can also leave image descriptions without vectors.
        partial=embedded < text_blocks or rate_limited,
    )
    if result["partial"]:
        reason = ("Gemini is rate limited, unavailable or refused the key" if rate_limited
                  else "no GEMINI_API_KEY" if not client else "some blocks failed to embed")
        next_step = ("the chapter's embeddings will finish when you resume, or re-upload the same file "
                     "to the same story." if args.append_to_story
                     else "upload or load the same file again to finish.")
        missing = (f"{text_blocks - embedded} of {text_blocks} text blocks have no embedding"
                   if embedded < text_blocks else "Some images have no description embedding")
        result["message"] = f"{missing} ({reason}). Content is saved; {next_step}"
        logging.warning(result["message"])
    return result


def parse_args(argv=None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Load processed JSON into Postgres.")
    parser.add_argument("input", type=Path, help="Path to processed JSON file.")
    parser.add_argument("--format", choices=["epub", "cbz", "cbr", "comic", "manga"], default=None,
                        help="Source format hint; sets content_type (default: from the JSON).")
    parser.add_argument("--tag-images", action="store_true",
                        help="Describe images with Gemini vision.")
    parser.add_argument("--series-title", default="", help="Series title for grouping volumes.")
    parser.add_argument("--volume-number", type=int, default=None,
                        help="Volume within the series (default: the JSON's hint, else unknown).")
    parser.add_argument("--mode", choices=["replace", "diff", "append"], default="diff",
                        help="diff (default): write new/changed chapters, drop removed ones; "
                             "replace: rewrite all; append: only add missing chapter orders.")
    parser.add_argument("--append-to-story", type=uuid.UUID, default=None, metavar="UUID",
                        help="Add the JSON's single chapter to the end of an existing story.")
    parser.add_argument("--data-dir", default=None,
                        help="Image store root (default: $DATA_DIR, else <project>/data).")
    parser.add_argument("--source-path", type=Path, default=None,
                        help="The original file; its hash identifies the story.")
    parser.add_argument("--account-id", type=uuid.UUID, default=uuid.UUID(LOCAL_ACCOUNT_ID), metavar="UUID",
                        help="Whose library to load into (default: the local account).")
    parser.add_argument("--job-id", default=None, help="The confirmed upload this load finishes.")
    args = parser.parse_args(argv)
    args.account_id = str(args.account_id)
    if args.append_to_story:
        args.append_to_story = str(args.append_to_story)
    return args


def main() -> None:
    load_dotenv()
    # Human logs go to STDERR so STDOUT stays a clean JSONL stream for the backend pythonRunner.
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s",
                        stream=sys.stderr)
    args = parse_args()
    if not args.input.exists():
        logging.error("File not found: %s", args.input)
        sys.exit(1)

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        logging.warning("No GEMINI_API_KEY — content will be saved without embeddings")
    client = genai.Client(api_key=api_key) if api_key else None
    gemini.set_account(args.account_id)

    conn = db.connect()
    try:
        emit_event("result", **run_load(conn, client, args))
    except LoadError as e:
        logging.error("%s", e)
        # The backend shows this as the job's error.
        emit_event("result", status="error", message=str(e))
        sys.exit(1)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
