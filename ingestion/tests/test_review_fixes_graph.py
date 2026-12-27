"""Spoiler gates of the offline graph scripts and image enrichment."""

from unittest.mock import MagicMock

import pytest

from ingestion import enrich_images as enrich
from ingestion import models
from ingestion.external import classify
from ingestion.graph.extract_appearance import is_grounded
from ingestion.graph import evidence, extract_graph, link_foreshadow as lf, writer
from ingestion.graph.merge import EntityIndex


def _story(pg):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id::text")
        return cur.fetchone()[0]


class TestDigest:
    def test_an_alias_first_seen_later_is_not_shown_to_an_earlier_chapter(self, pg):
        story = _story(pg)
        with pg, pg.cursor() as cur:
            entity = writer.upsert_entity(cur, story, "Aria", "character", None, 1)
            writer.add_aliases(cur, entity, ["Lantern Girl"], 2)
            writer.add_aliases(cur, entity, ["The Empress"], 12)
            digest = extract_graph.build_digest(cur, story, 5)
        assert "Lantern Girl" in digest and "The Empress" not in digest


class TestSameNameDifferentType:
    def test_each_type_keeps_its_own_entity(self, pg):
        story = _story(pg)
        with pg, pg.cursor() as cur:
            place = writer.upsert_entity(cur, story, "Rose", "location", None, 1)
            person = writer.upsert_entity(cur, story, "Rose", "character", None, 1)
            _, name_to_id = writer.load_entity_index(cur, story, 2)
        assert name_to_id == {("location", "Rose"): place, ("character", "Rose"): person}

    def test_a_mention_attaches_to_the_entity_of_its_type(self, pg):
        story = _story(pg)
        text = "Rose stood at the gate of the old garden."
        with pg, pg.cursor() as cur:
            cur.execute("INSERT INTO chapters (story_id, chapter_order, aggregated_text) VALUES (%s, 2, %s)",
                        (story, text))
            place = writer.upsert_entity(cur, story, "Rose", "location", None, 1)
            person = writer.upsert_entity(cur, story, "Rose", "character", None, 1)
            extract_graph.write_chapter_graph(cur, story, 2, {"entities": [
                {"name": "Rose", "type": "location", "evidence_quote": "at the gate of the old garden"}]}, text)
            cur.execute("SELECT subject_id::text FROM kg_evidence")
            assert cur.fetchall() == [(place,)] and place != person


class TestGroundedLinks:
    BEATS = [
        {"thread": "door", "chapter_order": 1, "beat_kind": "setup", "description": "d"},
        {"thread": "door", "chapter_order": 5, "beat_kind": "resolution", "description": "d"},
        {"thread": "ring", "chapter_order": 3, "beat_kind": "resolution", "description": "d"},
    ]

    @pytest.mark.parametrize("setup, payoff, thread, kept", [
        (1, 5, "door", True),
        (1, 5, None, True),
        (1, 3, None, True),
        (1, 3, "door", False),   # the payoff beat is another thread's
        (2, 5, "door", False),   # no beat at the setup chapter
        (1, 4, "door", False),   # no beat at the payoff chapter
        (3, 5, None, False),     # the beat at the setup chapter resolves, it does not set up
        (1, 5, "unknown", False),
    ])
    def test_both_ends_must_be_recorded_beats(self, setup, payoff, thread, kept):
        link = {"setup_chapter_order": setup, "payoff_chapter_order": payoff}
        assert lf.grounded_in_beats(link, thread, self.BEATS) is kept


class TestSurnameResolution:
    @pytest.fixture
    def index(self):
        index = EntityIndex()
        index.add("Paul Greyrat")
        return index

    @pytest.mark.parametrize("name", ["Miss Greyrat", "Mrs. Greyrat", "Greyrat", "Lord Paul"])
    def test_a_surname_or_titled_single_does_not_pick_a_person(self, index, name):
        assert index.resolve(name) is None

    @pytest.mark.parametrize("hint", ["Mrs. Greyrat", "Greyrat"])
    def test_nor_as_the_models_known_entity(self, index, hint):
        assert index.resolve("the woman", llm_known_entity=hint) is None

    def test_the_given_name_and_the_full_name_still_do(self, index):
        assert index.resolve("Paul") == "Paul Greyrat"
        assert index.resolve("the man", llm_known_entity="Paul Greyrat") == "Paul Greyrat"

    def test_a_surname_recorded_as_an_alias_still_matches(self, index):
        index.add("Paul Greyrat", ["Greyrat"])
        assert index.resolve("Greyrat") == "Paul Greyrat"


@pytest.mark.parametrize("needle", ["", "  ", "?", "...", "—"])
def test_punctuation_alone_is_not_a_name(needle):
    assert evidence.contains_name(needle, "Wait... what? — nothing.") is False


