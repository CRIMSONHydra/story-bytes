"""Database writes for graph + foreshadowing extraction (psycopg2).

Transactions are managed by the caller, one per chapter (extract_graph.py) — a crash mid-book
leaves already-committed chapters intact and the run is resumable via kg_extraction_runs.
"""

from typing import Any, Dict, List, Optional, Tuple

from .merge import EntityIndex, is_antonym

VALID_ENTITY_TYPES = {"character", "faction", "location", "item", "concept"}
VALID_BEAT_KINDS = {"setup", "development", "foreshadowing", "payoff", "resolution"}
# Links written by an earlier prompt version never had their setup summary checked for leaks.
GUARDED_LINKS_SINCE = 2


def entity_type_of(raw: Optional[str]) -> str:
    return raw if isinstance(raw, str) and raw in VALID_ENTITY_TYPES else "character"


def load_entity_index(
        cursor, story_id: str, chapter_order: int) -> Tuple[EntityIndex, Dict[Tuple[str, str], str]]:
    """Build an EntityIndex from what is known by `chapter_order`, plus a map
    (entity_type, canonical_name) -> entity_id for FK wiring."""
    index = EntityIndex()
    name_to_id: Dict[Tuple[str, str], str] = {}
    cursor.execute(
        """SELECT entity_id, entity_type, canonical_name FROM kg_entities
           WHERE story_id = %s AND first_chapter_order <= %s""",
        (story_id, chapter_order),
    )
    rows = cursor.fetchall()
    for entity_id, entity_type, canonical in rows:
        name_to_id[(entity_type, canonical)] = str(entity_id)
    # Attach aliases.
    if rows:
        cursor.execute(
            """SELECT e.canonical_name, a.alias
               FROM kg_entities e JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
               WHERE e.story_id = %s AND e.first_chapter_order <= %s AND a.first_chapter_order <= %s""",
            (story_id, chapter_order, chapter_order),
        )
        alias_map: Dict[str, List[str]] = {}
        for canonical, alias in cursor.fetchall():
            alias_map.setdefault(canonical, []).append(alias)
        for _, canonical in name_to_id:
            index.add(canonical, alias_map.get(canonical, []))
    return index, name_to_id


def upsert_entity(
    cursor,
    story_id: str,
    canonical_name: str,
    entity_type: str,
    description: Optional[str],
    chapter_order: int,
) -> str:
    """Insert or fetch an entity; keep the earliest first_chapter_order. Returns entity_id.

    Moving an entity earlier replaces its description: the old one came from a later chapter.
    """
    entity_type = entity_type_of(entity_type)
    cursor.execute(
        """
        INSERT INTO kg_entities (story_id, entity_type, canonical_name, description, first_chapter_order)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (story_id, entity_type, canonical_name) DO UPDATE
          SET first_chapter_order = LEAST(kg_entities.first_chapter_order, EXCLUDED.first_chapter_order),
              description = CASE
                  WHEN EXCLUDED.first_chapter_order < kg_entities.first_chapter_order THEN EXCLUDED.description
                  ELSE COALESCE(kg_entities.description, EXCLUDED.description) END,
              updated_at = NOW()
        RETURNING entity_id
        """,
        (story_id, entity_type, canonical_name, description, chapter_order),
    )
    return str(cursor.fetchone()[0])


def add_aliases(cursor, entity_id: str, aliases: List[str], chapter_order: int) -> None:
    for alias in aliases:
        alias = (alias or "").strip()
        if not alias:
            continue
        cursor.execute(
            """
            INSERT INTO kg_entity_aliases (entity_id, alias, first_chapter_order)
            VALUES (%s, %s, %s)
            ON CONFLICT (entity_id, alias) DO UPDATE
              SET first_chapter_order = LEAST(kg_entity_aliases.first_chapter_order, EXCLUDED.first_chapter_order)
            """,
            (entity_id, alias, chapter_order),
        )


