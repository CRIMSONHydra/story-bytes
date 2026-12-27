"""The loader against a real, migrated Postgres (set TEST_DATABASE_URL). See also test_loader_legacy."""

import json
import psycopg2
import pytest

from ingestion import gemini
from ingestion.graph import writer
from ingestion.loader.chapters import LoadError, chapter_content_hash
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


_GRAPH_COLUMNS = [
    ("kg_entities", "first_chapter_order"), ("kg_entity_aliases", "first_chapter_order"),
    ("kg_entity_states", "chapter_order"), ("kg_relationships", "valid_from_chapter"),
    ("kg_relationships", "valid_to_chapter"), ("kg_events", "chapter_order"),
    ("kg_plot_threads", "first_chapter_order"), ("kg_thread_beats", "chapter_order"),
    ("kg_evidence", "chapter_order"), ("kg_foreshadow_links", "payoff_chapter_order"),
    ("entity_appearance_facts", "chapter_order"),
]
_ALL_LATER = {"kg_foreshadow_links"}  # every link needs a later payoff chapter


def _seed_graph(conn, story_id):
    """One row per graph table at chapter 0, and at the chapters about to be removed."""
    with conn, conn.cursor() as cur:
        early = writer.upsert_entity(cur, story_id, "Early", "character", None, 0)
        for order in (0, 1, 2):
            other = writer.upsert_entity(cur, story_id, f"N{order}", "character", None, order) if order else early
            writer.add_aliases(cur, early, [f"alias{order}"], order)
            state = writer.add_state(cur, early, order, "d", None)
            writer.add_evidence(cur, story_id, "state", state, order, None, "q")
            writer.add_event(cur, story_id, order, f"ev{order}", None, None, [early])
            thread = writer.upsert_thread(cur, story_id, f"t{order}", order)
            writer.add_thread_beat(cur, thread, order, "setup", "d")
            cur.execute("INSERT INTO entity_appearance_facts (entity_id, chapter_order, fact_type, value) "
                        "VALUES (%s, %s, 'hair', 'v')", (early, order))
            if order:
                writer.add_relationship(cur, story_id, early, other, "knows", None, "new", order)
            writer.mark_run(cur, story_id, order, "graph", "m", 2, "succeeded", content_hash="h")
        friend = writer.upsert_entity(cur, story_id, "Friend", "character", None, 0)
        writer.add_relationship(cur, story_id, early, friend, "trusts", None, "new", 0)
        writer.add_relationship(cur, story_id, early, friend, "trusts", None, "ended", 2)
        writer.insert_foreshadow_link(cur, story_id, {
            "setup_chapter_order": 0, "payoff_chapter_order": 2, "setup_summary": "s",
            "emphasis_hint": "h", "payoff_summary": "p", "extraction_model": "m"})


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

    def test_names_the_story_before_the_result(self, pg, tmp_path, capsys):
        result = load(pg, _three(tmp_path), tmp_path)
        events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
        assert {"event": "progress", "stage": "story", "story_id": result["story_id"]} in events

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

    def test_cleared_series_and_volume_stay_cleared_on_reload(self, pg, tmp_path):
        book = Book(tmp_path, "a", "v", [chapter(0, text(PROSE))],
                    title="Saga - Volume 2", volume_number_hint=2)
        story = load(pg, book, tmp_path)["story_id"]
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE stories SET volume_number = NULL, series_title = NULL WHERE story_id = %s", (story,))
        load(pg, book, tmp_path)
        query = "SELECT volume_number, series_title FROM stories WHERE story_id = %s"
        assert rows(pg, query, story) == [(None, None)]


