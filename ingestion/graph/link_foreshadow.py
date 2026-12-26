"""Book-level foreshadowing linking (plan §2.14, M14).

Runs AFTER per-chapter graph extraction. Deliberately uses full-book access (all plot-thread beats)
to pair early setups with later payoffs — this is the one place future knowledge is legitimately
used, because it happens offline and never in a reader-facing request.

For each candidate link it then:
  1. runs the payoff-leak guard (guard.py) on the setup summary (written with full-book knowledge),
  2. generates a spoiler-free emphasis_hint from the SETUP ONLY (never the payoff) and guards it,
     regenerating once; stores it as clean, or flagged if the second attempt was needed.
A link that fails the guard is dropped entirely. The story's links are replaced only when at least
one new link survives, so a failed or empty run never deletes guarded links. Unguarded links from
earlier prompt versions are deleted at the start of every run.

Only links whose payoff chapter > setup chapter are stored; the emphasizability window
(setup <= reader_chapter < payoff) is applied later at query time.

Usage:
    uv run python ingestion/graph/link_foreshadow.py --story-id <uuid> [--rebuild] [-v]
    uv run python ingestion/graph/link_foreshadow.py --all
"""

import argparse
import logging
import os
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

from google import genai
from dotenv import load_dotenv

try:
    from .. import db
    from . import prompts, writer, guard
    from ..gemini import generate_json
    from ..jsonl import emit_result
except ImportError:  # pragma: no cover
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    import db  # type: ignore
    from graph import prompts, writer, guard  # type: ignore
    from gemini import generate_json  # type: ignore
    from jsonl import emit_result  # type: ignore

load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

CALL_DELAY = 1.5
# Minimum setup->payoff chapter gap. Adjacent "links" are usually plot progression, not genuine
# foreshadowing, and flagging them telegraphs an obvious next-chapter consequence. Keep in sync with
# MIN_FORESHADOW_GAP in backend/src/services/graph.ts. See IMPROVEMENT_PLAN.md §2.14.5.
MIN_FORESHADOW_GAP = 2


def get_db_connection():
    return db.connect()


def format_beats(beats: List[Dict[str, Any]]) -> str:
    return "\n".join(
        f"ch{b['chapter_order']}: {b['thread']} — {b['beat_kind']} — {b['description']}"
        for b in beats
    )


def generate_links(client: genai.Client, beats: List[Dict[str, Any]],
                   story_id: Optional[str] = None) -> List[Dict[str, Any]]:
    prompt = prompts.build_foreshadow_prompt(format_beats(beats))
    data = generate_json(
        client, prompts.GRAPH_MODEL, prompt, tier="main", story_id=story_id, context="graph-link",
        system_instruction=prompts.FORESHADOW_SYSTEM,
    )
    if not isinstance(data, dict) or not isinstance(data.get("links"), list):
        return []
    return data["links"]


def generate_hint(client: genai.Client, setup_summary: str, story_id: Optional[str] = None) -> Optional[str]:
    """Generate an emphasis hint from the SETUP ONLY. The payoff is never in this prompt."""
    prompt = prompts.build_hint_prompt(setup_summary)
    data = generate_json(
        client, prompts.GRAPH_MODEL, prompt, tier="main", story_id=story_id, context="graph-link",
        system_instruction=prompts.HINT_SYSTEM,
    )
    if data and isinstance(data.get("hint"), str) and data["hint"].strip():
        return data["hint"].strip()
    return None


def validate_link(raw: Any) -> Optional[Dict[str, Any]]:
    """The raw link's fields if it is well formed, else None."""
    try:
        setup_ch = int(raw["setup_chapter"])
        payoff_ch = int(raw["payoff_chapter"])
        setup_summary = (raw.get("setup_summary") or "").strip()
        payoff_summary = (raw.get("payoff_summary") or "").strip()
    except (KeyError, TypeError, ValueError, AttributeError):
        return None
    if payoff_ch - setup_ch < MIN_FORESHADOW_GAP or not setup_summary or not payoff_summary:
        return None
    significance = raw.get("significance", "notable")
    if significance not in ("minor", "notable", "major"):
        significance = "notable"
    confidence = raw.get("confidence")
    return {
        "setup_chapter_order": setup_ch,
        "payoff_chapter_order": payoff_ch,
        "setup_summary": setup_summary,
        "payoff_summary": payoff_summary,
        "significance": significance,
        "confidence": confidence if isinstance(confidence, (int, float)) else None,
    }


_SETUP_KINDS = ("setup", "foreshadowing", "development")


