"""Graph extraction end to end against a real Postgres: evidence, windows, re-extraction."""

from unittest.mock import MagicMock

import pytest

from ingestion.graph import evidence
from ingestion.graph import extract_graph as graph
from ingestion.graph import writer

ONE = "Aria lit the lantern.\n\nHer hair was “red” as   embers, and she was alone."
TWO = "Bram rowed the ferry. Aria paid him a coin."


def _entity(name, quote, **extra):
    return {"name": name, "type": "character", "description": f"{name} desc", "evidence_quote": quote, **extra}


class Model:
    """Fake generate_json: answers by which chapter text is in the prompt."""

    def __init__(self, replies):
        self.replies = replies
        self.prompts = []

    def __call__(self, _client, _model, prompt, **_kw):
        self.prompts.append(prompt)
        for marker, reply in self.replies.items():
            if marker in prompt:
                return reply
        return {"entities": []}


@pytest.fixture(autouse=True)
def _no_delay(monkeypatch):
    monkeypatch.setattr(graph, "CALL_DELAY", 0)


def _story(pg, *texts, front=()):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id")
        story_id = str(cur.fetchone()[0])
        for order, text in enumerate(texts, 1):
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, is_front_matter) "
                        "VALUES (%s, %s, %s, %s, %s) RETURNING chapter_id",
                        (story_id, order, f"Chapter {order}", text, order in front))
            cur.execute("INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content) "
                        "VALUES (%s, 0, 'text', %s)", (cur.fetchone()[0], text))
    return story_id


def _rows(pg, sql, *params):
    with pg, pg.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def _set_text(pg, story_id, order, text):
    _rows(pg, "UPDATE chapters SET aggregated_text = %s WHERE story_id = %s AND chapter_order = %s RETURNING 1",
          text, story_id, order)


def _run(monkeypatch, story_id, replies, **kw):
    model = Model(replies)
    monkeypatch.setattr(graph, "generate_json", model)
    return graph.extract_story(story_id, MagicMock(), **kw), model


def _names(pg):
    return {r[0]: r[1] for r in _rows(pg, "SELECT canonical_name, first_chapter_order FROM kg_entities")}


class TestEvidence:
    def test_quote_matching_normalises_whitespace_and_curly_quotes(self):
        assert evidence.valid_quote('  Her hair was "red" as embers ', ONE) == 'Her hair was "red" as embers'
        assert evidence.valid_quote("Aria lit the lantern. Her hair", ONE)

    @pytest.mark.parametrize("quote", [None, "", "   ", 7, "Aria is secretly a demon"])
    def test_rejects_missing_or_invented_quotes(self, quote):
        assert evidence.valid_quote(quote, ONE) is None

    def test_quote_is_capped_at_300_chars_on_a_word_boundary(self):
        text = "lantern " * 80
        capped = evidence.valid_quote(text, text)
        assert len(capped) <= 300 and capped.endswith("lantern")

    @pytest.mark.parametrize("quote", [
        "a", ".", "ant", "Aria lit the", "a b c d e",
        "ria lit the lantern.\n\nHer hair",  # starts mid-word
        "Aria lit the lantern.\n\nHer hai",  # ends mid-word
    ])
    def test_rejects_trivial_and_mid_word_quotes(self, quote):
        assert evidence.valid_quote(quote, ONE) is None

    def test_accepts_a_six_word_fragment(self):
        assert evidence.valid_quote("lit the lantern. Her hair was", ONE)

    def test_entity_and_state_get_evidence_rows_and_invalid_quotes_drop_the_fact(self, pg, monkeypatch):
        story_id = _story(pg, ONE)
        data = {"entities": [
            _entity("Aria", "Aria lit the lantern.",
                    state_change={"description": "alone", "status": "alive", "evidence_quote": "as embers, and she was alone"}),
            _entity("Zed", "Zed the demon king appears"),
            _entity("embers", "embers from the demon king"),
            _entity("Lantern", "Aria lit the lantern.",
                    state_change={"description": "shattered", "evidence_quote": "it shattered"}),
            "junk",
        ], "relationships": [{"source_name": "Zed", "target_name": "Aria", "rel_type": "hates"}]}
        totals, _ = _run(monkeypatch, story_id, {"Aria lit": data})
        assert totals["dropped_entities"] == 1 and totals["dropped_names"] == 1 and totals["dropped_states"] == 1 and totals["entities"] == 2 and totals["relationships"] == 0
        assert set(_names(pg)) == {"Aria", "Lantern"}
        assert _rows(pg, "SELECT description FROM kg_entity_states") == [("alone",)]
        found = _rows(pg, "SELECT subject_type, chapter_order, quote, block_id IS NOT NULL, story_id::text "
                          "FROM kg_evidence ORDER BY quote, subject_type")
        assert found == [("entity", 1, "Aria lit the lantern.", True, story_id),
                         ("entity", 1, "Aria lit the lantern.", True, story_id),
                         ("state", 1, "as embers, and she was alone", True, story_id)]


