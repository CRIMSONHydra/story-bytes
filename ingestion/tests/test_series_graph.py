"""Cross-volume identity: the matching rules, and relinking against a real Postgres."""

from unittest.mock import MagicMock

import pytest

from ingestion.graph import extract_graph as graph
from ingestion.graph import series
from ingestion.graph.merge import match_identity


class TestMatchIdentity:
    def test_exact_name_or_alias(self):
        known = {"p": ["Paul Greyrat", "Dad"], "z": ["Zenith"]}
        assert match_identity("paul greyrat", known) == ("p", True)
        assert match_identity("Dad", known) == ("p", True)

    def test_single_token_needs_exactly_one_owner(self):
        assert match_identity("Paul", {"p": ["Paul Greyrat"]}) == ("p", False)
        assert match_identity("Greyrat", {"p": ["Paul Greyrat"], "r": ["Rudeus Greyrat"]}) == (None, False)

    def test_ambiguous_exact_name_does_not_link(self):
        assert match_identity("John", {"a": ["John"], "b": ["John"]}) == (None, False)

    def test_full_name_matches_only_an_identity_known_by_that_given_name(self):
        assert match_identity("Paul Greyrat", {"p": ["Paul"]}) == ("p", False)
        assert match_identity("Paul Smith", {"p": ["Paul Greyrat", "Paul"]}) == (None, False)

    def test_surname_alone_never_merges_a_full_name(self):
        assert match_identity("Lilia Greyrat", {"p": ["Paul Greyrat"]}) == (None, False)

    @pytest.mark.parametrize("name", ["Miss Greyrat", "Mr. Greyrat", "Lord Greyrat", "The Lord Greyrat"])
    def test_a_title_and_one_name_never_links(self, name):
        assert match_identity(name, {"p": ["Paul Greyrat", "Lord Greyrat"]}) == (None, False)

    def test_an_honorific_is_part_of_the_name(self):
        assert match_identity("Lord Paul Greyrat", {"p": ["Paul Greyrat"]}) == (None, False)

    def test_a_titled_name_alone_cannot_select_an_identity(self):
        assert match_identity("Greyrat", {"p": ["Lord Greyrat"]}) == (None, False)
        assert match_identity("Greyrat", {"p": ["Paul Greyrat"], "l": ["Lord Greyrat"]}) == (None, False)

    def test_case_space_and_quotes_are_ignored(self):
        assert match_identity("  KA\u2019EL  Dun ", {"k": ["Ka'el Dun"]}) == ("k", True)

    def test_empty(self):
        assert match_identity("", {"p": ["Paul"]}) == (None, False)
        assert match_identity("Paul", {}) == (None, False)


def _volume(pg, number, series_title="Saga"):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title, series_title, volume_number) VALUES (%s, %s, %s) "
                    "RETURNING story_id", (f"Vol {number}", series_title, number))
        return str(cur.fetchone()[0])


def _entity(pg, story, name, aliases=(), first=1, kind="character"):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO kg_entities (story_id, entity_type, canonical_name, first_chapter_order) "
                    "VALUES (%s, %s, %s, %s) RETURNING entity_id", (story, kind, name, first))
        entity = str(cur.fetchone()[0])
        for alias, order in aliases:
            cur.execute("INSERT INTO kg_entity_aliases (entity_id, alias, first_chapter_order) VALUES (%s, %s, %s)",
                        (entity, alias, order))
    return entity


def _relink(pg, story):
    with pg, pg.cursor() as cur:
        return series.relink_series(cur, story)


def _root(pg, entity):
    with pg, pg.cursor() as cur:
        cur.execute("SELECT series_root_id::text FROM kg_entities WHERE entity_id = %s", (entity,))
        return cur.fetchone()[0]


def _links(pg):
    with pg, pg.cursor() as cur:
        cur.execute("SELECT entity_a::text, entity_b::text FROM kg_entity_links")
        return {frozenset(row) for row in cur.fetchall()}