def add_state(cursor, entity_id: str, chapter_order: int, description: str, status: Optional[str]) -> str:
    cursor.execute(
        """
        INSERT INTO kg_entity_states (entity_id, chapter_order, description, status)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (entity_id, chapter_order) DO UPDATE
          SET description = EXCLUDED.description, status = EXCLUDED.status
        RETURNING state_id
        """,
        (entity_id, chapter_order, description, status),
    )
    return str(cursor.fetchone()[0])


def add_evidence(cursor, story_id: str, subject_type: str, subject_id: str, chapter_order: int,
                 block_id: Optional[str], quote: str) -> None:
    cursor.execute(
        """INSERT INTO kg_evidence (subject_type, subject_id, story_id, chapter_order, block_id, quote)
           VALUES (%s, %s, %s, %s, %s, %s)""",
        (subject_type, subject_id, story_id, chapter_order, block_id, quote),
    )


def chapter_blocks(cursor, story_id: str, chapter_order: int) -> List[Tuple[str, str]]:
    cursor.execute(
        """SELECT b.block_id, b.text_content FROM chapter_blocks b
           JOIN chapters c ON c.chapter_id = b.chapter_id
           WHERE c.story_id = %s AND c.chapter_order = %s AND b.text_content IS NOT NULL
           ORDER BY b.block_index""",
        (story_id, chapter_order),
    )
    return [(str(r[0]), r[1]) for r in cursor.fetchall()]


def add_relationship(
    cursor,
    story_id: str,
    source_id: str,
    target_id: str,
    rel_type: str,
    description: Optional[str],
    change: str,
    chapter_order: int,
) -> List[str]:
    """Insert / update a temporal edge. 'ended' or an antonym of an open edge closes the old one.
    Returns the ids of the edges this statement is about (for evidence); empty if there is none."""
    if source_id == target_id:
        return []
    # Find an open edge between the same ordered pair.
    cursor.execute(
        """SELECT rel_id, rel_type FROM kg_relationships
           WHERE story_id = %s AND source_entity_id = %s AND target_entity_id = %s
             AND valid_to_chapter IS NULL AND valid_from_chapter <= %s""",
        (story_id, source_id, target_id, chapter_order),
    )
    open_edges = cursor.fetchall()

    if change == "ended":
        for rel_id, _ in open_edges:
            cursor.execute(
                "UPDATE kg_relationships SET valid_to_chapter = %s WHERE rel_id = %s",
                (chapter_order, rel_id),
            )
        return [str(rel_id) for rel_id, _ in open_edges]

    if change == "unchanged":
        # Nothing structural to add; keep the existing edge (evidence handled elsewhere).
        if open_edges:
            return [str(rel_id) for rel_id, _ in open_edges]

    # change == "new" (or unchanged with no existing edge): close any contradictory open edge, then insert.
    for rel_id, existing_type in open_edges:
        if existing_type == rel_type:
            return [str(rel_id)]  # identical open edge already exists
        if is_antonym(existing_type, rel_type):
            cursor.execute(
                "UPDATE kg_relationships SET valid_to_chapter = %s WHERE rel_id = %s",
                (chapter_order, rel_id),
            )
    # A re-extracted earlier chapter supersedes the same edge first recorded later.
    cursor.execute(
        """DELETE FROM kg_relationships
           WHERE story_id = %s AND source_entity_id = %s AND target_entity_id = %s AND rel_type = %s
             AND valid_to_chapter IS NULL AND valid_from_chapter > %s""",
        (story_id, source_id, target_id, rel_type, chapter_order),
    )
    cursor.execute(
        """
        INSERT INTO kg_relationships
          (story_id, source_entity_id, target_entity_id, rel_type, description, valid_from_chapter)
        VALUES (%s, %s, %s, %s, %s, %s) RETURNING rel_id
        """,
        (story_id, source_id, target_id, rel_type, description, chapter_order),
    )
    return [str(cursor.fetchone()[0])]


