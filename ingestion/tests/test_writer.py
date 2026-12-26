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

    def test_quote_is_capped_at_300_chars(self):
        assert len(evidence.valid_quote("x" * 400, "x" * 500)) == 300

    def test_entity_and_state_get_evidence_rows_and_invalid_quotes_drop_the_fact(self, pg, monkeypatch):
        story_id = _story(pg, ONE)
        data = {"entities": [
            _entity("Aria", "Aria lit the lantern.",
                    state_change={"description": "alone", "status": "alive", "evidence_quote": "she was alone"}),
            _entity("Zed", "Zed the demon king appears"),
            _entity("Lantern", "lit the lantern",
                    state_change={"description": "shattered", "evidence_quote": "it shattered"}),
            "junk",
        ], "relationships": [{"source_name": "Zed", "target_name": "Aria", "rel_type": "hates"}]}
        totals, _ = _run(monkeypatch, story_id, {"Aria lit": data})
        assert totals["dropped"] == 2 and totals["entities"] == 2 and totals["relationships"] == 0
        assert set(_names(pg)) == {"Aria", "Lantern"}
        assert _rows(pg, "SELECT description FROM kg_entity_states") == [("alone",)]
        found = _rows(pg, "SELECT subject_type, chapter_order, quote, block_id IS NOT NULL, story_id::text "
                          "FROM kg_evidence ORDER BY quote")
        assert found == [("entity", 1, "Aria lit the lantern.", True, story_id),
                         ("entity", 1, "lit the lantern", True, story_id),
                         ("state", 1, "she was alone", True, story_id)]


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
                                                   _entity("Bram", "Bram rowed")]},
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
        "Bram rowed": {"entities": [_entity("Bram", "Bram rowed"), _entity("Aria", "Aria paid him")],
                       "relationships": [{"source_name": "Aria", "target_name": "Bram", "rel_type": "pays"}],
                       "events": [{"title": "Crossing", "participant_names": ["Aria"]}],
                       "thread_beats": [{"thread": "ferry", "kind": "setup", "description": "d"}]},
        "Cora sang": {"entities": [_entity("Cora", "Cora sang")],
                      "events": [{"title": "Song"}]},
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
        _set_text(pg, story_id, 2, "Cora sang at dusk.")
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
        _set_text(pg, story_id, 1, "Cora sang at dawn.")
        _run(monkeypatch, story_id, self.REPLIES)
        assert _names(pg) == {"Aria": 2, "Bram": 2, "Cora": 1}
        assert len(_rows(pg, "SELECT 1 FROM kg_relationships")) == 1

    def test_earlier_mention_does_not_inherit_a_later_description(self, pg, monkeypatch):
        story_id = _story(pg, ONE, TWO)
        replies = {"Bram rowed": {"entities": [_entity("Aria", "Aria paid him", description="LATER")]}}
        _run(monkeypatch, story_id, replies, from_chapter=2)
        replies["Aria lit"] = {"entities": [_entity("Aria", "Aria lit the lantern.", description="early")]}
        _run(monkeypatch, story_id, replies)
        assert _rows(pg, "SELECT description, first_chapter_order FROM kg_entities") == [("early", 1)]

    def test_reopens_an_edge_the_replaced_chapter_had_closed(self, pg, monkeypatch):
        story_id = _story(pg, TWO, "Bram and Aria parted.")
        replies = {
            "Bram rowed": self.REPLIES["Bram rowed"],
            "parted": {"entities": [], "relationships": [
                {"source_name": "Aria", "target_name": "Bram", "rel_type": "pays", "change": "ended"}]},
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