_FACTS = {
    "relationships": ({"source_name": "Aria", "target_name": "Bram", "rel_type": "pays"},
                      "relationship", "kg_relationships", "rel_id"),
    "events": ({"title": "Crossing", "participant_names": ["Aria"]}, "event", "kg_events", "event_id"),
    "thread_beats": ({"thread": "ferry", "kind": "setup", "description": "d"},
                     "beat", "kg_thread_beats", "beat_id"),
}
_CAST = [_entity("Aria", "Aria paid him a coin."), _entity("Bram", "Bram rowed the ferry.")]


class TestEveryFactNeedsEvidence:
    @pytest.mark.parametrize("key", list(_FACTS))
    @pytest.mark.parametrize("quote", [None, "Bram is a former party member of Paul"])
    def test_unsupported_fact_is_dropped_and_counted(self, pg, monkeypatch, key, quote):
        fact, subject, table, _ = _FACTS[key]
        story_id = _story(pg, TWO)
        data = {"entities": _CAST, key: [{**fact, "evidence_quote": quote}]}
        totals, _ = _run(monkeypatch, story_id, {"Bram rowed": data})
        counter = "dropped_beats" if subject == "beat" else f"dropped_{subject}s"
        assert totals[counter] == 1
        assert _rows(pg, f"SELECT 1 FROM {table}") == []
        assert _rows(pg, "SELECT 1 FROM kg_plot_threads") == []
        assert _rows(pg, "SELECT 1 FROM kg_evidence WHERE subject_type = %s", subject) == []

    @pytest.mark.parametrize("key", list(_FACTS))
    def test_supported_fact_is_kept_with_its_evidence(self, pg, monkeypatch, key):
        fact, subject, table, id_column = _FACTS[key]
        story_id = _story(pg, TWO)
        data = {"entities": _CAST, key: [{**fact, "evidence_quote": "Aria  paid him a coin."}]}
        _run(monkeypatch, story_id, {"Bram rowed": data})
        (subject_id,), = _rows(pg, f"SELECT {id_column}::text FROM {table}")
        assert _rows(pg, "SELECT subject_id::text, chapter_order, quote FROM kg_evidence "
                         "WHERE subject_type = %s", subject) == [(subject_id, 1, "Aria  paid him a coin.")]

    def test_prompt_asks_for_a_quote_on_every_kind_of_fact(self):
        from ingestion.graph.prompts import GRAPH_INSTRUCTIONS

        for section in GRAPH_INSTRUCTIONS.split('\n\n"')[1:]:
            assert '"evidence_quote"' in section


class TestNamesMustBeInTheText:
    def _extract(self, pg, monkeypatch, entity):
        story_id = _story(pg, "The child rowed the ferry. Aria's brother paid the child a coin.")
        data = {"entities": [{"type": "character", "evidence_quote": "The child rowed the ferry.", **entity}]}
        totals, _ = _run(monkeypatch, story_id, {"rowed the ferry": data})
        return totals, sorted(r[0] for r in _rows(pg, "SELECT alias FROM kg_entity_aliases"))

    def test_later_identity_alias_is_dropped_and_present_alias_kept(self, pg, monkeypatch):
        totals, aliases = self._extract(pg, monkeypatch, {
            "name": "the child", "new_aliases": ["Empress Ariel", "ARIA'S BROTHER", "row"]})
        assert aliases == ["ARIA'S BROTHER"] and totals["dropped_aliases"] == 2
        assert set(_names(pg)) == {"the child"}

    @pytest.mark.parametrize("value", ["Aria", 5, {"a": 1}, ["coin", 3]])
    def test_new_aliases_that_is_not_a_list_of_strings_is_ignored(self, pg, monkeypatch, value):
        totals, aliases = self._extract(pg, monkeypatch, {"name": "the child", "new_aliases": value})
        assert aliases == [] and totals["dropped_aliases"] == 1 and totals["entities"] == 1

    @pytest.mark.parametrize("name", ["Empress Ariel", "chil"])
    def test_entity_whose_name_is_not_in_the_text_is_dropped(self, pg, monkeypatch, name):
        totals, aliases = self._extract(pg, monkeypatch, {"name": name, "new_aliases": ["coin"]})
        assert totals["dropped_names"] == 1 and _names(pg) == {} and aliases == []

    def test_participants_never_introduce_an_entity(self, pg, monkeypatch):
        story_id = _story(pg, TWO)
        data = {"entities": _CAST, "events": [{"title": "Crossing", "participant_names": ["Empress Ariel"],
                                              "evidence_quote": "Bram rowed the ferry."}]}
        _run(monkeypatch, story_id, {"Bram rowed": data})
        assert set(_names(pg)) == {"Aria", "Bram"}
        assert _rows(pg, "SELECT 1 FROM kg_event_participants") == []


