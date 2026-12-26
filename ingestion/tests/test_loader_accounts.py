"""Private libraries on a real Postgres: story identity, series and usage never cross accounts."""

import os

import psycopg2
import pytest

from ingestion import gemini, load_to_db
from ingestion.graph.series import clear_series_links, relink_series
from ingestion.loader.chapters import LoadError
from ingestion.tests.loader_fixtures import Book, FakeGemini, chapter, load, rows, text

LOCAL = "00000000-0000-0000-0000-0000000000a1"
_REAL_CONNECT_USAGE = gemini._connect_usage
LONG = "The keeper counted every ship that passed the point. " * 12


def _account(pg, email: str) -> str:
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO accounts (email, password_hash) VALUES (%s, '!') "
                    "ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING account_id", (email,))
        return str(cur.fetchone()[0])


@pytest.fixture
def two(pg):
    return _account(pg, "a@example.test"), _account(pg, "b@example.test")


def _book(tmp_path, name="a", **data) -> Book:
    return Book(tmp_path, name, "the very same source", [chapter(1, text(LONG))], **data)


def _owner(pg, story: str) -> str:
    return str(rows(pg, "SELECT account_id FROM stories WHERE story_id = %s", story)[0][0])


def test_the_same_file_is_a_story_in_each_library(pg, tmp_path, two):
    a, b = two
    first = load(pg, _book(tmp_path), tmp_path, "--account-id", a)["story_id"]
    second = load(pg, _book(tmp_path), tmp_path, "--account-id", b)["story_id"]
    assert first != second
    assert (_owner(pg, first), _owner(pg, second)) == (a, b)
    assert load(pg, _book(tmp_path), tmp_path, "--account-id", b)["story_id"] == second


def test_without_the_flag_the_story_is_the_local_accounts(pg, tmp_path):
    story = load(pg, _book(tmp_path), tmp_path)["story_id"]
    assert _owner(pg, story) == LOCAL


def test_a_legacy_story_is_adopted_only_within_its_library(pg, tmp_path, two):
    a, b = two
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (external_id, title, account_id) VALUES ('chapter1', 'chapter1', %s) "
                    "RETURNING story_id", (a,))
        legacy = str(cur.fetchone()[0])
        cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, metadata) "
                    "VALUES (%s, 1, 'One', %s, '{\"origin\": \"file\"}')", (legacy, LONG))

    other = load(pg, _book(tmp_path, "b"), tmp_path, "--account-id", b)["story_id"]
    assert other != legacy and _owner(pg, legacy) == a
    assert load(pg, _book(tmp_path, "a"), tmp_path, "--account-id", a)["story_id"] == legacy


def test_appending_to_another_accounts_story_is_refused(pg, tmp_path, two):
    a, b = two
    story = load(pg, _book(tmp_path), tmp_path, "--account-id", a)["story_id"]
    extra = Book(tmp_path, "extra", "more", [chapter(1, text("A new chapter of prose."))])
    with pytest.raises(LoadError, match="No story"):
        load(pg, extra, tmp_path, "--append-to-story", story, "--account-id", b)


def _volume(pg, account: str, number: int) -> tuple:
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title, series_title, volume_number, account_id) "
                    "VALUES ('Saga', 'Saga', %s, %s) RETURNING story_id", (number, account))
        story = str(cur.fetchone()[0])
        cur.execute("INSERT INTO kg_entities (story_id, entity_type, canonical_name, first_chapter_order) "
                    "VALUES (%s, 'character', 'Aria Vell', 1) RETURNING entity_id", (story,))
        return story, str(cur.fetchone()[0])


def test_series_links_stay_inside_one_library(pg, two):
    a, b = two
    a1, a1_aria = _volume(pg, a, 1)
    b2, b2_aria = _volume(pg, b, 2)
    with pg, pg.cursor() as cur:
        assert relink_series(cur, b2) == {"linked": 0}

    a2, _ = _volume(pg, a, 2)
    with pg, pg.cursor() as cur:
        assert relink_series(cur, a2) == {"linked": 1}
        clear_series_links(cur, b2, ["Saga"])
    assert rows(pg, "SELECT count(*) FROM kg_entity_links")[0][0] == 1


def test_usage_is_the_story_owners(pg, tmp_path, two, monkeypatch):
    a, _ = two
    monkeypatch.setattr(gemini, "_connect_usage", _REAL_CONNECT_USAGE)
    load(pg, _book(tmp_path), tmp_path, "--account-id", a, client=FakeGemini())
    assert {str(r[0]) for r in rows(pg, "SELECT account_id FROM llm_usage")} == {a}
    gemini._usage_conn.close()


def test_usage_without_a_story_carries_the_runs_account(pg, two, monkeypatch):
    a, _ = two
    monkeypatch.setattr(gemini, "_connect_usage", _REAL_CONNECT_USAGE)
    monkeypatch.setattr(gemini, "_account_id", None)
    gemini.record_usage("m", "system", 1, 0, None)
    gemini.set_account(a)
    gemini.record_usage("m", "run", 1, 0, None)
    got = rows(pg, "SELECT context, account_id::text FROM llm_usage ORDER BY context")
    assert got == [("run", a), ("system", None)]
    gemini._usage_conn.close()


def test_account_flag_must_be_a_uuid():
    assert load_to_db.parse_args(["x.json"]).account_id == LOCAL
    with pytest.raises(SystemExit):
        load_to_db.parse_args(["x.json", "--account-id", "me"])


def test_series_locks_are_per_library(pg, two):
    a, b = two
    a1, _ = _volume(pg, a, 1)
    b1, _ = _volume(pg, b, 1)
    holder = psycopg2.connect(pg.dsn, password=os.environ["DB_PASSWORD"])
    try:
        with holder.cursor() as cur:
            relink_series(cur, a1)  # holds A's "Saga" until commit
        with pg, pg.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout = '500ms'")
            relink_series(cur, b1)
        with pytest.raises(psycopg2.errors.LockNotAvailable), pg, pg.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout = '500ms'")
            # The same key the backend takes (services/seriesLinks.ts).
            cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s)::bigint)", (f"{a}:Saga",))
    finally:
        holder.close()
