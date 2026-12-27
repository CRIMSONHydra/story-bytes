"""Tests for the M18 spoiler classifier's pure default-deny parse."""

from ingestion.external import pipeline
from ingestion.external.classify import parse_classification, classify_chunk


class TestParseClassification:
    def test_accepts_a_bounded_high_confidence_chapter(self):
        assert parse_classification('{"max_chapter_order": 4, "confidence": 0.9}', num_chapters=10) == 4

    def test_null_denies(self):
        assert parse_classification('{"max_chapter_order": null, "confidence": 0.9}', 10) is None

    def test_low_confidence_denies(self):
        assert parse_classification('{"max_chapter_order": 3, "confidence": 0.3}', 10) is None

    def test_beyond_final_chapter_denies(self):
        assert parse_classification('{"max_chapter_order": 12, "confidence": 0.9}', num_chapters=10) is None

    def test_non_json_denies(self):
        assert parse_classification('the model rambled without json', 10) is None

    def test_boolean_is_not_an_int_chapter(self):
        assert parse_classification('{"max_chapter_order": true, "confidence": 0.9}', 10) is None

    def test_tolerates_surrounding_prose(self):
        assert parse_classification('Here you go: {"max_chapter_order": 2, "confidence": 0.8} done', 10) == 2

    def test_confidence_floor_boundary(self):
        # Exactly at the 0.6 floor is accepted; just below denies.
        assert parse_classification('{"max_chapter_order": 3, "confidence": 0.6}', 10) == 3
        assert parse_classification('{"max_chapter_order": 3, "confidence": 0.59}', 10) is None


class TestClassifyChunk:
    def test_denies_on_model_exception(self):
        class _Boom:
            class models:
                @staticmethod
                def generate_content(**_kwargs):
                    raise RuntimeError("model down")
        assert classify_chunk(_Boom(), "gemini-x", "some chunk", [(1, "One", "text")]) is None

    def test_chapter_context_is_title_plus_opening_text_only(self):
        seen = {}

        class _Capture:
            class models:
                @staticmethod
                def generate_content(**kwargs):
                    seen.update(kwargs)
                    raise RuntimeError("stop here")
        classify_chunk(_Capture(), "m", "chunk", [(1, "One", "A" * 300 + "BEYOND"), (2, "Two", None)])
        assert "1: One" in seen["contents"] and "A" * 300 in seen["contents"]
        assert "BEYOND" not in seen["contents"] and "Final chapter: 2" in seen["contents"]
        assert "unsure -> null" in seen["config"].system_instruction


def test_pipeline_reads_an_excerpt_of_every_chapter(pg):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id")
        story_id = str(cur.fetchone()[0])
        cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text) "
                    "VALUES (%s, 1, NULL, %s)", (story_id, "B" * 500))
        assert pipeline._chapters(cur, story_id) == [(1, "", "B" * 300)]
