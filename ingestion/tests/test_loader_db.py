"""The loader against a real, migrated Postgres (set TEST_DATABASE_URL)."""

import psycopg2
import pytest

from ingestion import gemini
from ingestion.loader.chapters import LoadError
from ingestion.tests.conftest import _MIGRATIONS, up_sql
from ingestion.tests.loader_fixtures import (
    Book, FakeGemini, chapter, chapters_of, image, load, rows, text, value,
)

PROSE = "The lantern flickered over the harbour wall all night."
LATER = "Morning came and the fleet was nowhere to be seen."

_REAL_CONNECT_USAGE = gemini._connect_usage


@pytest.fixture(autouse=True)
def _no_backoff(monkeypatch):
    monkeypatch.setattr(gemini.time, "sleep", lambda _: None)


def _three(tmp_path, name="a", source="v1"):
    return Book(tmp_path, name, source,
                [chapter(0, text(PROSE)), chapter(1, text(LATER)), chapter(2, text(PROSE + LATER))])


def _summarise(conn, story_id):
    with conn, conn.cursor() as cur:
        cur.execute("INSERT INTO chapter_summaries (story_id, up_to_chapter, summary_text, model) "
                    "VALUES (%s, 1, 's', 'm')", (story_id,))
        for order in (0, 1, 2):
            cur.execute("INSERT INTO kg_extraction_runs (story_id, chapter_order, model, status) "
                        "VALUES (%s, %s, 'm', 'succeeded')", (story_id, order))


def _summaries(conn, story_id):
    return value(conn, "SELECT COUNT(*) FROM chapter_summaries WHERE story_id = %s", story_id)


def _run_orders(conn, story_id):
    return [r[0] for r in rows(conn, "SELECT chapter_order FROM kg_extraction_runs "
                                     "WHERE story_id = %s ORDER BY 1", story_id)]


class TestMigration:
    def test_is_idempotent_and_hrefs_are_unique_per_story_only(self, pg):
        migration = next(_MIGRATIONS.glob("1700000000011_*.sql"))
        with pg, pg.cursor() as cur:
            cur.execute(up_sql(migration))
        constraints = [r[0] for r in rows(pg, "SELECT conname FROM pg_constraint "
                                              "WHERE conrelid = 'assets'::regclass")]
        assert "assets_href_key" not in constraints

    def test_schema_sql_matches(self, pg):
        with pg.cursor() as cur:
            cur.execute("CREATE SCHEMA mirror; SET LOCAL search_path = mirror, public")
            cur.execute((_MIGRATIONS.parent / "schema.sql").read_text())
            cur.execute("""SELECT conname FROM pg_constraint WHERE conrelid = 'mirror.assets'::regclass""")
            assert ("assets_href_key",) not in cur.fetchall()
            cur.execute("""SELECT table_name, column_name FROM information_schema.columns
                           WHERE table_schema = 'mirror' AND column_name IN
                                 ('source_sha256', 'source_path', 'content_hash')""")
            assert {("stories", "source_sha256"), ("stories", "source_path"),
                    ("kg_extraction_runs", "content_hash")} <= set(cur.fetchall())
        pg.rollback()