class TestSeriesLinks:
    """Moving a volume can turn a link's evidence into a later reveal, so re-ingest drops the links."""

    def _linked(self, pg, tmp_path):
        """A loaded volume 2 whose Aria is linked to volume 1's, and a linked pair elsewhere."""
        book = Book(tmp_path, "a", "v", [chapter(0, text(PROSE))], title="Saga - Volume 2", volume_number_hint=2)
        current = load(pg, book, tmp_path)["story_id"]
        with pg, pg.cursor() as cur:
            def story(series, number):
                cur.execute("INSERT INTO stories (title, series_title, volume_number) VALUES ('s', %s, %s) "
                            "RETURNING story_id", (series, number))
                return cur.fetchone()[0]

            def link(one, two):
                ids = [writer.upsert_entity(cur, s, "Aria", "character", None, 0) for s in (one, two)]
                cur.execute("INSERT INTO kg_entity_links (entity_a, entity_b) VALUES (%s, %s)", sorted(ids))
                cur.execute("UPDATE kg_entities SET series_root_id = %s WHERE entity_id = %s", ids)

            link(story("Saga", 1), current)
            link(story("Other", 1), story("Other", 2))
        return book

    def _counts(self, pg):
        return (value(pg, "SELECT COUNT(*) FROM kg_entity_links"),
                value(pg, "SELECT COUNT(*) FROM kg_entities WHERE series_root_id IS NOT NULL"))

    @pytest.mark.parametrize("flags", [("--volume-number", "5"), ("--series-title", "Elsewhere")])
    def test_a_changed_number_or_series_drops_that_series_links(self, pg, tmp_path, flags):
        book = self._linked(pg, tmp_path)
        load(pg, book, tmp_path, *flags)
        assert self._counts(pg) == (1, 1)

    def test_an_unchanged_reingest_keeps_them(self, pg, tmp_path):
        book = self._linked(pg, tmp_path)
        load(pg, book, tmp_path, "--volume-number", "2")
        assert self._counts(pg) == (2, 2)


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


def _anchors(pg) -> dict:
    """{image name: first_chapter_order}, named after the file the block came from."""
    return dict(rows(pg, "SELECT visual_description, first_chapter_order FROM assets"))


def _illustrated(tmp_path, gallery: str = "Character Design Concept Gallery") -> Book:
    return Book(tmp_path, "a", "s", [
        chapter(0, image("cover.png"), front=True, title="Cover"),
        chapter(1, image("insert.png"), image("seen.png"), front=True, title="Color Inserts"),
        chapter(2, text(PROSE)),
        chapter(5, image("seen.png")),
        chapter(6, image("gallery.png"), title=gallery),
        chapter(7, image("news.png"), front=True, title="Newsletter"),
    ])