def add_event(
    cursor,
    story_id: str,
    chapter_order: int,
    title: str,
    event_type: Optional[str],
    description: Optional[str],
    participant_ids: List[str],
) -> str:
    cursor.execute(
        """
        INSERT INTO kg_events (story_id, chapter_order, title, event_type, description)
        VALUES (%s, %s, %s, %s, %s) RETURNING event_id
        """,
        (story_id, chapter_order, title, event_type, description),
    )
    event_id = cursor.fetchone()[0]
    for pid in participant_ids:
        cursor.execute(
            """INSERT INTO kg_event_participants (event_id, entity_id, role)
               VALUES (%s, %s, 'participant') ON CONFLICT DO NOTHING""",
            (event_id, pid),
        )
    return str(event_id)


def upsert_thread(cursor, story_id: str, name: str, chapter_order: int) -> str:
    cursor.execute(
        """
        INSERT INTO kg_plot_threads (story_id, name, first_chapter_order)
        VALUES (%s, %s, %s)
        ON CONFLICT (story_id, name) DO UPDATE
          SET first_chapter_order = LEAST(kg_plot_threads.first_chapter_order, EXCLUDED.first_chapter_order)
        RETURNING thread_id
        """,
        (story_id, name, chapter_order),
    )
    return str(cursor.fetchone()[0])


def add_thread_beat(cursor, thread_id: str, chapter_order: int, beat_kind: str, description: str) -> str:
    if beat_kind not in VALID_BEAT_KINDS:
        beat_kind = "development"
    cursor.execute(
        """
        INSERT INTO kg_thread_beats (thread_id, chapter_order, beat_kind, description)
        VALUES (%s, %s, %s, %s) RETURNING beat_id
        """,
        (thread_id, chapter_order, beat_kind, description),
    )
    return str(cursor.fetchone()[0])


# ---------------------------------------------------------------------------
# Re-extraction: remove what one chapter contributed
# ---------------------------------------------------------------------------

_STORY_ENTITIES = "(SELECT entity_id FROM kg_entities WHERE story_id = %(story)s)"
# Entities the deletes below remove outright (nothing later establishes them).
_REMOVED_ENTITIES = """(SELECT e.entity_id FROM kg_entities e
    WHERE e.story_id = %(story)s AND e.first_chapter_order = %(order)s AND NOT EXISTS (
        SELECT 1 FROM kg_evidence v WHERE v.story_id = %(story)s AND v.subject_type = 'entity'
          AND v.subject_id = e.entity_id AND v.chapter_order > %(order)s))"""

# Later chapters whose facts these deletes take with them (a relationship's ending, or anything that
# cascades from a removed entity): their runs are reopened so the next extraction replays them.
_REOPEN_DEPENDENTS = f"""
    UPDATE kg_extraction_runs SET status = 'pending'
    WHERE story_id = %(story)s AND phase = 'graph' AND status = 'succeeded' AND chapter_order > %(order)s
      AND chapter_order IN (
        SELECT valid_to_chapter FROM kg_relationships
        WHERE story_id = %(story)s AND valid_from_chapter = %(order)s
        UNION SELECT unnest(ARRAY[valid_from_chapter, valid_to_chapter]) FROM kg_relationships
        WHERE source_entity_id IN {_REMOVED_ENTITIES} OR target_entity_id IN {_REMOVED_ENTITIES}
        UNION SELECT ev.chapter_order FROM kg_events ev JOIN kg_event_participants p USING (event_id)
        WHERE p.entity_id IN {_REMOVED_ENTITIES}
        UNION SELECT chapter_order FROM kg_entity_states WHERE entity_id IN {_REMOVED_ENTITIES}
        UNION SELECT first_chapter_order FROM kg_entity_aliases WHERE entity_id IN {_REMOVED_ENTITIES}
        -- An alias is stored only where first seen: replay the next chapter that writes it.
        UNION SELECT MIN(v.chapter_order) FROM kg_entity_aliases a
        JOIN kg_entities e ON e.entity_id = a.entity_id AND e.story_id = %(story)s
        JOIN kg_evidence v ON v.subject_type = 'entity' AND v.subject_id = a.entity_id
          AND v.chapter_order > %(order)s
        JOIN chapters c ON c.story_id = %(story)s AND c.chapter_order = v.chapter_order
        WHERE a.first_chapter_order = %(order)s AND strpos(lower(c.aggregated_text), lower(a.alias)) > 0
          AND NOT EXISTS (
            SELECT 1 FROM chapters own WHERE own.story_id = %(story)s AND own.chapter_order = %(order)s
              AND NOT own.is_front_matter AND strpos(lower(own.aggregated_text), lower(a.alias)) > 0)
        GROUP BY a.alias_id)
"""

