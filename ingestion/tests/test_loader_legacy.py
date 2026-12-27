"""Existing data on a real Postgres: legacy adoption, origin backfill, and missing image files."""

import os
import shutil
import sys
import threading

import psycopg2
import pytest

from ingestion import gemini, load_to_db
from ingestion.loader.chapters import LoadError, chapter_content_hash
from ingestion.loader.story import StoryOptions, find_story
from ingestion.tests.loader_fixtures import (
    Book, FakeGemini, backfill_origin, chapter, chapters_of, image, load, rows, text, value,
)

LONG = "The keeper counted every ship that passed the point. " * 12
PROSE = "The lantern flickered over the harbour wall all night."
LATER = "Morning came and the fleet was nowhere to be seen."


def _legacy(pg, chapters, raw_html='["<p/>"]', title="chapter1"):
    """A story as loaded before hashing and origin marking, then upgraded by the migration.
    `chapters`: [(order, text, content_hash, is_front_matter)]. EPUB rows have raw_html."""
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (external_id, title, epub_path) "
                    "VALUES ('chapter1', %s, 'dataset/old.epub') RETURNING story_id", (title,))
        story = cur.fetchone()[0]
        for order, body, content_hash, front in chapters:
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, "
                        "content_hash, is_front_matter, raw_html) VALUES (%s, %s, %s, %s, %s, %s, %s) "
                        "RETURNING chapter_id",
                        (story, order, f"Chapter {order}", body, content_hash, front, raw_html))
            chapter_id = cur.fetchone()[0]
            cur.execute("INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content) "
                        "VALUES (%s, 0, 'text', %s) RETURNING block_id", (chapter_id, body))
            cur.execute("INSERT INTO block_embeddings (block_id, model, dimensions, vector) "
                        "VALUES (%s, %s, 1536, %s)",
                        (cur.fetchone()[0], gemini.EMBEDDING_MODEL + "/1536", str([0.1] * 1536)))
    backfill_origin(pg)
    return str(story)


def _origins(pg, story):
    return rows(pg, "SELECT chapter_order, metadata->>'origin' FROM chapters "
                    "WHERE story_id = %s ORDER BY 1", story)


class TestPreChunkingStory:
    """Review Focus 1: a legacy row is adopted, re-chunked, and ends with one vector per block."""

    @pytest.mark.parametrize("stored_hash", [None, "matching"])
    def test_rechunked_with_exactly_one_vector_per_block(self, pg, tmp_path, stored_hash):
        body = "\n\n".join(f"Paragraph {i} " + "word " * 80 for i in range(12))
        chap = chapter(0, text(body))
        if stored_hash:  # an unchanged hash must not hide over-long blocks
            stored_hash = chapter_content_hash(chap)
        legacy = _legacy(pg, [(0, body, stored_hash, False)])

        result = load(pg, Book(tmp_path, "a", body, [chap]), tmp_path, client=FakeGemini())

        assert result["story_id"] == legacy
        blocks = value(pg, "SELECT COUNT(*) FROM chapter_blocks WHERE block_type = 'text'")
        assert blocks > 1
        assert result["text_blocks"] == result["embedded"] == blocks
        assert value(pg, "SELECT COUNT(*) FROM block_embeddings") == blocks
        assert value(pg, "SELECT COUNT(DISTINCT block_id) FROM block_embeddings") == blocks
        assert value(pg, "SELECT MAX(length(text_content)) FROM chapter_blocks") <= 1600
        assert value(pg, "SELECT epub_path FROM stories") == "dataset/old.epub"

    def test_a_different_file_with_the_same_stem_does_not_touch_it(self, pg, tmp_path):
        legacy = _legacy(pg, [(0, LONG, None, False)])
        result = load(pg, Book(tmp_path, "a", "new", [chapter(0, text(LATER))]), tmp_path)
        assert result["story_id"] != legacy
        assert value(pg, "SELECT aggregated_text FROM chapters WHERE story_id = %s", legacy) == LONG