def grounded_in_beats(link: Dict[str, Any], thread: Optional[str], beats: List[Dict[str, Any]]) -> bool:
    """Both ends must be beats that extraction recorded (in the named thread, when one is named):
    the model cannot place a setup or a payoff in a chapter of its own choosing."""
    ours = [b for b in beats if not thread or b["thread"] == thread]
    return (
        any(b["chapter_order"] == link["setup_chapter_order"] and b["beat_kind"] in _SETUP_KINDS for b in ours)
        and any(b["chapter_order"] == link["payoff_chapter_order"] for b in ours)
    )


def build_link(client: genai.Client, raw: Dict[str, Any],
               story_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Validate a raw link, guard its setup summary and hint. None if invalid or unsafe."""
    link = validate_link(raw)
    if not link:
        return None
    setup_summary, payoff_summary = link["setup_summary"], link["payoff_summary"]

    def leaks(text: str) -> bool:
        return guard.check_payoff_leak(client, text, payoff_summary, story_id)

    if leaks(setup_summary):
        return None
    hint = generate_hint(client, setup_summary, story_id)
    guard_status = "clean"
    if hint and leaks(hint):
        # One regeneration attempt.
        time.sleep(CALL_DELAY)
        hint = generate_hint(client, setup_summary, story_id)
        guard_status = "flagged"
        if hint and leaks(hint):
            return None
    if not hint:
        return None
    return {
        **link,
        "emphasis_hint": hint,
        "extraction_model": prompts.GRAPH_MODEL,
        "guard_status": guard_status,
        "prompt_version": prompts.PROMPT_VERSION,
    }


def replace_links(conn, story_id: str, built: List[Tuple[Dict[str, Any], Optional[str]]]) -> None:
    """Swap the story's links for the new set in one transaction."""
    with conn.cursor() as cur:
        writer.clear_foreshadow_links(cur, story_id)
        for link, thread in built:
            link["thread_id"] = writer.find_thread_id(cur, story_id, thread)
            writer.insert_foreshadow_link(cur, story_id, link)
    conn.commit()


def link_story(story_id: str, client: genai.Client, rebuild: bool = False) -> Dict[str, Any]:
    conn = get_db_connection()
    stats = {"candidates": 0, "stored": 0, "clean": 0, "flagged": 0, "blocked": 0}
    try:
        with conn.cursor() as cur:
            writer.delete_unguarded_links(cur, story_id)
            beats = writer.load_thread_beats(cur, story_id)
        conn.commit()  # no transaction held open across model calls
        if len(beats) < 2:
            logging.info("Not enough thread beats to link — skipping.")
            return stats

        raw_links = generate_links(client, beats, story_id)
        stats["candidates"] = len(raw_links)
        time.sleep(CALL_DELAY)

        built: List[Tuple[Dict[str, Any], Optional[str]]] = []
        for raw in raw_links:
            fields = validate_link(raw)
            if not fields:
                continue
            if not grounded_in_beats(fields, raw.get("thread"), beats):
                stats["blocked"] += 1
                continue
            link = build_link(client, raw, story_id)
            time.sleep(CALL_DELAY)
            if not link:
                stats["blocked"] += 1
                continue
            built.append((link, raw.get("thread")))

        if not built:
            logging.warning("No usable links generated — keeping the existing ones.")
            return stats
        replace_links(conn, story_id, built)
        for link, _ in built:
            stats["stored"] += 1
            stats[link["guard_status"]] += 1
            logging.info(f"  link ch{link['setup_chapter_order']}->ch{link['payoff_chapter_order']} "
                         f"[{link['significance']}/{link['guard_status']}]: {link['emphasis_hint']}")
    finally:
        conn.close()
    return stats


def main():
    parser = argparse.ArgumentParser(description="Link foreshadowing setups to payoffs (book-level).")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--story-id", type=str)
    group.add_argument("--all", action="store_true")
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    if not GEMINI_API_KEY:
        logging.error("GEMINI_API_KEY not set — cannot link foreshadowing.")
        sys.exit(1)
    client = genai.Client(api_key=GEMINI_API_KEY)

    if args.all:
        conn = get_db_connection()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT story_id, title FROM stories ORDER BY volume_number NULLS LAST, title")
                stories = cur.fetchall()
        finally:
            conn.close()
        results = {}
        for sid, title in stories:
            logging.info(f"=== Foreshadow linking: {title} ({sid}) ===")
            results[str(sid)] = link_story(str(sid), client, args.rebuild)
        emit_result(stories=results)
    else:
        emit_result(story_id=args.story_id, **link_story(args.story_id, client, args.rebuild))


if __name__ == "__main__":
    main()
