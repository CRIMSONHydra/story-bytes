"""Cross-volume identity: which entity rows of a series are the same character.

Each volume keeps its own entity rows. A volume N row whose name uniquely matches an identity built
from strictly earlier volumes gets a `same_as` link and `series_root_id`, the earliest row in the
chain. Only names known where the entity first appears are matched: a later alias is an identity
reveal, and merging on it would tell a reader before the story does. So a returning character who is
introduced by a description and named later in volume N stays unlinked, which errs safe. Unnumbered
volumes are never linked. A series is one account's: another library's volumes of the same name are
not part of it. Links are derived data, recomputed for the whole series each time, without model calls.
"""

from collections import defaultdict
from itertools import groupby
from typing import Dict, List, NamedTuple, Optional, Set

from .merge import is_full_name, match_identity

EXACT_CONFIDENCE = 1.0
TOKEN_CONFIDENCE = 0.8


class _Entity(NamedTuple):
    entity_id: str
    volume: int
    entity_type: str
    canonical: str
    opening_aliases: List[str]
    names: List[str]


class _Claim(NamedTuple):
    entity: _Entity
    root: str
    exact: bool


def _series_story_ids(cursor, story_id: str) -> List[str]:
    cursor.execute(
        """SELECT story_id::text FROM stories
           WHERE series_title = (SELECT series_title FROM stories WHERE story_id = %s)
             AND account_id = (SELECT account_id FROM stories WHERE story_id = %s)""",
        (story_id, story_id),
    )
    return [row[0] for row in cursor.fetchall()]


def _lock_series(cursor, story_id: str, titles: List[str]) -> None:
    """Hold series of the story's account until the transaction ends; the backend takes the same locks
    when a series or volume number changes (services/seriesLinks.ts). Ordered, so two callers cannot
    deadlock: the account's own series lock comes first, because a relink following a moved story asks for
    a second title while holding the first."""
    cursor.execute("SELECT pg_advisory_xact_lock(hashtext('series:' || account_id::text)::bigint) "
                   "FROM stories WHERE story_id = %s", (story_id,))
    cursor.execute(
        """SELECT pg_advisory_xact_lock(key)
           FROM (SELECT DISTINCT hashtext(s.account_id::text || ':' || t)::bigint AS key
                 FROM stories s, unnest(%s::text[]) AS t WHERE s.story_id = %s ORDER BY key) AS keys""",
        (titles, story_id),
    )


def _lock_series_of(cursor, story_id: str) -> None:
    """Lock the story's series, following it if it is moved while we wait."""
    locked = None
    while True:
        cursor.execute("SELECT series_title FROM stories WHERE story_id = %s", (story_id,))
        row = cursor.fetchone()
        title = row[0] if row else None
        if title is None or title == locked:
            return
        _lock_series(cursor, story_id, [title])
        locked = title


def _clear_links(cursor, story_ids: List[str]) -> None:
    members = "(SELECT entity_id FROM kg_entities WHERE story_id = ANY(%(stories)s::uuid[]))"
    cursor.execute(f"DELETE FROM kg_entity_links WHERE entity_a IN {members} OR entity_b IN {members}",
                   {"stories": story_ids})
    cursor.execute("UPDATE kg_entities SET series_root_id = NULL "
                   "WHERE story_id = ANY(%(stories)s::uuid[]) AND series_root_id IS NOT NULL",
                   {"stories": story_ids})


def clear_series_links(cursor, story_id: str, series_titles: List[Optional[str]]) -> None:
    """Drop the links of a story and of the series it left and joined, until the next relink: after a
    change of reading order, what justified a link may be a later reveal."""
    _lock_series(cursor, story_id, [title for title in series_titles if title is not None])
    cursor.execute(
        """SELECT story_id::text FROM stories
           WHERE story_id = %s
              OR (series_title = ANY(%s) AND account_id = (SELECT account_id FROM stories WHERE story_id = %s))""",
        (story_id, [title for title in series_titles if title is not None], story_id))
    _clear_links(cursor, [row[0] for row in cursor.fetchall()])