class TestIdentity:
    def test_same_file_name_different_content_is_two_stories(self, pg, tmp_path):
        first = load(pg, Book(tmp_path, "a", "alpha", [chapter(0, text(PROSE))]), tmp_path)
        second = load(pg, Book(tmp_path, "b", "beta", [chapter(0, text(LATER))]), tmp_path)
        assert first["story_id"] != second["story_id"]
        assert value(pg, "SELECT COUNT(*) FROM stories") == 2
        assert value(pg, "SELECT aggregated_text FROM chapters WHERE story_id = %s",
                     first["story_id"]) == PROSE

    def test_same_file_again_is_the_same_story_and_writes_nothing(self, pg, tmp_path):
        book = _three(tmp_path)
        first = load(pg, book, tmp_path)
        _summarise(pg, first["story_id"])
        again = load(pg, book, tmp_path)
        assert again["story_id"] == first["story_id"]
        assert (again["chapters_written"], again["chapters_skipped"]) == (0, 3)
        assert _summaries(pg, first["story_id"]) == 1
        external_id, sha = rows(pg, "SELECT external_id, source_sha256 FROM stories")[0]
        assert external_id == f"sha256:{sha}"

    def test_without_a_source_path_the_json_is_hashed_never_the_name(self, pg, tmp_path):
        load(pg, Book(tmp_path, "a", "x", [chapter(0, text(PROSE))]), tmp_path, source=False)
        load(pg, Book(tmp_path, "b", "x", [chapter(0, text(LATER))]), tmp_path, source=False)
        assert value(pg, "SELECT COUNT(*) FROM stories WHERE external_id LIKE 'sha256:%%'") == 2

    def test_volume_from_hint_then_flag_and_series_on_insert(self, pg, tmp_path):
        book = Book(tmp_path, "a", "v", [chapter(0, text(PROSE))],
                    title="Saga - Volume 2", volume_number_hint=2)
        story = load(pg, book, tmp_path)["story_id"]
        query = "SELECT volume_number, series_title FROM stories WHERE story_id = %s"
        assert rows(pg, query, story) == [(2, "Saga")]
        load(pg, book, tmp_path, "--volume-number", "5", "--series-title", "The Saga")
        assert rows(pg, query, story) == [(5, "The Saga")]
        load(pg, book, tmp_path)  # a hint never overrides what is already there
        assert rows(pg, query, story) == [(5, "The Saga")]


class TestPreChunkingStory:
    """Review Focus 1: a legacy row is adopted, re-chunked, and ends with one vector per block."""

    def _legacy(self, pg, body, content_hash):
        with pg, pg.cursor() as cur:
            cur.execute("INSERT INTO stories (external_id, title, epub_path) "
                        "VALUES ('chapter1', 'chapter1', 'dataset/old.epub') RETURNING story_id")
            story = cur.fetchone()[0]
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, content_hash) "
                        "VALUES (%s, 0, 'Chapter 0', %s, %s) RETURNING chapter_id",
                        (story, body, content_hash))
            chapter_id = cur.fetchone()[0]
            cur.execute("INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content) "
                        "VALUES (%s, 0, 'text', %s) RETURNING block_id", (chapter_id, body))
            cur.execute("INSERT INTO block_embeddings (block_id, model, dimensions, vector) "
                        "VALUES (%s, %s, 1536, %s)",
                        (cur.fetchone()[0], gemini.EMBEDDING_MODEL + "/1536", str([0.1] * 1536)))
        return str(story)

    @pytest.mark.parametrize("stored_hash", [None, "matching"])
    def test_rechunked_with_exactly_one_vector_per_block(self, pg, tmp_path, stored_hash):
        body = "\n\n".join(f"Paragraph {i} " + "word " * 80 for i in range(12))
        chap = chapter(0, text(body))
        if stored_hash:  # an unchanged hash must not hide over-long blocks
            from ingestion.loader.chapters import chapter_content_hash
            stored_hash = chapter_content_hash(chap)
        legacy = self._legacy(pg, body, stored_hash)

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
        legacy = self._legacy(pg, PROSE, None)
        result = load(pg, Book(tmp_path, "a", "new", [chapter(0, text(LATER))]), tmp_path)
        assert result["story_id"] != legacy
        assert value(pg, "SELECT aggregated_text FROM chapters WHERE story_id = %s", legacy) == PROSE


