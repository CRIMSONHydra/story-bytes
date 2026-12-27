"""Per-chapter knowledge-graph extraction (plan §2.3, M14).

Processes a story chapter-by-chapter in order. Each chapter sees only its own text plus a digest
of entities known from EARLIER chapters (chapter-local — good spoiler hygiene). Writes entities,
aliases, states, evidence quotes, relationships, events, and plot-thread beats, one transaction per
chapter. Resume and change detection go through kg_extraction_runs (content hash per chapter).

After a story's chapters, identity links across its series are recomputed (series.py).

Usage:
    uv run python ingestion/graph/extract_graph.py --story-id <uuid> [--from-chapter N] [--rebuild] [-v]
    uv run python ingestion/graph/extract_graph.py --story-id <uuid> --relink-series
    uv run python ingestion/graph/extract_graph.py --all
"""

import argparse
import hashlib
import logging
import os
import sys
import time
from typing import Any, Dict, List, Optional, Union

from google import genai
from dotenv import load_dotenv

# Allow running both as a module (uv run -m) and as a bare script.
try:
    from .. import db
    from . import evidence, prompts, series, writer
    from ..front_matter import is_front_matter
    from ..gemini import generate_json
    from ..jsonl import emit_result
except ImportError:  # pragma: no cover - script execution fallback
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    import db  # type: ignore
    from graph import evidence, prompts, series, writer  # type: ignore
    from front_matter import is_front_matter  # type: ignore
    from gemini import generate_json  # type: ignore
    from jsonl import emit_result  # type: ignore

load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

CALL_DELAY = 2.0
_LIST_KEYS = ("entities", "relationships", "events", "thread_beats")
_COUNT_KEYS = ("entities", "relationships", "events", "beats", "dropped_entities", "dropped_states",
               "dropped_relationships", "dropped_events", "dropped_beats", "dropped_names", "dropped_aliases")
# The chapter moved or was deleted after it was read: its rows would land on another chapter.
STALE = "stale"

def get_db_connection():
    return db.connect()


def build_digest(cursor, story_id: str, order: int, max_entities: int = 150) -> str:
    """A compact list of already-known entities to seed the chapter prompt.

    Bounded to entities and aliases first seen in EARLIER chapters (first_chapter_order < order) so a
    resume/reprocess run can never seed an earlier chapter with later-chapter names.
    """
    cursor.execute(
        """
        SELECT e.canonical_name, e.entity_type,
               COALESCE(array_agg(DISTINCT a.alias) FILTER (
                   WHERE a.alias IS NOT NULL AND a.first_chapter_order < %s), '{}')
        FROM kg_entities e
        LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
        WHERE e.story_id = %s AND e.first_chapter_order < %s
        GROUP BY e.canonical_name, e.entity_type
        ORDER BY e.canonical_name
        LIMIT %s
        """,
        (order, story_id, order, max_entities),
    )
    lines = []
    for name, etype, aliases in cursor.fetchall():
        alias_str = f" (aka {', '.join(aliases)})" if aliases else ""
        lines.append(f"- {name} [{etype}]{alias_str}")
    return "\n".join(lines)


def _preferred(by_type: Dict[str, str]) -> Optional[str]:
    """Which of the same-named entities a bare name means: the character, else the only one."""
    if "character" in by_type:
        return by_type["character"]
    return next(iter(by_type.values())) if len(by_type) == 1 else None


