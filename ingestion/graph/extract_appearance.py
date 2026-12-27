"""Appearance-fact extraction (M16 population, run by M-Backfill).

Per character entity, mine chapter-versioned VISUAL traits (hair/eyes/build/attire/age/distinguishing)
from its evidence quotes and store them in `entity_appearance_facts`, tagged with the chapter of the
quote that states them. These feed `buildCanon` (backend) → the spoiler-safe image prompt.

Usage:
    uv run --project ingestion python ingestion/graph/extract_appearance.py --story-id <uuid> [-v]
    uv run --project ingestion python ingestion/graph/extract_appearance.py --all [-v]
"""

import argparse
import json
import logging
import os
import re
import sys
from pathlib import Path
from typing import List, Set, Tuple

from google import genai
from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from ingestion import db  # noqa: E402
from ingestion.gemini import generate_text  # noqa: E402
from ingestion.graph.evidence import normalize_text  # noqa: E402
from ingestion.graph.prompts import MANUSCRIPT_CLAUSE  # noqa: E402
from ingestion.jsonl import emit_result  # noqa: E402
from ingestion.models import GRAPH_MODEL  # noqa: E402

load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

_ALLOWED = {"hair", "eyes", "build", "attire", "age", "distinguishing", "height", "skin"}

_PROMPT = MANUSCRIPT_CLAUSE + """

Extract STABLE, physically VISIBLE appearance traits for the character below, using ONLY the
numbered quotes. Do NOT invent or infer beyond them. For each trait give the number of the FIRST
quote that states it.

Return STRICT JSON: [{"quote": <quote number>, "fact_type": <one of hair|eyes|build|attire|age|distinguishing|height|skin>, "value": "<short phrase>"}]
Return [] if the quotes state no visible appearance details."""


def _words(text: str, shortest: int) -> Set[str]:
    return set(re.findall(rf"[^\W\d_]{{{shortest},}}", normalize_text(text).casefold()))


def is_grounded(value: str, quote: str) -> bool:
    """The value repeats a content word of the quote it cites. A value made only of short words
    ("red") has no content word of four letters, so all of its words must be in the quote. A
    measurement ("6 ft") counts if the quote says it as written."""
    measure = normalize_text(value).casefold()
    if any(c.isdigit() for c in measure) and re.search(
            rf"(?<![\w.]){re.escape(measure)}(?!\w)", normalize_text(quote).casefold()):
        return True
    content = _words(value, 4)
    if content:
        return bool(content & _words(quote, 4))
    short = _words(value, 3)
    return bool(short) and short <= _words(quote, 3)


def parse_appearance_facts(raw: str, quotes: List[Tuple[int, str]]) -> Tuple[List[Tuple[int, str, str]], int]:
    """Pure, tolerant parse of the extractor JSON → validated (chapter, fact_type, value) tuples, and
    how many were dropped because the cited quote does not say them.

    The chapter is that of the cited quote (1-based); the model never chooses it.
    """
    try:
        match = re.search(r"\[.*\]", raw, re.S)
        items = json.loads(match.group(0)) if match else []
    except (ValueError, AttributeError):
        return [], 0
    facts: List[Tuple[int, str, str]] = []
    dropped = 0
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        number, ft, val = it.get("quote"), it.get("fact_type"), it.get("value")
        if not isinstance(number, int) or isinstance(number, bool) or not 1 <= number <= len(quotes):
            continue
        if ft not in _ALLOWED or not isinstance(val, str) or not val.strip():
            continue
        chapter, quote = quotes[number - 1]
        if not is_grounded(val, quote):
            dropped += 1
            continue
        facts.append((chapter, ft, val.strip()[:200]))
    return facts, dropped


def _entities(cur, story_id: str):
    cur.execute(
        """SELECT entity_id, canonical_name FROM kg_entities
           WHERE story_id = %s AND entity_type = 'character' ORDER BY first_chapter_order""",
        (story_id,),
    )
    return cur.fetchall()


def _quotes(cur, entity_id: str) -> List[Tuple[int, str]]:
    cur.execute(
        """SELECT chapter_order, quote FROM kg_evidence
           WHERE quote IS NOT NULL AND (
                 (subject_type = 'entity' AND subject_id = %s)
              OR (subject_type = 'state' AND subject_id IN
                    (SELECT state_id FROM kg_entity_states WHERE entity_id = %s)))
           ORDER BY chapter_order LIMIT 100""",
        (entity_id, entity_id),
    )
    return [(r[0], r[1]) for r in cur.fetchall()]


def extract_for_story(conn, client, story_id: str) -> dict:
    totals = {"facts": 0, "failed": 0, "dropped_facts": 0, "attempted": 0}
    with conn.cursor() as cur:
        entities = _entities(cur, story_id)
    for entity_id, name in entities:
        with conn.cursor() as cur:
            quotes = _quotes(cur, entity_id)
        conn.commit()  # no transaction held open across model calls
        if not quotes:
            continue
        context = f"Character: {name}\nQuotes:\n" + "\n".join(f"[{i}] {q}" for i, (_, q) in enumerate(quotes, 1))
        totals["attempted"] += 1
        try:
            raw = generate_text(
                client, GRAPH_MODEL, _PROMPT + "\n\n" + context, tier="main", story_id=story_id,
                context="graph-appearance", json_mode=True)
            facts, dropped = parse_appearance_facts(raw, quotes)
        except Exception as e:  # noqa: BLE001
            logging.warning(f"Appearance extraction failed for {name}: {e}")
            totals["failed"] += 1
            continue
        totals["dropped_facts"] += dropped
        # A reply with facts that are all unsupported still replaces the old ones.
        if not facts and not dropped:
            continue
        with conn.cursor() as cur:
            cur.execute("DELETE FROM entity_appearance_facts WHERE entity_id = %s", (entity_id,))
            for ch, ft, val in facts:
                cur.execute(
                    """INSERT INTO entity_appearance_facts (entity_id, chapter_order, fact_type, value)
                       VALUES (%s, %s, %s, %s) ON CONFLICT (entity_id, chapter_order, fact_type) DO NOTHING""",
                    (entity_id, ch, ft, val),
                )
        conn.commit()
        totals["facts"] += len(facts)
        logging.info(f"  {name}: {len(facts)} appearance facts")
    return {"entities": len(entities), **totals}


def _db():
    return db.connect()


def main() -> None:
    ap = argparse.ArgumentParser(description="Extract per-entity appearance facts.")
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--story-id", type=str)
    group.add_argument("--all", action="store_true")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()

    client = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))
    conn = _db()
    try:
        if args.all:
            with conn.cursor() as cur:
                cur.execute("SELECT story_id FROM stories")
                story_ids: List[str] = [str(r[0]) for r in cur.fetchall()]
        else:
            story_ids = [args.story_id]
        results = {}
        for sid in story_ids:
            results[sid] = extract_for_story(conn, client, sid)
        result = {"stories": results} if args.all else {"story_id": args.story_id, **results[args.story_id]}
        failed = sum(r.get("failed", 0) for r in results.values())
        if failed and failed == sum(r.get("attempted", 0) for r in results.values()):
            emit_result(status="error", error=f"all {failed} attempted character(s) failed", **result)
            sys.exit(1)
        emit_result(**result)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