def _numbered_entities(cursor, story_ids: List[str]) -> List[_Entity]:
    """Entities of the numbered volumes, in reading order."""
    cursor.execute(
        """SELECT e.entity_id::text, s.volume_number, e.entity_type, e.canonical_name,
                  COALESCE(array_agg(a.alias) FILTER (WHERE a.first_chapter_order <= e.first_chapter_order), '{}'),
                  COALESCE(array_agg(a.alias) FILTER (WHERE a.alias IS NOT NULL), '{}')
           FROM kg_entities e
           JOIN stories s ON s.story_id = e.story_id
           LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
           WHERE e.story_id = ANY(%s::uuid[]) AND s.volume_number IS NOT NULL
           GROUP BY e.entity_id, s.volume_number
           ORDER BY s.volume_number, e.first_chapter_order, e.canonical_name""",
        (story_ids,),
    )
    return [_Entity(*row) for row in cursor.fetchall()]


def _claim(entity: _Entity, identities: Dict[str, Set[str]]) -> Optional[_Claim]:
    """The canonical name decides; the aliases it appeared with only when it is unknown."""
    root, exact = match_identity(entity.canonical, identities)
    if root is None:
        # An ambiguous canonical name stays unlinked: no alias may override it.
        if any(match_identity(entity.canonical, {key: names})[0] for key, names in identities.items()):
            return None
        # An alias counts only as a full name: "Miss Greyrat" names a family, not which person.
        matches = [match_identity(alias, identities) for alias in entity.opening_aliases]
        roots = {
            key for alias, (key, full_name) in zip(entity.opening_aliases, matches)
            if key is not None and full_name and is_full_name(alias, identities[key])
        }
        if len(roots) != 1:
            return None
        root, exact = roots.pop(), False
    return _Claim(entity, root, exact)


def _unambiguous(claims: List[_Claim]) -> List[_Claim]:
    """Within one volume, full-name claims on a root beat partial ones; several partial ones are a
    guess between different people, so none of them stands."""
    by_root: Dict[str, List[_Claim]] = defaultdict(list)
    for claim in claims:
        by_root[claim.root].append(claim)
    kept: List[_Claim] = []
    for group in by_root.values():
        exact = [claim for claim in group if claim.exact]
        kept.extend(exact or (group if len(group) == 1 else []))
    return kept


def _write_link(cursor, claim: _Claim) -> None:
    a, b = sorted((claim.root, claim.entity.entity_id))
    cursor.execute(
        """INSERT INTO kg_entity_links (entity_a, entity_b, link_type, confidence)
           VALUES (%s, %s, 'same_as', %s)""",
        (a, b, EXACT_CONFIDENCE if claim.exact else TOKEN_CONFIDENCE),
    )
    cursor.execute("UPDATE kg_entities SET series_root_id = %s WHERE entity_id = %s",
                   (claim.root, claim.entity.entity_id))


def relink_series(cursor, story_id: str) -> Dict[str, int]:
    """Recompute every identity link of the story's series. The caller commits."""
    _lock_series_of(cursor, story_id)
    story_ids = _series_story_ids(cursor, story_id)
    linked = 0
    if story_ids:
        _clear_links(cursor, story_ids)
        # (entity_type, root) -> names, per type: a place and a person can share a name.
        identities: Dict[str, Dict[str, Set[str]]] = defaultdict(dict)
        for _, volume in groupby(_numbered_entities(cursor, story_ids), key=lambda e: e.volume):
            entities = list(volume)
            claims = _unambiguous([c for c in (_claim(e, identities[e.entity_type]) for e in entities) if c])
            roots = {claim.entity.entity_id: claim.root for claim in claims}
            for claim in claims:
                _write_link(cursor, claim)
                linked += 1
            for entity in entities:
                root = roots.get(entity.entity_id, entity.entity_id)
                identities[entity.entity_type].setdefault(root, set()).update([entity.canonical, *entity.names])
    return {"linked": linked}