def extract_chapter(client: genai.Client, title: str, order: int, digest: str, text: str,
                    story_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Extract every window of the chapter; None if any window is unusable."""
    merged: Dict[str, Any] = {key: [] for key in _LIST_KEYS}
    for index, window in enumerate(evidence.split_windows(text)):
        if index:
            time.sleep(CALL_DELAY)
        data = generate_json(
            client, prompts.GRAPH_MODEL, prompts.build_graph_prompt(title, order, digest, window),
            tier="main", story_id=story_id, context="graph-extract",
            system_instruction=prompts.GRAPH_SYSTEM,
        )
        if not isinstance(data, dict):
            return None
        for key in _LIST_KEYS:
            items = [] if data.get(key) is None else data[key]
            usable = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
            # A list that is not one, or holds nothing usable, must not replace the stored rows with
            # nothing. A stray bad entry among good ones is skipped.
            if not isinstance(items, list) or (items and not usable):
                return None
            merged[key].extend(usable)
    return merged


def write_chapter_graph(cursor, story_id: str, order: int, data: Dict[str, Any], text: str) -> Dict[str, int]:
    """Write one chapter's extraction. A fact without a quote that really is in the chapter, and a
    name or alias the chapter never writes, are dropped: they are the model's own knowledge.
    Relationships and events only refer to entities; they never create one."""
    index, name_to_id = writer.load_entity_index(cursor, story_id, order)
    blocks = writer.chapter_blocks(cursor, story_id, order)
    counts = {key: 0 for key in _COUNT_KEYS}

    def quoted(fact: Dict[str, Any], kind: str) -> Optional[str]:
        quote = evidence.valid_quote(fact.get("evidence_quote"), text)
        if not quote:
            counts[f"dropped_{kind}"] += 1
        return quote

    def written_aliases(raw: Any) -> List[str]:
        if raw is None:
            return []
        if not isinstance(raw, list) or not all(isinstance(alias, str) for alias in raw):
            counts["dropped_aliases"] += 1
            return []
        kept = [alias for alias in raw if evidence.contains_name(alias, text)]
        counts["dropped_aliases"] += len(raw) - len(kept)
        return kept

    def add_evidence(subject_type: str, subject_id: str, quote: str) -> None:
        block_id = next((b for b, block in blocks if evidence.valid_quote(quote, block)), None)
        writer.add_evidence(cursor, story_id, subject_type, subject_id, order, block_id, quote)

    # Entities first (so relationships/events can resolve names to ids).
    resolved: Dict[str, Dict[str, str]] = {}  # extracted name -> type -> entity_id
    for ent in data.get("entities", []) or []:
        name = (ent.get("name") or "").strip()
        if not name:
            continue
        if not evidence.contains_name(name, text):
            counts["dropped_names"] += 1
            continue
        quote = quoted(ent, "entities")
        if not quote:
            continue
        canonical = index.resolve(name, ent.get("known_entity"))
        canonical = canonical or name
        entity_type = writer.entity_type_of(ent.get("type"))
        entity_id = name_to_id.get((entity_type, canonical))
        if entity_id is None:
            entity_id = writer.upsert_entity(
                cursor, story_id, canonical, entity_type, ent.get("description"), order,
            )
            name_to_id[(entity_type, canonical)] = entity_id
            index.add(canonical)
        resolved.setdefault(name, {})[entity_type] = entity_id
        add_evidence("entity", entity_id, quote)
        # Aliases: the mention name itself (if different) + explicit new_aliases.
        aliases = written_aliases(ent.get("new_aliases"))
        if name != canonical:
            aliases.append(name)
        writer.add_aliases(cursor, entity_id, aliases, order)
        index.add(canonical, aliases)
        sc = ent.get("state_change")
        if isinstance(sc, dict) and sc.get("description"):
            state_quote = quoted(sc, "states")
            if state_quote:
                state_id = writer.add_state(cursor, entity_id, order, sc["description"], sc.get("status"))
                add_evidence("state", state_id, state_quote)
        counts["entities"] += 1

    def resolve_id(nm: str, sole: bool = False) -> Optional[str]:
        """The entity a bare name means. With `sole`, None when it names entities of several types."""
        nm = (nm or "").strip()
        if nm in resolved:
            found = resolved[nm]
        else:
            canonical = index.resolve(nm)
            found = {kind: eid for (kind, known), eid in name_to_id.items() if known == canonical}
        if sole and len(found) > 1:
            return None
        return _preferred(found)

    for rel in data.get("relationships", []) or []:
        sid = resolve_id(rel.get("source_name", ""), sole=True)
        tid = resolve_id(rel.get("target_name", ""), sole=True)
        quote = quoted(rel, "relationships")
        if quote and sid and tid and sid != tid:
            rel_ids = writer.add_relationship(
                cursor, story_id, sid, tid, (rel.get("rel_type") or "related_to").strip().lower(),
                rel.get("description"), (rel.get("change") or "new").lower(), order,
            )
            for rel_id in rel_ids:
                add_evidence("relationship", rel_id, quote)
            counts["relationships"] += 1

    seen_events = set()  # windows of one chapter can report the same event
    for ev in data.get("events", []) or []:
        title = (ev.get("title") or "").strip()
        if not title or title.casefold() in seen_events:
            continue
        quote = quoted(ev, "events")
        if not quote:
            continue
        seen_events.add(title.casefold())
        pids = [resolve_id(n) for n in (ev.get("participant_names") or [])]
        pids = [p for p in pids if p]
        event_id = writer.add_event(cursor, story_id, order, title, ev.get("type"), ev.get("description"), pids)
        add_evidence("event", event_id, quote)
        counts["events"] += 1

    for beat in data.get("thread_beats", []) or []:
        thread = (beat.get("thread") or "").strip()
        desc = (beat.get("description") or "").strip()
        if not thread or not desc:
            continue
        quote = quoted(beat, "beats")
        if not quote:
            continue
        thread_id = writer.upsert_thread(cursor, story_id, thread, order)
        beat_id = writer.add_thread_beat(cursor, thread_id, order, (beat.get("kind") or "development").lower(), desc)
        add_evidence("beat", beat_id, quote)
        counts["beats"] += 1

    return counts


def _wipe_story_graph(cursor, story_id: str) -> None:
    cursor.execute("DELETE FROM kg_extraction_runs WHERE story_id = %s AND phase = 'graph'", (story_id,))
    # Beats, states, aliases, participants and appearance facts cascade from their parents.
    for table in ("kg_foreshadow_links", "kg_evidence", "kg_plot_threads", "kg_events",
                  "kg_relationships", "kg_entities"):
        cursor.execute(f"DELETE FROM {table} WHERE story_id = %s", (story_id,))


def _still_at(cursor, chapter_id: str, order: int) -> bool:
    """True if the chapter still has this number; holds it there until the transaction ends."""
    # The story first, as a story delete takes its locks: the graph inserts need it, and taking it after
    # the chapter deadlocks with one.
    cursor.execute("SELECT 1 FROM stories WHERE story_id = (SELECT story_id FROM chapters WHERE chapter_id = %s) "
                   "FOR KEY SHARE", (chapter_id,))
    cursor.execute("SELECT chapter_order FROM chapters WHERE chapter_id = %s FOR SHARE", (chapter_id,))
    row = cursor.fetchone()
    return row is not None and row[0] == order


def _extract_and_store(conn, client: genai.Client, story_id: str, chapter_id: str, order: int, title: str,
                       text: str, content_hash: str) -> Union[Dict[str, int], str, None]:
    """One chapter in one transaction. Returns None (and records the failure) if it failed, or
    STALE (and writes nothing) if the chapter is no longer where it was read."""
    run = (story_id, order, "graph", prompts.GRAPH_MODEL, prompts.PROMPT_VERSION)
    try:
        with conn.cursor() as cur:
            digest = build_digest(cur, story_id, order)
        conn.commit()  # no transaction held open across model calls
        data = extract_chapter(client, title, order, digest, text, story_id)
        if data is None:
            raise ValueError("empty or unparseable extraction output")
        with conn.cursor() as cur:
            if not _still_at(cur, chapter_id, order):
                conn.rollback()
                return STALE
            previous = writer.extracted_hash(cur, story_id, order, "graph")
            if previous and previous != content_hash:
                writer.delete_chapter_links(cur, story_id, order)
            writer.delete_chapter_rows(cur, story_id, order)
            counts = write_chapter_graph(cur, story_id, order, data, text)
            writer.mark_run(cur, *run, "succeeded", content_hash=content_hash)
        conn.commit()
        return counts
    except Exception as e:  # noqa: BLE001
        conn.rollback()
        with conn.cursor() as cur:
            writer.mark_run(cur, *run, "failed", str(e)[:500])
        conn.commit()
        logging.error(f"  ch{order} failed: {e}")
        return None


def extract_story(story_id: str, client: genai.Client, from_chapter: int = 0, rebuild: bool = False) -> Dict[str, Any]:
    conn = get_db_connection()
    totals = {**{key: 0 for key in _COUNT_KEYS}, "chapters": 0, "skipped": 0, "failed": 0, STALE: 0}
    try:
        with conn.cursor() as cur:
            if rebuild:
                _wipe_story_graph(cur, story_id)
                conn.commit()

            cur.execute(
                "SELECT chapter_id, chapter_order, title, aggregated_text, is_front_matter FROM chapters "
                "WHERE story_id = %s AND chapter_order >= %s ORDER BY chapter_order",
                (story_id, from_chapter),
            )
            chapters = cur.fetchall()

        for chapter_id, order, title, text, flagged in chapters:
            # Chapters loaded before the flag existed are all FALSE, so the detector still runs.
            if flagged or is_front_matter(title, text or "") or not (text or "").strip():
                with conn.cursor() as cur:
                    current = _still_at(cur, chapter_id, order)
                    if current:
                        writer.delete_chapter_rows(cur, story_id, order)
                        writer.delete_runs(cur, story_id, order, "graph")
                conn.commit()
                totals["skipped" if current else STALE] += 1
                continue
            title = title or f"Chapter {order}"
            content_hash = hashlib.sha256(f"{title}\0{text}".encode()).hexdigest()
            with conn.cursor() as cur:
                if not rebuild and writer.run_already_succeeded(
                        cur, story_id, order, "graph", prompts.PROMPT_VERSION, content_hash):
                    totals["skipped"] += 1
                    continue
            counts = _extract_and_store(conn, client, story_id, chapter_id, order, title, text, content_hash)
            if counts is None:
                totals["failed"] += 1
            elif counts == STALE:
                totals[STALE] += 1
                logging.warning(f"  ch{order} moved or was deleted during extraction; not written")
            else:
                for k in counts:
                    totals[k] += counts[k]
                totals["chapters"] += 1
                logging.info(f"  ch{order}: +{counts['entities']}e +{counts['relationships']}r "
                             f"+{counts['events']}ev +{counts['beats']}b "
                             f"({sum(v for k, v in counts.items() if k.startswith('dropped_'))} "
                             f"unsupported dropped) — {title}")
            time.sleep(CALL_DELAY)
        _relink(conn, story_id)
    finally:
        conn.close()
    return totals


def _relink(conn, story_id: str) -> int:
    """Identity across the series, in its own transaction; also repairs links of later volumes."""
    with conn.cursor() as cur:
        linked = series.relink_series(cur, story_id)["linked"]
    conn.commit()
    return linked


def relink_only(story_ids: List[str]) -> int:
    """--relink-series: no model calls."""
    conn = get_db_connection()
    try:
        return sum(_relink(conn, story_id) for story_id in story_ids)
    finally:
        conn.close()


def _ordered_stories() -> List[tuple]:
    conn = get_db_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT story_id, title FROM stories ORDER BY volume_number NULLS LAST, title")
            return cur.fetchall()
    finally:
        conn.close()


def _finish(all_totals, **result) -> None:
    """Emit the result line; exit 1 when chapters were attempted and every one failed."""
    failed = sum(t.get("failed", 0) for t in all_totals)
    if failed and not any(t.get("chapters", 0) for t in all_totals):
        emit_result(status="error", error=f"all {failed} attempted chapter(s) failed", **result)
        sys.exit(1)
    emit_result(**result)


def main():
    parser = argparse.ArgumentParser(description="Extract a chapter-versioned knowledge graph.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--story-id", type=str)
    group.add_argument("--all", action="store_true")
    parser.add_argument("--from-chapter", type=int, default=0)
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--relink-series", action="store_true",
                        help="only recompute cross-volume identity links (no model calls)")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    if args.verbose:
        logging.getLogger().setLevel(logging.DEBUG)
    if args.relink_series:
        story_ids = [str(sid) for sid, _ in _ordered_stories()] if args.all else [args.story_id]
        emit_result(story_id=args.story_id, linked=relink_only(story_ids))
        return
    if not GEMINI_API_KEY:
        logging.error("GEMINI_API_KEY not set — cannot extract graph.")
        sys.exit(1)

    client = genai.Client(api_key=GEMINI_API_KEY)

    if args.all:
        stories = _ordered_stories()
        results = {}
        for sid, title in stories:
            logging.info(f"=== Graph extraction: {title} ({sid}) ===")
            results[str(sid)] = extract_story(str(sid), client, args.from_chapter, args.rebuild)
        _finish(results.values(), stories=results)
    else:
        totals = extract_story(args.story_id, client, args.from_chapter, args.rebuild)
        logging.info(f"Done: {totals}")
        _finish([totals], story_id=args.story_id, **totals)


if __name__ == "__main__":
    main()