class TestWindows:
    def test_split_keeps_every_character_on_paragraph_boundaries(self):
        paragraphs = [f"p{i} " + "w" * 90 + "\n\n" for i in range(10)]
        windows = evidence.split_windows("".join(paragraphs), 300)
        assert "".join(windows) == "".join(paragraphs)
        assert len(windows) > 1 and all(len(w) <= 300 for w in windows)
        assert all(w.endswith("\n\n") for w in windows)

    def test_split_handles_one_huge_paragraph(self):
        text = "word " * 500
        windows = evidence.split_windows(text, 300)
        assert "".join(windows) == text and all(len(w) <= 300 for w in windows)
        assert "".join(evidence.split_windows("z" * 700, 300)) == "z" * 700

    def test_short_text_is_one_window(self):
        assert evidence.split_windows(ONE, 30000) == [ONE]

    def test_long_chapter_is_extracted_to_the_end_and_merged(self, pg, monkeypatch):
        text = "Aria lit the lantern.\n\n" + ("The sea was calm. " * 50 + "\n\n") * 40 + "Bram rowed Aria home."
        assert len(text) > 30000
        story_id = _story(pg, text)
        totals, model = _run(monkeypatch, story_id, {
            "Aria lit the lantern.": {"entities": [_entity("Aria", "Aria lit the lantern.")]},
            "Bram rowed Aria home.": {"entities": [_entity("Aria", "Bram rowed Aria home."),
                                                   _entity("Bram", "Bram rowed Aria home.")]},
        })
        assert len(model.prompts) == 2 and totals["chapters"] == 1
        assert _names(pg) == {"Aria": 1, "Bram": 1}

    def test_one_unparseable_window_fails_the_chapter(self, pg, monkeypatch):
        story_id = _story(pg, "Aria lit the lantern.\n\n" + "calm sea. " * 3500 + "\n\nTHE END")
        totals, _ = _run(monkeypatch, story_id, {"THE END": None, "Aria lit": {"entities": [
            _entity("Aria", "Aria lit the lantern.")]}})
        assert totals["failed"] == 1 and totals["chapters"] == 0 and _names(pg) == {}