class TestIllustrations:
    """Colour-insert images unlock at the end of the volume; galleries are ordinary chapters."""

    def test_anchors(self, pg, tmp_path):
        load(pg, _illustrated(tmp_path), tmp_path, "--tag-images", client=FakeGemini())
        # Hidden assets are never described, so look them all up by href through their blocks.
        found = dict(rows(pg, """SELECT c.title || ':' || cb.block_index, a.first_chapter_order
                                 FROM assets a JOIN chapter_blocks cb ON cb.image_src = a.href
                                 JOIN chapters c USING (chapter_id)"""))
        assert found == {
            "Cover:0": None,
            "Color Inserts:0": 6,
            "Color Inserts:1": 5,
            "Chapter 5:0": 5,
            "Character Design Concept Gallery:0": 6,
            "Newsletter:0": None,
        }
        assert _anchors(pg)["imgs/insert.png"] == 6

    def test_a_reload_changes_nothing(self, pg, tmp_path):
        book = _illustrated(tmp_path)
        load(pg, book, tmp_path, "--tag-images", client=FakeGemini())
        query = "SELECT asset_id, first_chapter_order FROM assets ORDER BY asset_id"
        before = rows(pg, query)
        load(pg, book, tmp_path)
        assert rows(pg, query) == before

    def test_enrichment_is_dropped_only_when_an_anchor_moves_earlier(self, pg, tmp_path):
        def enrich():
            with pg, pg.cursor() as cur:
                cur.execute("""UPDATE assets SET enriched_metadata = '{"characters": ["x"]}'""")

        def state():
            return rows(pg, "SELECT first_chapter_order, enriched_metadata FROM assets")

        book = Book(tmp_path, "a", "s", [chapter(1, text(PROSE)), chapter(2, image("p.png"))])
        load(pg, book, tmp_path)
        enrich()
        load(pg, book, tmp_path)
        assert state() == [(2, {"characters": ["x"]})]
        # A re-load finds an earlier use.
        load(pg, book.rewrite([chapter(1, image("p.png")), chapter(2, image("p.png"))]), tmp_path)
        assert state() == [(1, None)]
        enrich()
        load(pg, book.rewrite([chapter(1, text(LATER)), chapter(2, image("p.png"))]), tmp_path)
        assert state() == [(2, {"characters": ["x"]})]

    def test_a_reload_keeps_enrichment_when_the_reader_flagged_the_last_chapter(self, pg, tmp_path):
        book = _illustrated(tmp_path)
        load(pg, book, tmp_path)
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE chapters SET is_front_matter = TRUE WHERE chapter_order = 6")
        load(pg, book, tmp_path)
        with pg, pg.cursor() as cur:
            cur.execute("""UPDATE assets SET enriched_metadata = '{"characters": ["x"]}'""")
        load(pg, book, tmp_path)
        assert value(pg, "SELECT COUNT(*) FROM assets WHERE enriched_metadata IS NULL") == 0

    def _ending_in(self, tmp_path, last_is_front: bool) -> Book:
        return Book(tmp_path, "a", "s", [
            chapter(0, image("insert.png"), front=True, title="Color Inserts"),
            chapter(1, text(PROSE)),
            chapter(2, text(LATER), front=last_is_front, title="Newsletter" if last_is_front else None),
        ])

    @staticmethod
    def _fail_at(monkeypatch, order: int) -> None:
        from ingestion.loader import chapters as loader_chapters

        real = loader_chapters.insert_chapter

        def insert(cursor, story_id, data, *args):
            if data["order"] == order:
                raise RuntimeError("interrupted")
            real(cursor, story_id, data, *args)

        monkeypatch.setattr(loader_chapters, "insert_chapter", insert)

    def test_front_matter_becoming_story_never_unlocks_inserts_early(self, pg, tmp_path, monkeypatch):
        load(pg, self._ending_in(tmp_path, True), tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") == 1
        with monkeypatch.context() as patch:
            self._fail_at(patch, 2)
            with pytest.raises(RuntimeError):
                load(pg, self._ending_in(tmp_path, False), tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") is None  # hidden until the load finishes
        load(pg, self._ending_in(tmp_path, False), tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") == 2

    def test_replace_over_a_flagged_last_chapter_never_unlocks_inserts_early(self, pg, tmp_path, monkeypatch):
        book = self._ending_in(tmp_path, False)
        load(pg, book, tmp_path)
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE chapters SET is_front_matter = TRUE WHERE chapter_order = 2")
        with monkeypatch.context() as patch:
            self._fail_at(patch, 2)
            with pytest.raises(RuntimeError):
                load(pg, book, tmp_path, "--mode", "replace")
        assert value(pg, "SELECT first_chapter_order FROM assets") is None  # hidden until the load finishes
        load(pg, book, tmp_path, "--mode", "replace")
        assert value(pg, "SELECT first_chapter_order FROM assets") == 2

    def test_an_image_shared_with_other_front_matter_stays_hidden(self, pg, tmp_path):
        book = Book(tmp_path, "a", "s", [
            chapter(0, image("logo.png"), front=True, title="Cover"),
            chapter(1, image("logo.png"), front=True, title="Color Inserts"),
            chapter(2, text(PROSE)),
        ])
        load(pg, book, tmp_path)
        assert value(pg, "SELECT first_chapter_order FROM assets") is None

    def test_an_appended_chapter_moves_the_end_of_the_volume(self, pg, tmp_path):
        story = load(pg, _illustrated(tmp_path), tmp_path)["story_id"]
        extra = Book(tmp_path, "b", "more", [chapter(0, text("A wholly new chapter arrived."))])
        load(pg, extra, tmp_path, "--append-to-story", story)
        assert value(pg, "SELECT COUNT(*) FROM assets WHERE first_chapter_order = 8") == 1

    def test_inserts_never_unlock_at_a_partial_end(self, pg, tmp_path, monkeypatch):
        from ingestion.loader import chapters as loader_chapters

        real = loader_chapters.insert_chapter

        def stop_at_chapter_five(cursor, story_id, data, *args):
            if data["order"] == 5:
                raise RuntimeError("interrupted")
            real(cursor, story_id, data, *args)

        monkeypatch.setattr(loader_chapters, "insert_chapter", stop_at_chapter_five)
        with pytest.raises(RuntimeError):
            load(pg, _illustrated(tmp_path), tmp_path)
        # Only chapter 2 is in: the insert waits for the volume's real end.
        assert value(pg, """SELECT a.first_chapter_order FROM assets a
                            JOIN chapter_blocks cb ON cb.image_src = a.href
                            WHERE cb.block_index = 0 AND cb.chapter_id IN
                                (SELECT chapter_id FROM chapters WHERE title = 'Color Inserts')""") is None

    def test_an_append_after_an_interrupted_load_keeps_inserts_hidden(self, pg, tmp_path, monkeypatch):
        book = _illustrated(tmp_path)
        with monkeypatch.context() as patch:
            self._fail_at(patch, 5)
            with pytest.raises(RuntimeError):
                load(pg, book, tmp_path)
        story = value(pg, "SELECT story_id FROM stories")
        extra = Book(tmp_path, "b", "more", [chapter(0, text("A wholly new chapter arrived."))])
        load(pg, extra, tmp_path, "--append-to-story", story)
        insert = """SELECT a.first_chapter_order FROM assets a JOIN chapter_blocks cb ON cb.image_src = a.href
                    JOIN chapters c USING (chapter_id) WHERE c.title = 'Color Inserts' AND cb.block_index = 0"""
        assert value(pg, insert) is None
        assert value(pg, "SELECT COUNT(*) FROM chapters WHERE metadata ? 'load_pending'") > 0

    def test_a_finished_load_leaves_no_mark(self, pg, tmp_path):
        load(pg, _illustrated(tmp_path), tmp_path)
        assert value(pg, "SELECT COUNT(*) FROM chapters WHERE metadata ? 'load_pending'") == 0

    def test_a_character_page_appended_as_front_matter_is_not_appended_twice(self, pg, tmp_path):
        story = load(pg, _illustrated(tmp_path), tmp_path)["story_id"]
        page = chapter(0, image("cast.png"), title="Characters")
        extra = Book(tmp_path, "b", "cast", [page])
        load(pg, extra, tmp_path, "--append-to-story", story)
        with pg, pg.cursor() as cur:  # as appended before character pages became ordinary chapters
            old = chapter_content_hash({**page, "is_front_matter": True})
            cur.execute("UPDATE chapters SET content_hash = %s WHERE title = 'Characters'", (old,))
        assert load(pg, extra, tmp_path, "--append-to-story", story)["chapters_written"] == 0


class TestCharacterPages:
    GALLERY = "Character Design Concept Gallery"

    def _old_json(self, tmp_path) -> Book:
        """As extracted before character pages became ordinary chapters."""
        return Book(tmp_path, "a", "s", [
            chapter(0, text(PROSE)),
            chapter(1, image("gallery.png"), front=True, title=self.GALLERY),
        ])

    def test_an_old_flag_is_cleared_and_the_images_anchored(self, pg, tmp_path):
        book = self._old_json(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        assert value(pg, "SELECT is_front_matter FROM chapters WHERE title = %s", self.GALLERY) is False
        assert value(pg, "SELECT first_chapter_order FROM assets") == 1
        again = load(pg, book, tmp_path)
        assert (again["story_id"], again["chapters_written"]) == (story, 0)

    def test_character_pages_are_appended_with_the_chapter_in_file_order(self, pg, tmp_path):
        story = load(pg, _three(tmp_path), tmp_path)["story_id"]
        extra = Book(tmp_path, "b", "more", [
            chapter(0, image("cast.png"), front=True, title="Characters"),
            chapter(1, text("A wholly new chapter arrived."), title="The Gate"),
        ])
        result = load(pg, extra, tmp_path, "--append-to-story", story)
        assert (result["chapters_written"], result["chapters_skipped"]) == (2, 0)
        assert rows(pg, """SELECT chapter_order, title, is_front_matter FROM chapters
                           WHERE chapter_order > 2 ORDER BY 1""") == [
            (3, "Characters", False), (4, "The Gate", False)]
        assert value(pg, "SELECT first_chapter_order FROM assets") == 3
        again = load(pg, extra, tmp_path, "--append-to-story", story)
        assert (again["chapters_written"], again["chapters_skipped"]) == (0, 2)
        assert value(pg, "SELECT COUNT(*) FROM chapters") == 5

    def test_character_pages_alone_are_appended(self, pg, tmp_path):
        story = load(pg, _three(tmp_path), tmp_path)["story_id"]
        extra = Book(tmp_path, "b", "more", [
            chapter(0, image("cast.png"), title="Characters"),
            chapter(1, image("more.png"), title="Character Gallery"),
        ])
        assert load(pg, extra, tmp_path, "--append-to-story", story)["chapters_written"] == 2

    def test_two_story_chapters_are_still_refused(self, pg, tmp_path):
        story = load(pg, _three(tmp_path), tmp_path)["story_id"]
        extra = Book(tmp_path, "b", "more", [
            chapter(0, text("One new chapter here.")), chapter(1, text("Another new one.")),
            chapter(2, image("cast.png"), title="Characters"),
        ])
        with pytest.raises(LoadError, match="JSON has 2"):
            load(pg, extra, tmp_path, "--append-to-story", story)
        assert value(pg, "SELECT COUNT(*) FROM chapters") == 3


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

    @pytest.mark.parametrize("flags", [(), ("--mode", "replace")])
    def test_removed_chapters_take_their_graph_rows_with_them(self, pg, tmp_path, flags):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        _seed_graph(pg, story)
        load(pg, book.rewrite([chapter(0, text(PROSE))]), tmp_path, *flags)
        assert rows(pg, "SELECT canonical_name, first_chapter_order FROM kg_entities ORDER BY 1") == [("Early", 0), ("Friend", 0)]
        for table, column in _GRAPH_COLUMNS:
            assert value(pg, f"SELECT COUNT(*) FROM {table} WHERE {column} > 0") == 0, table
            assert value(pg, f"SELECT COUNT(*) FROM {table}") >= 1 or table in _ALL_LATER, table
        assert _run_orders(pg, story) == ([] if flags else [0])  # replace rewrites, so re-extracts, chapter 0

    def test_a_rewritten_chapter_loses_the_links_that_touch_it(self, pg, tmp_path):
        book = _three(tmp_path)
        story = load(pg, book, tmp_path)["story_id"]
        with pg, pg.cursor() as cur:
            for setup, payoff in ((0, 2), (1, 2), (0, 1)):
                writer.insert_foreshadow_link(cur, story, {
                    "setup_chapter_order": setup, "payoff_chapter_order": payoff, "setup_summary": "s",
                    "emphasis_hint": "h", "payoff_summary": "p", "extraction_model": "m"})
        load(pg, book.rewrite([chapter(0, text(PROSE)), chapter(1, text("Changed.")),
                               chapter(2, text(PROSE + LATER))]), tmp_path)
        assert rows(pg, "SELECT setup_chapter_order, payoff_chapter_order FROM kg_foreshadow_links") == [(0, 2)]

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
        first = load(pg, extra, tmp_path, "--append-to-story", story)
        assert first["partial"] and "resume, or re-upload the same file to the same story" in first["message"]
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
            load(pg, longer, tmp_path, "--series-title", "Elsewhere")
        assert chapters_of(pg, story)[-1] == (3, "New")
        # A refused load changes nothing about the story itself either.
        assert value(pg, "SELECT COUNT(*) FROM stories WHERE series_title = 'Elsewhere'") == 0
        load(pg, longer, tmp_path, "--mode", "replace")
        assert chapters_of(pg, story)[-1] == (3, "Chapter 3")

    def test_needs_exactly_one_chapter_and_an_existing_story(self, pg, tmp_path):
        with pytest.raises(LoadError, match="at most one"):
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
        assert "rate limit" in result["message"] and result["partial"] is True
        assert limited.calls == 1 + gemini.MAX_ATTEMPTS  # one good batch, one batch's retries

        healthy = FakeGemini()
        resumed = load(pg, book, tmp_path, client=healthy)
        assert resumed["embedded"] == resumed["text_blocks"] == 150
        assert len(healthy.embedded) == 50 and "message" not in resumed
        assert resumed["partial"] is False

    def test_a_refused_image_embedding_is_partial_even_with_all_text_embedded(self, pg, tmp_path):
        book = Book(tmp_path, "a", "s", [chapter(0, text(PROSE), image("p.png"))])
        limited = FakeGemini(fail_with=429, succeed_first=1)
        result = load(pg, book, tmp_path, "--tag-images", client=limited)
        assert result["embedded"] == result["text_blocks"] and result["partial"] is True
        assert "images" in result["message"]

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