class TestLegacyOrigin:
    def test_adoption_with_fewer_chapters_removes_file_tails(self, pg, tmp_path):
        legacy = _legacy(pg, [(o, f"{o} {LONG}", None, False) for o in (0, 1, 2)])
        assert {o for _, o in _origins(pg, legacy)} == {"file"}
        book = Book(tmp_path, "a", "s", [chapter(0, text(f"0 {LONG}"))])
        result = load(pg, book, tmp_path)
        assert result["story_id"] == legacy
        assert (result["chapters_removed"], result["chapters_kept"]) == (2, [])
        assert [o for o, _ in chapters_of(pg, legacy)] == [0]

    def test_an_unmarked_chapter_without_sources_is_protected(self, pg, tmp_path):
        legacy = _legacy(pg, [(0, LONG, None, False)])
        with pg, pg.cursor() as cur:
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text) "
                        "VALUES (%s, 1, 'Pasted', 'pasted by hand')", (legacy,))
        backfill_origin(pg)
        backfill_origin(pg)  # idempotent: existing marks are left alone
        assert _origins(pg, legacy) == [(0, "file"), (1, "append")]

        book = Book(tmp_path, "a", "s", [chapter(0, text(LONG))])
        shorter = load(pg, book, tmp_path)
        assert shorter["chapters_kept"] == [1] and chapters_of(pg, legacy)[-1] == (1, "Pasted")

        longer = book.rewrite([chapter(0, text(LONG)), chapter(1, text(LATER))])
        with pytest.raises(LoadError, match="appended"):
            load(pg, longer, tmp_path)
        assert chapters_of(pg, legacy)[-1] == (1, "Pasted")

    def test_chapter_sources_rows_count_as_file_evidence(self, pg):
        legacy = _legacy(pg, [(0, LONG, None, False)], raw_html="[]")
        assert _origins(pg, legacy) == [(0, "append")]
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE chapters SET metadata = '{}'")
            cur.execute("INSERT INTO chapter_sources (chapter_id, position) SELECT chapter_id, 0 FROM chapters")
        backfill_origin(pg)
        assert _origins(pg, legacy) == [(0, "file")]

    @pytest.mark.parametrize("front", [True, False])
    def test_boilerplate_only_overlap_does_not_adopt(self, pg, tmp_path, front):
        shared = LONG if front else "All rights reserved."
        legacy = _legacy(pg, [(0, shared, None, front), (1, f"old {LONG}", None, False)])
        book = Book(tmp_path, "a", "s", [chapter(0, text(shared), front=front),
                                         chapter(1, text(f"new {LONG}"))])
        assert load(pg, book, tmp_path)["story_id"] != legacy

    def test_same_identifier_and_title_with_different_text_is_a_new_story(self, pg, tmp_path):
        legacy = _legacy(pg, [(0, f"old {LONG}", None, False)], title="Saga")
        book = Book(tmp_path, "a", "s", [chapter(0, text(f"new {LONG}"))],
                    identifier="chapter1", title="Saga")
        book.source = book.source.rename(book.dir / "saga.epub")
        assert load(pg, book, tmp_path)["story_id"] != legacy


PARAGRAPHS = [f"Paragraph {i}: \u201cStay,\u201d the keeper\u2019s voice said. " + "Ships passed the point. " * 8
              for i in range(4)]


def _space_joined(paragraphs):
    """The legacy extractor's shape: the whole chapter in one line, straight or curly as found."""
    return " ".join(" ".join(paragraphs).split())