class TestIncremental:
    REPLIES = {
        "Aria lit": {"entities": [_entity("Aria", "Aria lit the lantern.")]},
        "Bram rowed": {"entities": [_entity("Bram", "Bram rowed the ferry."), _entity("Aria", "Aria paid him a coin.")],
                       "relationships": [{"source_name": "Aria", "target_name": "Bram", "rel_type": "pays",
                                          "evidence_quote": "Aria paid him a coin."}],
                       "events": [{"title": "Crossing", "participant_names": ["Aria"],
                                   "evidence_quote": "Bram rowed the ferry."}],
                       "thread_beats": [{"thread": "ferry", "kind": "setup", "description": "d",
                                         "evidence_quote": "Bram rowed the ferry."}]},
        "Cora sang": {"entities": [_entity("Cora", "Cora sang softly to herself")],
                      "events": [{"title": "Song", "evidence_quote": "Cora sang softly to herself"}]},
    }

    def test_unchanged_chapters_are_skipped(self, pg, monkeypatch):
        story_id = _story(pg, ONE, TWO)
        _run(monkeypatch, story_id, self.REPLIES)
        totals, model = _run(monkeypatch, story_id, self.REPLIES)
        assert model.prompts == [] and totals["skipped"] == 2
        assert len(_rows(pg, "SELECT 1 FROM kg_extraction_runs WHERE content_hash IS NOT NULL")) == 2

    def test_changed_hash_reextracts_that_chapter_after_deleting_its_rows(self, pg, monkeypatch):
        story_id = _story(pg, ONE, TWO)
        _run(monkeypatch, story_id, self.REPLIES)
        _set_text(pg, story_id, 2, "Cora sang softly to herself at dusk.")
        totals, model = _run(monkeypatch, story_id, self.REPLIES)
        assert len(model.prompts) == 1 and totals["chapters"] == 1
        assert _names(pg) == {"Aria": 1, "Cora": 2}
        assert _rows(pg, "SELECT title FROM kg_events") == [("Song",)]
        for table in ("kg_relationships", "kg_plot_threads", "kg_thread_beats"):
            assert _rows(pg, f"SELECT 1 FROM {table}") == []
        assert _rows(pg, "SELECT DISTINCT chapter_order FROM kg_evidence ORDER BY 1") == [(1,), (2,)]

    def test_reextracting_an_earlier_chapter_keeps_what_later_chapters_established(self, pg, monkeypatch):
        story_id = _story(pg, ONE, TWO)
        _run(monkeypatch, story_id, self.REPLIES)
        _set_text(pg, story_id, 1, "Cora sang softly to herself at dawn.")
        _run(monkeypatch, story_id, self.REPLIES)
        assert _names(pg) == {"Aria": 2, "Bram": 2, "Cora": 1}
        assert len(_rows(pg, "SELECT 1 FROM kg_relationships")) == 1

    def test_earlier_mention_does_not_inherit_a_later_description(self, pg, monkeypatch):
        story_id = _story(pg, ONE, TWO)
        replies = {"Bram rowed": {"entities": [_entity("Aria", "Aria paid him a coin.", description="LATER")]}}
        _run(monkeypatch, story_id, replies, from_chapter=2)
        replies["Aria lit"] = {"entities": [_entity("Aria", "Aria lit the lantern.", description="early")]}
        _run(monkeypatch, story_id, replies)
        assert _rows(pg, "SELECT description, first_chapter_order FROM kg_entities") == [("early", 1)]

    def test_reopens_an_edge_the_replaced_chapter_had_closed(self, pg, monkeypatch):
        story_id = _story(pg, TWO, "Bram and Aria parted.")
        replies = {
            "Bram rowed": self.REPLIES["Bram rowed"],
            "parted": {"entities": [], "relationships": [
                {"source_name": "Aria", "target_name": "Bram", "rel_type": "pays", "change": "ended",
                 "evidence_quote": "Bram and Aria parted."}]},
        }
        _run(monkeypatch, story_id, replies)
        assert _rows(pg, "SELECT valid_to_chapter FROM kg_relationships") == [(2,)]
        _set_text(pg, story_id, 2, "Nothing happened.")
        _run(monkeypatch, story_id, replies)
        assert _rows(pg, "SELECT valid_to_chapter FROM kg_relationships") == [(None,)]

    def test_failed_extraction_is_counted_and_retried(self, pg, monkeypatch):
        story_id = _story(pg, ONE)
        totals, _ = _run(monkeypatch, story_id, {"Aria lit": None})
        assert totals["failed"] == 1
        totals, _ = _run(monkeypatch, story_id, self.REPLIES)
        assert totals["chapters"] == 1 and totals["failed"] == 0

    def test_front_matter_is_skipped_by_flag_and_legacy_listing_and_its_rows_removed(self, pg, monkeypatch):
        listing = "Chapter 1: A\nChapter 2: B\nChapter 3: C"
        story_id = _story(pg, ONE, listing, TWO, front=(3,))
        with pg, pg.cursor() as cur:
            writer.upsert_entity(cur, story_id, "Ghost", "character", None, 3)
        totals, model = _run(monkeypatch, story_id, self.REPLIES)
        assert totals["skipped"] == 2 and len(model.prompts) == 1
        assert set(_names(pg)) == {"Aria"}


