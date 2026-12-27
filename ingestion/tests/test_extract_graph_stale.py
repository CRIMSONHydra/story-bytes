"""A chapter that moves or disappears while its extraction runs is not written."""

from ingestion.graph import extract_graph, writer

TEXT = "Aria lit the lantern beside the river and waited for the others to arrive."


def _seed(pg, count=3):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('T') RETURNING story_id::text")
        story = cur.fetchone()[0]
        for order in range(1, count + 1):
            cur.execute("INSERT INTO chapters (story_id, chapter_order, title, aggregated_text) "
                        "VALUES (%s, %s, %s, %s)", (story, order, f"Ch {order}", TEXT))
    return story


def _run(pg, story, monkeypatch, during_first_call):
    calls = []

    def fake_extract(*_args):
        if not calls:
            with pg, pg.cursor() as cur:
                during_first_call(cur)
        calls.append(1)
        return {"entities": [{"name": "Aria", "type": "character", "evidence_quote": "Aria lit the lantern"}]}

    monkeypatch.setattr(extract_graph, "extract_chapter", fake_extract)
    monkeypatch.setattr(extract_graph, "CALL_DELAY", 0)
    return extract_graph.extract_story(story, client=None)


def _run_orders(pg):
    with pg, pg.cursor() as cur:
        cur.execute("SELECT chapter_order FROM kg_extraction_runs ORDER BY 1")
        return [row[0] for row in cur.fetchall()]


def test_reordered_chapters_are_skipped_and_counted(pg, monkeypatch):
    story = _seed(pg)

    def swap_first_two(cur):
        for old, new in ((1, -1), (2, 1), (-1, 2)):
            cur.execute("UPDATE chapters SET chapter_order = %s WHERE chapter_order = %s", (new, old))

    totals = _run(pg, story, monkeypatch, swap_first_two)

    assert (totals["stale"], totals["chapters"], totals["failed"]) == (2, 1, 0)
    assert _run_orders(pg) == [3]


def test_a_deleted_chapter_is_skipped(pg, monkeypatch):
    story = _seed(pg)

    totals = _run(pg, story, monkeypatch,
                  lambda cur: cur.execute("DELETE FROM chapters WHERE chapter_order = 1"))

    assert (totals["stale"], totals["chapters"]) == (1, 2)
    assert _run_orders(pg) == [2, 3]


def test_stale_front_matter_does_not_erase_the_chapter_now_at_its_number(pg, monkeypatch):
    story = _seed(pg, 2)
    with pg, pg.cursor() as cur:
        cur.execute("UPDATE chapters SET is_front_matter = TRUE WHERE chapter_order = 2")

    removed = []
    monkeypatch.setattr(writer, "delete_chapter_rows", lambda _cur, _story, order: removed.append(order))

    totals = _run(pg, story, monkeypatch,
                  lambda cur: cur.execute("DELETE FROM chapters WHERE chapter_order = 2"))

    assert totals["stale"] == 1
    assert 2 not in removed


def test_relink_takes_the_series_lock(pg):
    from ingestion.graph import series

    story = _seed(pg, 1)
    with pg, pg.cursor() as cur:
        cur.execute("UPDATE stories SET series_title = 'Saga', volume_number = 1")
    with pg.cursor() as cur:
        series.relink_series(cur, story)
        # This session's own locks, by the keys a series edit takes: the account's, then the title's.
        cur.execute(
            """SELECT count(*) FROM pg_locks l,
                      (SELECT unnest(ARRAY[hashtext('series:' || account_id::text),
                                           hashtext(account_id::text || ':Saga')])::bigint AS key
                       FROM stories WHERE story_id = %s) AS expected
               WHERE l.locktype = 'advisory' AND l.granted AND l.pid = pg_backend_pid()
                 AND ((l.classid::bigint << 32) | l.objid::bigint) = expected.key""",
            (story,),
        )
        assert cur.fetchone()[0] == 2
    pg.rollback()