class TestImages:
    """Review Focus 2: two uploads with the same image path never affect each other."""

    def test_two_stories_same_href_keep_their_own_asset(self, pg, tmp_path):
        client = FakeGemini()
        books = [Book(tmp_path, n, n, [chapter(1, image("page_001.png"))]) for n in ("a", "b")]
        ids = [load(pg, b, tmp_path, "--tag-images", client=client)["story_id"] for b in books]
        found = rows(pg, "SELECT story_id, href, visual_description, first_chapter_order FROM assets")
        assert {r[0] for r in found} == set(ids)
        assert len({r[1] for r in found}) == 1  # identical bytes, identical href
        assert [r[3] for r in found] == [1, 1]
        for story in ids:
            href = found[0][1]
            assert (tmp_path / "data" / "stories" / story / href).is_file()
            assert value(pg, "SELECT image_src FROM chapter_blocks cb JOIN chapters c USING (chapter_id) "
                             "WHERE c.story_id = %s", story) == href
        assert value(pg, "SELECT COUNT(*) FROM asset_embeddings") == 2

    def test_front_matter_images_stay_hidden_and_untagged(self, pg, tmp_path):
        book = Book(tmp_path, "a", "s", [
            chapter(0, image("insert.png"), image("both.png"), front=True),
            chapter(1, text(PROSE)),
            chapter(2, image("both.png"), image("later.png")),
            chapter(3, image("later.png")),
        ])
        load(pg, book, tmp_path, "--tag-images", client=FakeGemini())
        found = dict(rows(pg, "SELECT visual_description, first_chapter_order FROM assets "
                              "WHERE visual_description IS NOT NULL"))
        assert found == {"imgs/both.png": 2, "imgs/later.png": 2}
        assert value(pg, "SELECT COUNT(*) FROM assets WHERE first_chapter_order IS NULL") == 1

    def test_an_asset_moved_later_or_removed_is_re_anchored(self, pg, tmp_path):
        book = Book(tmp_path, "a", "s", [chapter(1, image("p.png")), chapter(2, text(PROSE))])
        load(pg, book, tmp_path)
        load(pg, book.rewrite([chapter(1, text(LATER)), chapter(2, image("p.png"))]), tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") == 2
        load(pg, book.rewrite([chapter(1, text(LATER))]), tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") is None


class TestDiff:
    def test_removed_tail_is_deleted_and_caches_invalidated(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path, client=FakeGemini())["story_id"]
        _summarise(pg, story)
        result = load(pg, book.rewrite([chapter(0, text(PROSE)), chapter(1, text(LATER))]), tmp_path)
        assert result["chapters_removed"] == 1
        assert [o for o, _ in chapters_of(pg, story)] == [0, 1]
        assert _summaries(pg, story) == 0
        assert _run_orders(pg, story) == [0, 1]

    def test_a_changed_chapter_drops_summaries_and_only_its_extraction_run(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        _summarise(pg, story)
        chapters = book.data["chapters"]
        result = load(pg, book.rewrite([chapters[0], chapter(1, text("Rewritten entirely.")), chapters[2]]),
                      tmp_path)
        assert (result["chapters_written"], result["chapters_skipped"]) == (1, 2)
        assert _summaries(pg, story) == 0
        assert _run_orders(pg, story) == [0, 2]

    def test_append_mode_never_rewrites_or_removes(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        result = load(pg, book.rewrite([chapter(1, text("changed")), chapter(3, text(LATER))]),
                      tmp_path, "--mode", "append")
        assert (result["chapters_written"], result["chapters_removed"]) == (1, 0)
        assert [o for o, _ in chapters_of(pg, story)] == [0, 1, 2, 3]

    @pytest.mark.parametrize("bad", [[], [chapter(0, text(PROSE)), chapter(0, text(LATER))]])
    def test_an_empty_or_ambiguous_file_deletes_nothing(self, pg, tmp_path, bad):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        with pytest.raises(LoadError):
            load(pg, book.rewrite(bad), tmp_path)
        assert len(chapters_of(pg, story)) == 3


class TestAppendToStory:
    """Review Focus 3 (loader half): lands at N+1, stored, embedded, summaries invalidated."""

    def _extra(self, tmp_path):
        return Book(tmp_path, "extra", "more", [chapter(0, text("A brand new chapter arrives."),
                                                        image("new.png"), title="New")])

    def test_places_at_max_plus_one(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        _summarise(pg, story)
        result = load(pg, self._extra(tmp_path), tmp_path, "--append-to-story", story, client=FakeGemini())
        assert result["story_id"] == story and result["mode"] == "append-to-story"
        assert chapters_of(pg, story)[-1] == (3, "New")
        assert result["embedded"] == result["text_blocks"] == 4
        assert _summaries(pg, story) == 0
        order, href = rows(pg, "SELECT first_chapter_order, href FROM assets")[0]
        assert order == 3 and (tmp_path / "data" / "stories" / story / href).is_file()

    def test_a_retry_does_not_append_twice_and_re_ingest_keeps_it(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        extra = self._extra(tmp_path)
        load(pg, extra, tmp_path, "--append-to-story", story)
        retry = load(pg, extra, tmp_path, "--append-to-story", story, client=FakeGemini())
        assert retry["chapters_written"] == 0 and retry["embedded"] == retry["text_blocks"]
        load(pg, book, tmp_path)
        assert [o for o, _ in chapters_of(pg, story)] == [0, 1, 2, 3]

    def test_diff_refuses_to_overwrite_an_appended_chapter(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        load(pg, self._extra(tmp_path), tmp_path, "--append-to-story", story)
        longer = book.rewrite(book.data["chapters"] + [chapter(3, text("From the file."))])
        with pytest.raises(LoadError, match="appended"):
            load(pg, longer, tmp_path)
        assert chapters_of(pg, story)[-1] == (3, "New")
        load(pg, longer, tmp_path, "--mode", "replace")
        assert chapters_of(pg, story)[-1] == (3, "Chapter 3")

    def test_needs_exactly_one_chapter_and_an_existing_story(self, pg, tmp_path):
        with pytest.raises(LoadError, match="exactly one"):
            load(pg, _three(tmp_path), tmp_path, "--append-to-story", "0" * 32)
        with pytest.raises(LoadError, match="No story"):
            load(pg, self._extra(tmp_path), tmp_path, "--append-to-story", "0" * 32)


class TestEmbeddingResume:
    def _many(self, tmp_path):
        return Book(tmp_path, "a", "s",
                    [chapter(0, *[text(f"Block number {i} of the tale.") for i in range(150)])])

    def test_rate_limit_stops_without_per_block_calls_then_resumes_only_missing(self, pg, tmp_path):
        book = self._many(tmp_path)
        limited = FakeGemini(fail_with=429, succeed_first=1)
        result = load(pg, book, tmp_path, client=limited)
        assert (result["embedded"], result["text_blocks"]) == (100, 150)
        assert "rate limit" in result["message"]
        assert limited.calls == 1 + gemini.MAX_ATTEMPTS  # one good batch, one batch's retries

        healthy = FakeGemini()
        resumed = load(pg, book, tmp_path, client=healthy)
        assert resumed["embedded"] == resumed["text_blocks"] == 150
        assert len(healthy.embedded) == 50 and "message" not in resumed

    def test_other_errors_fall_back_to_single_blocks(self, pg, tmp_path):
        client = FakeGemini(fail_with=400, succeed_first=0)
        result = load(pg, _three(tmp_path), tmp_path, client=client)
        assert result["embedded"] == 0 and client.calls == 4  # the batch, then three singles
        assert "failed to embed" in result["message"]

    def test_no_api_key_keeps_the_content(self, pg, tmp_path):
        result = load(pg, _three(tmp_path), tmp_path)
        assert (result["embedded"], result["text_blocks"]) == (0, 3)
        assert "GEMINI_API_KEY" in result["message"]


class TestUsage:
    def test_rows_carry_the_story_id(self, pg, tmp_path, monkeypatch):
        monkeypatch.setattr(gemini, "_connect_usage", _REAL_CONNECT_USAGE)
        story = load(pg, _three(tmp_path), tmp_path, client=FakeGemini())["story_id"]
        assert [r[0] for r in rows(pg, "SELECT story_id FROM llm_usage")] == [story]
        gemini._usage_conn.close()

    def test_a_usage_failure_does_not_roll_back_content(self, pg, tmp_path, monkeypatch):
        def down():
            raise psycopg2.OperationalError("usage db down")
        monkeypatch.setattr(gemini, "_connect_usage", down)
        result = load(pg, _three(tmp_path), tmp_path, client=FakeGemini())
        assert result["embedded"] == 3
        assert value(pg, "SELECT COUNT(*) FROM chapters") == 3