class TestWhitespaceInsensitiveAdoption:
    """The legacy extractor space-joined chapters; today's keeps paragraph breaks."""

    @pytest.mark.parametrize("straight_quotes", [False, True])
    def test_a_space_joined_story_is_adopted_by_a_paragraph_extraction(self, pg, tmp_path,
                                                                        straight_quotes):
        old = _space_joined(PARAGRAPHS)
        if straight_quotes:
            old = old.replace("\u201c", '"').replace("\u201d", '"').replace("\u2019", "'")
        legacy = _legacy(pg, [(0, old, None, False)], title="Saga")
        new = "\n\n".join(PARAGRAPHS).replace(" ", "\u00a0", 3)
        book = Book(tmp_path, "a", "s", [chapter(0, text(new))], title="Saga")

        assert load(pg, book, tmp_path, client=FakeGemini())["story_id"] == legacy
        assert value(pg, "SELECT COUNT(*) FROM stories") == 1

    def test_a_story_with_split_drop_caps_and_punctuation_is_adopted(self, pg, tmp_path):
        """The old extractor put a space between every inline element: "W hen", "splash , the"."""
        new = "\n\n".join(PARAGRAPHS)
        old = _space_joined(PARAGRAPHS).replace("Paragraph", "P aragraph").replace(",", " ,")
        legacy = _legacy(pg, [(0, old, None, False)], title="Saga")
        book = Book(tmp_path, "a", "s", [chapter(0, text(new))], title="Saga")

        assert load(pg, book, tmp_path, client=FakeGemini())["story_id"] == legacy

    def test_a_row_another_load_is_adopting_is_not_adopted_twice(self, pg):
        text_ = "\n\n".join(PARAGRAPHS)
        _legacy(pg, [(0, text_, None, False)], title="Saga")
        data = {"identifier": "chapter1", "title": "Saga", "chapters": [{"text": text_}]}
        options = StoryOptions(content_type="novel", source_sha256="b" * 64)
        other = psycopg2.connect(pg.dsn, password=os.environ["DB_PASSWORD"])
        found = []

        def second_load():
            with other, other.cursor() as cur:
                found.append(find_story(cur, data, options))

        with pg, pg.cursor() as first:
            assert find_story(first, data, options)
            first.execute("UPDATE stories SET external_id = %s", ("sha256:" + "a" * 64,))
            thread = threading.Thread(target=second_load)
            thread.start()
            thread.join(0.5)
            assert thread.is_alive()  # waiting for the first load's row
        thread.join(10)
        other.close()
        assert found == [None]

    def test_boilerplate_overlap_in_another_shape_does_not_adopt(self, pg, tmp_path):
        front = _space_joined(PARAGRAPHS)
        legacy = _legacy(pg, [(0, front, None, True), (1, "All rights reserved.", None, False),
                              (2, f"old {LONG}", None, False)])
        book = Book(tmp_path, "a", "s", [chapter(0, text("\n\n".join(PARAGRAPHS)), front=True),
                                         chapter(1, text("All rights\n\nreserved.")),
                                         chapter(2, text(f"new {LONG}"))])
        assert load(pg, book, tmp_path)["story_id"] != legacy

    def test_whitespace_does_not_make_a_short_chapter_evidence(self, pg, tmp_path):
        words = ["The fleet was gone."] * 10
        legacy = _legacy(pg, [(0, " ".join(words), None, False)])
        padded = ("\n" * 40).join(words)
        assert len(padded) > 500
        book = Book(tmp_path, "a", "s", [chapter(0, text(padded))])
        assert load(pg, book, tmp_path)["story_id"] != legacy


class TestMissingImages:
    def test_a_missing_images_folder_fails_before_writing_anything(self, pg, tmp_path, monkeypatch):
        book = Book(tmp_path, "a", "s", [chapter(1, text(PROSE), image("p.png")),
                                         chapter(2, image("q.png"))])
        load(pg, book, tmp_path, "--tag-images", client=FakeGemini())
        query = ("SELECT s.updated_at, c.chapter_id, b.block_id, b.image_src, a.asset_id, "
                 "a.first_chapter_order FROM stories s JOIN chapters c USING (story_id) "
                 "JOIN chapter_blocks b USING (chapter_id) LEFT JOIN assets a ON a.href = b.image_src "
                 "ORDER BY c.chapter_order, b.block_index")
        before = rows(pg, query)
        shutil.rmtree(book.dir / "imgs")

        monkeypatch.setattr(sys, "argv", ["load_to_db.py", str(book.json), "--source-path",
                                          str(book.source), "--data-dir", str(tmp_path / "data")])
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.setattr(load_to_db, "load_dotenv", lambda: None)
        with pytest.raises(SystemExit) as exit_info:
            load_to_db.main()
        assert exit_info.value.code == 1
        assert rows(pg, query) == before

        with pytest.raises(LoadError, match=r"2 image file\(s\).*imgs/p.png"):
            load(pg, book, tmp_path)

    def test_a_new_story_is_not_created(self, pg, tmp_path):
        book = Book(tmp_path, "a", "s", [chapter(0, image("p.png"))])
        shutil.rmtree(book.dir / "imgs")
        with pytest.raises(LoadError):
            load(pg, book, tmp_path)
        assert value(pg, "SELECT COUNT(*) FROM stories") == 0