class TestRelinkSeries:
    def test_chain_links_every_volume_to_the_earliest(self, pg):
        v1, v2, v3 = _volume(pg, 1), _volume(pg, 2), _volume(pg, 3)
        one = _entity(pg, v1, "Paul Greyrat")
        two = _entity(pg, v2, "Paul")
        three = _entity(pg, v3, "Paul Greyrat")
        _relink(pg, v3)
        assert [_root(pg, e) for e in (one, two, three)] == [None, one, one]
        assert _links(pg) == {frozenset((one, two)), frozenset((one, three))}

    def test_is_idempotent(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        one, two = _entity(pg, v1, "Aria"), _entity(pg, v2, "Aria")
        _relink(pg, v1)
        assert _relink(pg, v1) == {"linked": 1}
        assert _root(pg, two) == one and len(_links(pg)) == 1

    def test_ambiguous_name_does_not_link(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul Greyrat")
        _entity(pg, v1, "Paul Smith")
        two = _entity(pg, v2, "Paul")
        _relink(pg, v2)
        assert _root(pg, two) is None and _links(pg) == set()

    def test_type_must_match(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Eris", kind="location")
        two = _entity(pg, v2, "Eris")
        _relink(pg, v2)
        assert _root(pg, two) is None

    def test_unnumbered_and_other_series_are_never_linked(self, pg):
        v1, none, other = _volume(pg, 1), _volume(pg, None), _volume(pg, 2, "Other")
        _entity(pg, v1, "Aria")
        loose, foreign = _entity(pg, none, "Aria"), _entity(pg, other, "Aria")
        _relink(pg, v1)
        _relink(pg, other)
        assert _root(pg, loose) is None and _root(pg, foreign) is None and _links(pg) == set()

    def test_standalone_story_is_a_no_op(self, pg):
        story = _volume(pg, 1, None)
        _entity(pg, story, "Aria")
        assert _relink(pg, story) == {"linked": 0}

    def test_a_later_alias_never_creates_a_link(self, pg):
        """An identity revealed mid-volume would otherwise merge the two before the reveal."""
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul")
        masked = _entity(pg, v2, "Masked Man", aliases=[("Paul", 5)])
        _relink(pg, v2)
        assert _root(pg, masked) is None

    def test_alias_given_with_the_first_appearance_links(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        one = _entity(pg, v1, "Ruijerd")
        two = _entity(pg, v2, "The Demon", aliases=[("Ruijerd", 1)])
        _relink(pg, v2)
        assert _root(pg, two) == one

    @pytest.mark.parametrize("name, alias", [
        ("Aisha Greyrat", "Miss Greyrat"),
        ("Lilia Greyrat", "Greyrat"),
        ("Paul Smith", "Paul"),
    ])
    def test_an_alias_links_only_on_a_full_name(self, pg, name, alias):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul Greyrat")
        other = _entity(pg, v2, name, aliases=[(alias, 1)])
        _relink(pg, v2)
        assert _root(pg, other) is None and _links(pg) == set()

    def test_a_short_alias_the_identity_also_goes_by_is_not_a_full_name(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul Greyrat", aliases=[("Paul", 1)])
        other = _entity(pg, v2, "Paul Smith", aliases=[("Paul", 1)])
        _relink(pg, v2)
        assert _root(pg, other) is None and _links(pg) == set()

    @pytest.mark.parametrize("canonical, aliases", [
        ("Aisha Greyrat", [("Miss Greyrat", 1)]),
        ("Miss Greyrat", []),
        ("Lord Greyrat", []),
    ])
    def test_titles_never_merge_family_members(self, pg, canonical, aliases):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul Greyrat", aliases=[("Lord Greyrat", 1)])
        other = _entity(pg, v2, canonical, aliases=aliases)
        _relink(pg, v2)
        assert _root(pg, other) is None and _links(pg) == set()

    def test_two_token_claims_on_one_person_link_neither(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        _entity(pg, v1, "Paul Greyrat")
        claims = [_entity(pg, v2, "Paul"), _entity(pg, v2, "Greyrat")]
        _relink(pg, v2)
        assert [_root(pg, e) for e in claims] == [None, None]

    def test_exact_claim_beats_a_token_claim(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        one = _entity(pg, v1, "Paul Greyrat")
        exact, token = _entity(pg, v2, "Paul Greyrat"), _entity(pg, v2, "Greyrat")
        _relink(pg, v2)
        assert _root(pg, exact) == one and _root(pg, token) is None

    def test_renumbered_volumes_are_relinked(self, pg):
        v1, v2 = _volume(pg, 1), _volume(pg, 2)
        one, two = _entity(pg, v1, "Aria"), _entity(pg, v2, "Aria")
        _relink(pg, v1)
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE stories SET volume_number = 3 WHERE story_id = %s", (v1,))
        _relink(pg, v1)
        assert _root(pg, one) == two and _root(pg, two) is None and len(_links(pg)) == 1


def test_extraction_links_the_volume_to_prior_volumes(pg, monkeypatch):
    monkeypatch.setattr(graph, "CALL_DELAY", 0)
    v1, v2 = _volume(pg, 1), _volume(pg, 2)
    one = _entity(pg, v1, "Paul Greyrat")
    text = "Paul opened the door."
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text) "
                    "VALUES (%s, 1, 'Chapter 1', %s)", (v2, text))
    monkeypatch.setattr(graph, "generate_json", lambda *_a, **_k: {
        "entities": [{"name": "Paul", "type": "character", "evidence_quote": text}]})
    graph.extract_story(v2, MagicMock())
    with pg, pg.cursor() as cur:
        cur.execute("SELECT series_root_id::text FROM kg_entities WHERE story_id = %s", (v2,))
        assert cur.fetchall() == [(one,)]


def test_relink_flag_needs_no_api_key(pg, monkeypatch, capsys):
    v1, v2 = _volume(pg, 1), _volume(pg, 2)
    _entity(pg, v1, "Aria")
    two = _entity(pg, v2, "Aria")
    monkeypatch.setattr(graph, "GEMINI_API_KEY", None)
    monkeypatch.setattr("sys.argv", ["extract_graph.py", "--story-id", v2, "--relink-series"])
    graph.main()
    assert _root(pg, two) is not None
    assert '"linked": 1' in capsys.readouterr().out