_DELETE_CHAPTER = (
    _REOPEN_DEPENDENTS,
    "DELETE FROM kg_evidence WHERE story_id = %(story)s AND chapter_order = %(order)s",
    f"DELETE FROM kg_entity_states WHERE chapter_order = %(order)s AND entity_id IN {_STORY_ENTITIES}",
    f"DELETE FROM entity_appearance_facts WHERE chapter_order = %(order)s AND entity_id IN {_STORY_ENTITIES}",
    f"DELETE FROM kg_entity_aliases WHERE first_chapter_order = %(order)s AND entity_id IN {_STORY_ENTITIES}",
    "DELETE FROM kg_relationships WHERE story_id = %(story)s AND valid_from_chapter = %(order)s",
    "UPDATE kg_relationships SET valid_to_chapter = NULL "
    "WHERE story_id = %(story)s AND valid_to_chapter = %(order)s",
    "DELETE FROM kg_events WHERE story_id = %(story)s AND chapter_order = %(order)s",
    "DELETE FROM kg_thread_beats WHERE chapter_order = %(order)s AND thread_id IN "
    "(SELECT thread_id FROM kg_plot_threads WHERE story_id = %(story)s)",
    # An entity or thread that later chapters also established moves there; otherwise it goes.
    """UPDATE kg_entities e SET first_chapter_order = later.first_order, description = NULL
       FROM (SELECT subject_id, MIN(chapter_order) AS first_order FROM kg_evidence
             WHERE story_id = %(story)s AND subject_type = 'entity' AND chapter_order > %(order)s
             GROUP BY subject_id) later
       WHERE e.entity_id = later.subject_id AND e.first_chapter_order = %(order)s""",
    "DELETE FROM kg_entities WHERE story_id = %(story)s AND first_chapter_order = %(order)s",
    """UPDATE kg_plot_threads t SET first_chapter_order = later.first_order
       FROM (SELECT thread_id, MIN(chapter_order) AS first_order FROM kg_thread_beats GROUP BY thread_id) later
       WHERE t.thread_id = later.thread_id AND t.story_id = %(story)s AND t.first_chapter_order = %(order)s""",
    "DELETE FROM kg_plot_threads WHERE story_id = %(story)s AND first_chapter_order = %(order)s",
)


def delete_chapter_rows(cursor, story_id: str, chapter_order: int) -> None:
    for statement in _DELETE_CHAPTER:
        cursor.execute(statement, {"story": story_id, "order": chapter_order})


def delete_chapter_links(cursor, story_id: str, chapter_order: int) -> None:
    cursor.execute(
        """DELETE FROM kg_foreshadow_links
           WHERE story_id = %s AND (setup_chapter_order = %s OR payoff_chapter_order = %s)""",
        (story_id, chapter_order, chapter_order),
    )


def delete_removed_chapters(cursor, story_id: str, chapter_orders: List[int]) -> None:
    """Graph rows of chapters that no longer exist (the loader clears their runs and links)."""
    # Ascending, so an entity moved on to a later removed chapter is handled again there.
    for order in sorted(chapter_orders):
        delete_chapter_rows(cursor, story_id, order)


# ---------------------------------------------------------------------------
# Extraction-run bookkeeping (idempotency / resume)
# ---------------------------------------------------------------------------

def run_already_succeeded(cursor, story_id: str, chapter_order: int, phase: str, prompt_version: int,
                          content_hash: str) -> bool:
    cursor.execute(
        """SELECT 1 FROM kg_extraction_runs
           WHERE story_id = %s AND chapter_order = %s AND phase = %s AND prompt_version = %s
             AND content_hash = %s AND status = 'succeeded'""",
        (story_id, chapter_order, phase, prompt_version, content_hash),
    )
    return cursor.fetchone() is not None