@pytest.mark.parametrize("reply", [{"entities": ["Aria"]}, {"events": "none"}, {"relationships": [None]}])
def test_a_malformed_reply_fails_the_chapter_instead_of_emptying_it(monkeypatch, reply):
    monkeypatch.setattr(graph, "generate_json", Model({"lantern": reply}))
    assert graph.extract_chapter(MagicMock(), "t", 1, "", ONE) is None


def test_empty_and_absent_lists_are_a_valid_reply(monkeypatch):
    monkeypatch.setattr(graph, "generate_json", Model({"lantern": {"entities": [], "events": None}}))
    assert graph.extract_chapter(MagicMock(), "t", 1, "", ONE) == {key: [] for key in graph._LIST_KEYS}


def test_replacing_a_chapter_reopens_the_later_chapters_whose_facts_go_with_it(pg):
    story_id = _story(pg, ONE, TWO, "Nothing else happens.")
    with pg, pg.cursor() as cur:
        aria = writer.upsert_entity(cur, story_id, "Aria", "character", None, 1)
        bram = writer.upsert_entity(cur, story_id, "Bram", "character", None, 2)
        writer.add_relationship(cur, story_id, bram, aria, "friend_of", None, "new", 1)
        writer.add_relationship(cur, story_id, bram, aria, "friend_of", None, "ended", 2)
        writer.add_event(cur, story_id, 3, "Return", None, None, [aria])
        for order in (1, 2, 3):
            writer.mark_run(cur, story_id, order, "graph", "m", 1, "succeeded", content_hash="h")
        writer.delete_chapter_rows(cur, story_id, 1)
    status = dict(_rows(pg, "SELECT chapter_order, status FROM kg_extraction_runs WHERE story_id = %s", story_id))
    assert status == {1: "succeeded", 2: "pending", 3: "pending"}


def test_replacing_a_chapter_nothing_later_depends_on_reopens_nothing(pg):
    story_id = _story(pg, ONE, TWO)
    with pg, pg.cursor() as cur:
        writer.upsert_entity(cur, story_id, "Aria", "character", None, 1)
        writer.upsert_entity(cur, story_id, "Bram", "character", None, 2)
        for order in (1, 2):
            writer.mark_run(cur, story_id, order, "graph", "m", 1, "succeeded", content_hash="h")
        writer.delete_chapter_rows(cur, story_id, 1)
    status = dict(_rows(pg, "SELECT chapter_order, status FROM kg_extraction_runs WHERE story_id = %s", story_id))
    assert status == {1: "succeeded", 2: "succeeded"}


@pytest.mark.parametrize("own_text, expected", [("Nobody here.", "pending"), ("Aria, the Silver Fox.", "succeeded")])
def test_a_dropped_alias_reopens_the_next_chapter_that_writes_it(pg, own_text, expected):
    story_id = _story(pg, own_text, "The silver fox ran.")
    with pg, pg.cursor() as cur:
        aria = writer.upsert_entity(cur, story_id, "Aria", "character", None, 1)
        writer.add_aliases(cur, aria, ["Silver Fox"], 1)
        writer.add_evidence(cur, story_id, "entity", aria, 2, None, "The silver fox ran.")
        for order in (1, 2):
            writer.mark_run(cur, story_id, order, "graph", "m", 1, "succeeded", content_hash="h")
        writer.delete_chapter_rows(cur, story_id, 1)
    status = dict(_rows(pg, "SELECT chapter_order, status FROM kg_extraction_runs WHERE story_id = %s", story_id))
    assert status == {1: "succeeded", 2: expected}


def test_a_relationship_to_a_name_two_kinds_of_thing_share_is_not_guessed(pg, monkeypatch):
    chapter_text = "Alice lives in Rose. Rose waved at Alice."
    story_id = _story(pg, chapter_text)
    reply = {
        "entities": [
            _entity("Alice", "Alice lives in Rose.", type=["not", "a", "type"]),
            _entity("Rose", "Alice lives in Rose.", type="location"),
            _entity("Rose", "Rose waved at Alice."),
        ],
        "relationships": [{"source_name": "Alice", "target_name": "Rose", "rel_type": "located_in",
                           "evidence_quote": "Alice lives in Rose."}],
    }
    totals, _ = _run(monkeypatch, story_id, {"Alice lives": reply})
    assert totals["failed"] == 0 and totals["relationships"] == 0
    assert _rows(pg, "SELECT entity_type FROM kg_entities WHERE canonical_name = 'Alice'") == [("character",)]
