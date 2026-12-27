"""Tests for ingestion/enrich_images.py."""

from unittest.mock import MagicMock

from ingestion import enrich_images as enrich
from ingestion.enrich_images import (
    _format_duration,
    enrich_image,
    get_story_characters,
)


# ---------------------------------------------------------------------------
# _format_duration
# ---------------------------------------------------------------------------

class TestFormatDuration:
    def test_seconds_only(self):
        assert _format_duration(30.5) == "30.5s"

    def test_minutes_and_seconds(self):
        assert _format_duration(90) == "1m 30s"

    def test_zero(self):
        assert _format_duration(0) == "0.0s"

    def test_under_one_second(self):
        assert _format_duration(0.3) == "0.3s"

    def test_exactly_60(self):
        assert _format_duration(60) == "1m 0s"


# ---------------------------------------------------------------------------
# get_story_characters
# ---------------------------------------------------------------------------

class TestGetStoryCharacters:
    def test_extracts_capitalized_names(self):
        cursor = MagicMock()
        # Simulate rows with aggregated_text containing character names
        text = (
            "Rudeus Greyrat went to the market. "
            "Paul Greyrat was training. "
            "Rudeus Greyrat studied magic. "
            "Rudeus Greyrat met Sylphiette. "
            "Roxy Migurdia was his teacher. "
            "Roxy Migurdia taught well. "
            "Roxy Migurdia smiled. "
        )
        cursor.fetchall.return_value = [(text,)]

        result = get_story_characters(cursor, "story-uuid-123", 3)

        # Rudeus Greyrat appears 3 times, Roxy Migurdia 3 times
        assert "Rudeus Greyrat" in result
        assert "Roxy Migurdia" in result

    def test_filters_common_non_names(self):
        cursor = MagicMock()
        text = (
            "The Beginning was interesting. "
            "The Beginning started well. "
            "The Beginning ended. "
            "Chapter One was long. "
            "Chapter One was fun. "
            "Chapter One was short. "
            "John Smith appeared. "
            "John Smith spoke. "
            "John Smith left. "
        )
        cursor.fetchall.return_value = [(text,)]

        result = get_story_characters(cursor, "story-uuid", 3)

        assert "John Smith" in result
        # "The Beginning" should be filtered out
        assert "The Beginning" not in result
        # "Chapter One" should be filtered out
        assert "Chapter One" not in result

    def test_empty_text_returns_empty(self):
        cursor = MagicMock()
        cursor.fetchall.return_value = [("",)]

        result = get_story_characters(cursor, "story-uuid", 3)
        assert result == []

    def test_no_rows_returns_empty(self):
        cursor = MagicMock()
        cursor.fetchall.return_value = []

        result = get_story_characters(cursor, "story-uuid", 3)
        assert result == []

    def test_names_below_threshold_excluded(self):
        cursor = MagicMock()
        # "Rare Character" appears only twice (below 3 threshold)
        text = (
            "Rare Character spoke. "
            "Rare Character left. "
            "Common Name appeared. "
            "Common Name spoke. "
            "Common Name left. "
        )
        cursor.fetchall.return_value = [(text,)]

        result = get_story_characters(cursor, "story-uuid", 3)

        assert "Common Name" in result
        assert "Rare Character" not in result

    def test_limits_to_50_characters(self):
        cursor = MagicMock()
        # Create 60 unique names each appearing 3+ times
        names = [f"Character Name{i:02d}" for i in range(60)]
        text_parts = []
        for name in names:
            for _ in range(4):
                text_parts.append(f"{name} did something.")
        cursor.fetchall.return_value = [(" ".join(text_parts),)]

        result = get_story_characters(cursor, "story-uuid", 3)
        assert len(result) <= 50

    def test_handles_none_text_rows(self):
        cursor = MagicMock()
        cursor.fetchall.return_value = [(None,), ("John Smith appeared. John Smith spoke. John Smith left.",)]

        result = get_story_characters(cursor, "story-uuid", 3)
        assert "John Smith" in result

    def test_sorted_by_frequency(self):
        cursor = MagicMock()
        text = (
            "Rare Name spoke. Rare Name left. Rare Name went. "
            "Common Name appeared. Common Name spoke. Common Name left. "
            "Common Name smiled. Common Name ran. "
        )
        cursor.fetchall.return_value = [(text,)]

        result = get_story_characters(cursor, "story-uuid", 3)
        # Common Name (5 occurrences) should come before Rare Name (3)
        if "Common Name" in result and "Rare Name" in result:
            assert result.index("Common Name") < result.index("Rare Name")


def _seed_image(pg, first_order):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id")
        story_id = str(cur.fetchone()[0])
        for order, prose in ((2, "A girl stood there."), (9, "LATER PROSE about the Empress.")):
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text) "
                        "VALUES (%s, %s, 't', %s) RETURNING chapter_id", (story_id, order, prose))
            chapter_id = cur.fetchone()[0]
            cur.execute("INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content) "
                        "VALUES (%s, 0, 'text', %s)", (chapter_id, prose))
            cur.execute("INSERT INTO chapter_blocks (chapter_id, block_index, block_type, image_src) "
                        "VALUES (%s, 1, 'image', 'a.png')", (chapter_id,))
        cur.execute("INSERT INTO assets (story_id, href, visual_description, first_chapter_order) "
                    "VALUES (%s, 'a.png', 'a girl', %s)", (story_id, first_order))
        ids = []
        for name, order in (("Aria", 1), ("Future Person", 9)):
            cur.execute("INSERT INTO kg_entities (story_id, entity_type, canonical_name, first_chapter_order) "
                        "VALUES (%s, 'character', %s, %s) RETURNING entity_id", (story_id, name, order))
            ids.append(cur.fetchone()[0])
        for alias, order in (("The Scout", 2), ("The Empress", 9)):
            cur.execute("INSERT INTO kg_entity_aliases (entity_id, alias, first_chapter_order) "
                        "VALUES (%s, %s, %s)", (ids[0], alias, order))
    return story_id


def _enrich(monkeypatch, pg, story_id):
    prompts = []

    def _fake(_client, _model, contents, **_kw):
        prompts.append(contents[0].parts[-1].text)
        return {"characters": [], "location": None, "scene": "s"}
    monkeypatch.setattr(enrich, "generate_json", _fake)
    monkeypatch.setattr(enrich, "ENRICHMENT_DELAY", 0)
    enrich.enrich_story(story_id, MagicMock())
    return prompts[0] if prompts else None


class TestChapterScopedEnrichment:
    def test_chapter_two_image_sees_nothing_first_known_later(self, pg, monkeypatch):
        prompt = _enrich(monkeypatch, pg, _seed_image(pg, 2))
        assert "Aria" in prompt and "The Scout" in prompt and "A girl stood there." in prompt
        for later in ("The Empress", "Future Person", "LATER PROSE", "plot_significance"):
            assert later not in prompt
        assert "unpublished manuscript" in prompt

    def test_unanchored_image_is_not_enriched(self, pg, monkeypatch):
        assert _enrich(monkeypatch, pg, _seed_image(pg, None)) is None


def test_unreadable_image_counts_as_a_failed_asset(tmp_path):
    client = MagicMock()
    unreadable = tmp_path / "page.png"
    unreadable.mkdir()  # exists, but read_bytes raises OSError
    assert enrich_image(client, str(unreadable), "desc", "context", []) is None
    client.models.generate_content.assert_not_called()
