"""Re-uploading after a reorder, loader failure reporting and embedding outages (real Postgres)."""

import json
import uuid

import pytest
from google.genai import errors

from ingestion import gemini, load_to_db
from ingestion.loader import embed
from ingestion.loader.chapters import LoadError
from ingestion.tests.loader_fixtures import Book, FakeGemini, chapter, chapters_of, load, rows, text, value

A = "The lantern flickered over the harbour wall all night."
B = "Morning came and the fleet was nowhere to be seen."
C = "Nobody on the quay would say where the captain had gone."


def _book(tmp_path, *bodies):
    return Book(tmp_path, "a", "v1",
                [chapter(i, text(body), title=f"T{body[:5]}") for i, body in enumerate(bodies)])


def _swap(conn, story_id, first, second):
    with conn, conn.cursor() as cur:
        for old, new in ((first, -1), (second, first), (-1, second)):
            cur.execute("UPDATE chapters SET chapter_order = %s WHERE story_id = %s AND chapter_order = %s",
                        (new, story_id, old))


def _annotate(conn, story_id, order):
    with conn, conn.cursor() as cur:
        cur.execute("INSERT INTO annotations (story_id, chapter_id, user_id, note) "
                    "SELECT story_id, chapter_id, '00000000-0000-0000-0000-000000000001', 'note' FROM chapters "
                    "WHERE story_id = %s AND chapter_order = %s", (story_id, order))


class TestReorderedReupload:
    def test_the_same_file_keeps_the_users_order_and_rewrites_nothing(self, pg, tmp_path):
        book = _book(tmp_path, A, B, C)
        story = load(pg, book, tmp_path)["story_id"]
        _swap(pg, story, 0, 2)
        _annotate(pg, story, 0)
        before = rows(pg, "SELECT chapter_id, chapter_order FROM chapters ORDER BY 1")

        result = load(pg, book, tmp_path)

        assert (result["chapters_written"], result["chapters_removed"]) == (0, 0)
        assert result["chapters_moved_kept"] == [0, 2]
        assert rows(pg, "SELECT chapter_id, chapter_order FROM chapters ORDER BY 1") == before
        assert value(pg, "SELECT COUNT(*) FROM annotations") == 1

    def test_a_moved_chapter_at_a_number_the_file_lacks_is_not_removed(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        with pg, pg.cursor() as cur:
            cur.execute("UPDATE chapters SET chapter_order = 7 WHERE chapter_order = 1")
        result = load(pg, book, tmp_path)
        assert (result["chapters_written"], result["chapters_removed"], result["chapters_kept"]) == (0, 0, [])
        assert [o for o, _ in chapters_of(pg, story)] == [0, 7]

    def test_a_new_chapter_at_a_free_number_is_added(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        _swap(pg, story, 0, 1)
        result = load(pg, book.rewrite([*book.data["chapters"], chapter(2, text(C))]), tmp_path)
        assert result["chapters_written"] == 1
        assert [o for o, _ in chapters_of(pg, story)] == [0, 1, 2]

    def test_a_changed_chapter_that_would_overwrite_a_moved_one_is_refused(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        _swap(pg, story, 0, 1)
        before = chapters_of(pg, story)
        chapters = book.data["chapters"]
        with pytest.raises(LoadError, match="--mode replace"):
            load(pg, book.rewrite([chapter(0, text(C)), chapters[1]]), tmp_path)
        assert chapters_of(pg, story) == before

    def test_replace_mode_restores_the_files_order(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        _swap(pg, story, 0, 1)
        load(pg, book, tmp_path, "--mode", "replace")
        assert [t for _, t in chapters_of(pg, story)] == ["TThe l", "TMorni"]


def test_a_load_error_is_reported_as_a_result_event(pg, tmp_path, monkeypatch, capsys):
    book = _book(tmp_path, A)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr(load_to_db, "load_dotenv", lambda: None)
    monkeypatch.setattr("sys.argv", ["load_to_db.py", str(book.json), "--append-to-story", str(uuid.uuid4())])
    with pytest.raises(SystemExit) as stopped:
        load_to_db.main()
    assert stopped.value.code == 1
    event = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert (event["event"], event["status"]) == ("result", "error")
    assert event["message"].startswith("No story ")


@pytest.mark.parametrize("code", [401, 403, 429, 500, 503])
def test_an_unserving_api_stops_embedding_without_retrying_block_by_block(pg, tmp_path, monkeypatch, code):
    calls = []

    def _down(*_args, **_kwargs):
        calls.append(1)
        raise errors.APIError(code, {"error": {"message": "nope"}})
    story = load(pg, _book(tmp_path, A, B, C), tmp_path)["story_id"]
    monkeypatch.setattr(embed, "embed_documents", _down)
    assert embed.embed_blocks(pg, FakeGemini(), story) is False
    assert len(calls) == 1


def test_a_bad_item_still_falls_back_to_one_at_a_time(pg, tmp_path, monkeypatch):
    calls = []

    def _picky(_client, texts, **_kwargs):
        calls.append(len(texts))
        if len(texts) > 1:
            raise errors.APIError(400, {"error": {"message": "too long"}})
        return [[0.5] * gemini.EMBEDDING_DIMENSIONS]
    story = load(pg, _book(tmp_path, A, B), tmp_path)["story_id"]
    monkeypatch.setattr(embed, "embed_documents", _picky)
    assert embed.embed_blocks(pg, FakeGemini(), story) is True
    assert calls == [2, 1, 1]


class TestReorderedReuploadRepairs:
    def test_a_moved_chapter_gets_its_old_blocks_replaced_in_place(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        _swap(pg, story, 0, 1)
        _annotate(pg, story, 1)
        with pg, pg.cursor() as cur:  # as an older loader stored it
            cur.execute("UPDATE chapter_blocks SET text_content = text_content || ' and a repeated tail'")
        before = rows(pg, "SELECT chapter_id, chapter_order FROM chapters ORDER BY 1")

        load(pg, book, tmp_path)

        assert rows(pg, "SELECT chapter_id, chapter_order FROM chapters ORDER BY 1") == before
        assert value(pg, "SELECT COUNT(*) FROM chapter_blocks WHERE text_content LIKE '%%repeated tail'") == 0
        assert value(pg, "SELECT COUNT(*) FROM annotations") == 1

    def test_a_stale_chapter_left_at_a_moved_files_number_is_removed(self, pg, tmp_path):
        book = _book(tmp_path, A, B)
        story = load(pg, book, tmp_path)["story_id"]
        with pg, pg.cursor() as cur:  # the reader moved B from 1 to 7
            cur.execute("UPDATE chapters SET chapter_order = 7 WHERE chapter_order = 1")
        # The new file no longer has A, and lists B where A was.
        result = load(pg, book.rewrite([chapter(0, text(B), title=book.data["chapters"][1]["title"])]), tmp_path)

        assert result["chapters_removed"] == 1
        assert [o for o, _ in chapters_of(pg, story)] == [7]