class TestEnrichedNames:
    def test_keeps_only_names_the_list_or_the_text_writes(self):
        enriched = {"characters": ["Aria", "Eris Boreas Greyrat", "Mira", "The Empress", 7]}
        dropped = enrich.keep_supported_names(enriched, ["Aria", "Eris Boreas Greyrat"], "Mira waved.")
        assert enriched["characters"] == ["Aria", "Eris Boreas Greyrat", "Mira"]
        assert dropped == 2

    def test_free_text_fields_are_not_kept(self):
        enriched = {"characters": ["Aria"], "location": "The Demon Continent", "scene": "Paul dies"}
        enrich.keep_supported_names(enriched, ["Aria"], "")
        assert enriched == {"characters": ["Aria"]}
        assert "location" not in enrich.ENRICHMENT_PROMPT and '"scene"' not in enrich.ENRICHMENT_PROMPT

    @pytest.mark.parametrize("raw, expected", [(None, []), ("Aria", ["Aria"]), ([], [])])
    def test_tolerates_an_odd_shape(self, raw, expected):
        enriched = {"characters": raw}
        enrich.keep_supported_names(enriched, ["Aria"], "")
        assert enriched["characters"] == expected


def _assets(pg, count):
    story = _story(pg)
    with pg, pg.cursor() as cur:
        for n in range(count):
            cur.execute("INSERT INTO assets (story_id, href, visual_description, first_chapter_order) "
                        "VALUES (%s, %s, 'a girl', 1)", (story, f"{n}.png"))
    return story


class TestEnrichmentRuns:
    @pytest.fixture(autouse=True)
    def _quick(self, monkeypatch):
        monkeypatch.setattr(enrich, "ENRICHMENT_DELAY", 0)

    def test_each_asset_is_committed_as_it_goes(self, pg, monkeypatch):
        story = _assets(pg, 2)
        replies = iter([{"characters": ["Nobody Known"], "scene": "s"}])

        def _then_crash(*_args):
            reply = next(replies, None)
            if reply is None:
                raise KeyboardInterrupt
            return reply
        monkeypatch.setattr(enrich, "enrich_image", _then_crash)
        with pytest.raises(KeyboardInterrupt):
            enrich.enrich_story(story, MagicMock())
        with pg, pg.cursor() as cur:
            cur.execute("SELECT enriched_metadata FROM assets WHERE enriched_metadata <> '{}'")
            assert cur.fetchall() == [({"characters": [], "names_checked": True, "checked_at": 1},)]

    @pytest.mark.parametrize("replies, code", [([None, None], 1), ([None, {"scene": "s"}], None)])
    def test_exits_1_only_when_every_attempted_asset_failed(self, pg, monkeypatch, capsys, replies, code):
        story = _assets(pg, 2)
        answers = iter(replies)
        monkeypatch.setattr(enrich, "enrich_image", lambda *_: next(answers))
        monkeypatch.setattr(enrich, "GEMINI_API_KEY", "k")
        monkeypatch.setattr(enrich.genai, "Client", MagicMock())
        monkeypatch.setattr("sys.argv", ["x", "--story-id", story])
        if code:
            with pytest.raises(SystemExit) as stopped:
                enrich.main()
            assert stopped.value.code == code
        else:
            enrich.main()
        assert '"event": "result"' in capsys.readouterr().out


@pytest.mark.parametrize("results, failing", [
    ({"attempted": 2, "failed": 2}, True), ({"attempted": 2, "failed": 1}, False),
    ({"attempted": 0, "failed": 0}, False),
])
def test_appearance_exits_1_only_when_every_character_failed(monkeypatch, capsys, results, failing):
    from ingestion.graph import extract_appearance as ea

    monkeypatch.setattr(ea.genai, "Client", MagicMock())
    monkeypatch.setattr(ea, "_db", MagicMock())
    monkeypatch.setattr(ea, "extract_for_story", lambda *_: results)
    monkeypatch.setattr("sys.argv", ["x", "--story-id", "s1"])
    if failing:
        with pytest.raises(SystemExit):
            ea.main()
    else:
        ea.main()
    assert '"event": "result"' in capsys.readouterr().out


def test_the_theory_classifier_uses_the_main_tier(monkeypatch):
    seen = {}
    monkeypatch.setattr(classify, "generate_text",
                        lambda _c, model, _contents, **kw: seen.update(model=model, **kw) or "{}")
    classify.classify_chunk(MagicMock(), models.MAIN_MODEL, "chunk", [(1, "One", "text")])
    assert seen["tier"] == "main"


def test_the_pipeline_classifies_with_the_main_model():
    from ingestion.external import pipeline

    assert pipeline.MAIN_MODEL == models.MAIN_MODEL and not hasattr(pipeline, "GUARD_MODEL")


def test_a_result_that_is_not_an_object_counts_as_a_failed_image(monkeypatch):
    monkeypatch.setattr(enrich, "generate_json", lambda *a, **k: ["Aria"])
    assert enrich.enrich_image(MagicMock(), None, "d", "c", []) is None


@pytest.mark.parametrize("value, quote, grounded", [
    ("6 ft", "He stood 6 ft tall beside her.", True),
    ("6 ft", "He stood 16 ft tall.", False),
    ("6 ft", "He stood 6 fth tall.", False),
])
def test_a_measurement_must_be_written_in_its_quote(value, quote, grounded):
    assert is_grounded(value, quote) is grounded