def extracted_hash(cursor, story_id: str, chapter_order: int, phase: str) -> Optional[str]:
    """Content hash of the text the chapter's current rows came from, if recorded."""
    cursor.execute(
        """SELECT content_hash FROM kg_extraction_runs
           WHERE story_id = %s AND chapter_order = %s AND phase = %s AND content_hash IS NOT NULL
           ORDER BY prompt_version DESC LIMIT 1""",
        (story_id, chapter_order, phase),
    )
    row = cursor.fetchone()
    return row[0] if row else None


def delete_runs(cursor, story_id: str, chapter_order: int, phase: str) -> None:
    cursor.execute(
        "DELETE FROM kg_extraction_runs WHERE story_id = %s AND chapter_order = %s AND phase = %s",
        (story_id, chapter_order, phase),
    )


def mark_run(cursor, story_id: str, chapter_order: int, phase: str, model: str, prompt_version: int,
             status: str, error: Optional[str] = None, content_hash: Optional[str] = None) -> None:
    """`content_hash` is passed on success only, so a failure keeps the hash of the rows still stored."""
    cursor.execute(
        """
        INSERT INTO kg_extraction_runs
          (story_id, chapter_order, phase, model, prompt_version, status, error, content_hash, finished_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s,
                CASE WHEN %s IN ('succeeded','failed') THEN NOW() ELSE NULL END)
        ON CONFLICT (story_id, chapter_order, phase, prompt_version) DO UPDATE
          SET status = EXCLUDED.status, error = EXCLUDED.error, model = EXCLUDED.model,
              content_hash = COALESCE(EXCLUDED.content_hash, kg_extraction_runs.content_hash),
              finished_at = EXCLUDED.finished_at
        """,
        (story_id, chapter_order, phase, model, prompt_version, status, error, content_hash, status),
    )


# ---------------------------------------------------------------------------
# Foreshadowing links
# ---------------------------------------------------------------------------

def load_thread_beats(cursor, story_id: str) -> List[Dict[str, Any]]:
    cursor.execute(
        """
        SELECT t.name, b.chapter_order, b.beat_kind, b.description
        FROM kg_thread_beats b
        JOIN kg_plot_threads t ON t.thread_id = b.thread_id
        WHERE t.story_id = %s
        ORDER BY b.chapter_order, t.name
        """,
        (story_id,),
    )
    return [
        {"thread": r[0], "chapter_order": r[1], "beat_kind": r[2], "description": r[3]}
        for r in cursor.fetchall()
    ]


def clear_foreshadow_links(cursor, story_id: str) -> None:
    """Every prompt version: readers are served all of a story's links."""
    cursor.execute("DELETE FROM kg_foreshadow_links WHERE story_id = %s", (story_id,))


def delete_unguarded_links(cursor, story_id: str) -> None:
    cursor.execute(
        "DELETE FROM kg_foreshadow_links WHERE story_id = %s AND prompt_version < %s",
        (story_id, GUARDED_LINKS_SINCE),
    )


def find_thread_id(cursor, story_id: str, thread_name: Optional[str]) -> Optional[str]:
    if not thread_name:
        return None
    cursor.execute(
        "SELECT thread_id FROM kg_plot_threads WHERE story_id = %s AND name = %s",
        (story_id, thread_name),
    )
    row = cursor.fetchone()
    return str(row[0]) if row else None


def insert_foreshadow_link(cursor, story_id: str, link: Dict[str, Any]) -> None:
    cursor.execute(
        """
        INSERT INTO kg_foreshadow_links
          (story_id, thread_id, setup_chapter_order, payoff_chapter_order,
           setup_summary, emphasis_hint, payoff_summary, significance, confidence,
           extraction_model, guard_status, prompt_version)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (
            story_id,
            link.get("thread_id"),
            link["setup_chapter_order"],
            link["payoff_chapter_order"],
            link["setup_summary"],
            link["emphasis_hint"],
            link["payoff_summary"],
            link.get("significance", "notable"),
            link.get("confidence"),
            link["extraction_model"],
            link.get("guard_status", "clean"),
            link.get("prompt_version", 1),
        ),
    )
