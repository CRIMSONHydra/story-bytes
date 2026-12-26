"""No block repeats text; the embedding input carries the lead-in instead."""

from ingestion.backfill_embeddings import backfill_story
from ingestion.models import EMBEDDING_MODEL_TAG
from ingestion.tests.loader_fixtures import Book, FakeGemini, chapter, load, rows, text, value

PARAGRAPHS = [f"Paragraph {i} " + "word " * 79 + "word." for i in range(9)]


def _load(pg, tmp_path, client, chapters):
    return load(pg, Book(tmp_path, "a", "s", chapters), tmp_path, client=client)


def _blocks(pg):
    return [r[0] for r in rows(pg, "SELECT text_content FROM chapter_blocks ORDER BY block_index")]


def _expected(blocks):
    return [blocks[0]] + [f"{a.split(chr(10) * 2)[-1]}\n\n{b}" for a, b in zip(blocks, blocks[1:], strict=False)]


def test_blocks_reproduce_the_chapter_and_inputs_carry_the_previous_paragraph(pg, tmp_path):
    body = "\n\n".join(PARAGRAPHS)
    client = FakeGemini()
    result = _load(pg, tmp_path, client, [chapter(0, text(body))])

    blocks = _blocks(pg)
    assert len(blocks) > 2 and "\n\n".join(blocks) == body
    assert result["embedded"] == len(blocks)
    assert all(sent.endswith(e) for sent, e in zip(client.embedded, _expected(blocks), strict=True))


def test_reloading_changes_nothing_and_backfill_uses_the_same_input(pg, tmp_path):
    chapters = [chapter(0, text("\n\n".join(PARAGRAPHS)))]
    _load(pg, tmp_path, FakeGemini(), chapters)
    again = _load(pg, tmp_path, FakeGemini(), chapters)
    assert (again["chapters_written"], again["chapters_skipped"]) == (0, 1)

    with pg, pg.cursor() as cur:
        cur.execute("DELETE FROM block_embeddings")
    client = FakeGemini()
    backfill_story(pg, client, value(pg, "SELECT story_id FROM stories"), EMBEDDING_MODEL_TAG, 100)
    assert all(sent.endswith(e) for sent, e in zip(client.embedded, _expected(_blocks(pg)), strict=True))


def test_no_context_is_carried_across_a_scene_break(pg, tmp_path):
    client = FakeGemini()
    before, after = "The first scene ends here.", "The second scene starts here."
    _load(pg, tmp_path, client, [chapter(0, text(before), text("***"), text(after))])
    assert len(client.embedded) == 2 and before not in client.embedded[1]
