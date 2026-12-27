"""Tests for the appearance-fact extraction: facts come from evidence quotes, tagged by quote."""

from unittest.mock import MagicMock

from ingestion.graph import extract_appearance as ea
from ingestion.graph.extract_appearance import parse_appearance_facts

CHAPTERS = [2, 3]


class TestParseAppearanceFacts:
    def test_tags_each_fact_with_its_quotes_chapter(self):
        raw = ('[{"quote": 1, "fact_type": "hair", "value": "brown", "chapter_order": 0},'
               ' {"quote": 2, "fact_type": "eyes", "value": "green"}]')
        assert parse_appearance_facts(raw, CHAPTERS) == [(2, "hair", "brown"), (3, "eyes", "green")]

    def test_drops_facts_without_a_real_quote(self):
        for quote in ("0", "3", "-1", "true", '"1"', "null"):
            raw = f'[{{"quote": {quote}, "fact_type": "hair", "value": "brown"}}]'
            assert parse_appearance_facts(raw, CHAPTERS) == []

    def test_drops_unknown_fact_type_and_empty_value(self):
        assert parse_appearance_facts('[{"quote": 1, "fact_type": "mood", "value": "angry"}]', CHAPTERS) == []
        assert parse_appearance_facts('[{"quote": 1, "fact_type": "hair", "value": "  "}]', CHAPTERS) == []

    def test_non_json_returns_empty(self):
        assert parse_appearance_facts("no json here", CHAPTERS) == []

    def test_tolerates_surrounding_prose(self):
        raw = 'Sure: [{"quote": 1, "fact_type": "build", "value": "tall"}] end'
        assert parse_appearance_facts(raw, CHAPTERS) == [(2, "build", "tall")]


def _character(pg, quotes):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id")
        story_id = str(cur.fetchone()[0])
        cur.execute("""INSERT INTO kg_entities (story_id, entity_type, canonical_name, description,
                           first_chapter_order) VALUES (%s, 'character', 'Aria', 'LATER SPOILER', 2)
                       RETURNING entity_id""", (story_id,))
        entity_id = cur.fetchone()[0]
        for order, quote in quotes:
            cur.execute("""INSERT INTO kg_evidence (subject_type, subject_id, story_id, chapter_order, quote)
                           VALUES ('entity', %s, %s, %s, %s)""", (entity_id, story_id, order, quote))
        cur.execute("""INSERT INTO entity_appearance_facts (entity_id, chapter_order, fact_type, value)
                       VALUES (%s, 0, 'hair', 'stale')""", (entity_id,))
    return story_id


def _facts(pg):
    with pg, pg.cursor() as cur:
        cur.execute("SELECT chapter_order, value FROM entity_appearance_facts")
        return cur.fetchall()


class TestExtractForStory:
    def test_only_quotes_reach_the_model_and_facts_replace_old_ones(self, pg, monkeypatch):
        story_id = _character(pg, [(4, "Her hair was red.")])
        seen = {}

        def _fake(_client, _model, prompt, **_kw):
            seen["prompt"] = prompt
            return '[{"quote": 1, "fact_type": "hair", "value": "red"}]'
        monkeypatch.setattr(ea, "generate_text", _fake)
        assert ea.extract_for_story(pg, MagicMock(), story_id) == {"entities": 1, "facts": 1}
        assert "Her hair was red." in seen["prompt"] and "LATER SPOILER" not in seen["prompt"]
        assert _facts(pg) == [(4, "red")]

    def test_no_quotes_means_no_model_call(self, pg, monkeypatch):
        story_id = _character(pg, [])
        call = MagicMock()
        monkeypatch.setattr(ea, "generate_text", call)
        assert ea.extract_for_story(pg, MagicMock(), story_id)["facts"] == 0
        call.assert_not_called()

    def test_model_failure_keeps_existing_facts(self, pg, monkeypatch):
        story_id = _character(pg, [(4, "Her hair was red.")])
        monkeypatch.setattr(ea, "generate_text", MagicMock(side_effect=RuntimeError("down")))
        ea.extract_for_story(pg, MagicMock(), story_id)
        assert _facts(pg) == [(0, "stale")]
