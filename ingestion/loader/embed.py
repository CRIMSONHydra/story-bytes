"""Embed whatever has no vector for the current model tag. Resumable: each batch is committed."""

import logging
from typing import Callable, List, Tuple

from google.genai import errors

from ingestion.gemini import embed_documents
from ingestion.models import EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_TAG
from ingestion.windowing import windowed_text

EMBEDDING_BATCH_SIZE = 100  # Gemini supports up to 100 per batch

# Blocks of 10 characters or fewer (scene breaks and the like) are not worth a vector.
_EMBEDDABLE_BLOCKS = """
    FROM chapter_blocks cb JOIN chapters c ON c.chapter_id = cb.chapter_id
    WHERE c.story_id = %s AND cb.block_type = 'text'
      AND length(btrim(cb.text_content, E' \\t\\r\\n')) > 10
"""
_PENDING_BLOCKS = f"""
    SELECT cb.block_id, cb.text_content,
           (SELECT p.text_content FROM chapter_blocks p WHERE p.chapter_id = cb.chapter_id
              AND p.block_index = cb.block_index - 1 AND p.block_type = 'text')
    {_EMBEDDABLE_BLOCKS}
      AND NOT EXISTS (SELECT 1 FROM block_embeddings e WHERE e.block_id = cb.block_id AND e.model = %s)
    ORDER BY c.chapter_order, cb.block_index
"""
_PENDING_ASSETS = """
    SELECT a.asset_id, a.visual_description FROM assets a
    WHERE a.story_id = %s AND a.visual_description <> ''
      AND NOT EXISTS (SELECT 1 FROM asset_embeddings e WHERE e.asset_id = a.asset_id AND e.model = %s)
    ORDER BY a.href
"""
_INSERT = """
    INSERT INTO {table} ({key}, model, dimensions, vector) VALUES (%s, %s, %s, %s)
    ON CONFLICT ({key}, model) DO UPDATE SET vector = EXCLUDED.vector
"""


class RateLimited(Exception):
    """The API will not serve further calls (429 or 5xx after retries, or the key is refused); stop
    calling and leave the rest for a later run."""


def _embed(client, texts: List[str], story_id: str) -> List[List[float]]:
    try:
        return embed_documents(client, texts, story_id=story_id, context="embed-documents")
    except errors.APIError as e:
        if e.code in (401, 403, 429) or e.code >= 500:
            raise RateLimited from e
        raise


def _embed_batch(conn, client, story_id: str, sql: str, batch: List[Tuple[str, str]]) -> None:
    try:
        pairs = list(zip((i for i, _ in batch), _embed(client, [t for _, t in batch], story_id), strict=True))
    except RateLimited:
        raise
    except Exception as e:  # noqa: BLE001 - e.g. one oversize text; find it by going one at a time
        logging.error("Embedding batch failed (%s); retrying %d items individually", e, len(batch))
        for item_id, text in batch:
            try:
                vector = _embed(client, [text], story_id)[0]
            except RateLimited:
                raise
            except Exception as inner:  # noqa: BLE001
                logging.error("Skipping %s: %s", item_id, inner)
                continue
            _store(conn, sql, [(item_id, vector)])
        return
    _store(conn, sql, pairs)


def _store(conn, sql: str, pairs: list) -> None:
    with conn, conn.cursor() as cur:
        for item_id, vector in pairs:
            cur.execute(sql, (item_id, EMBEDDING_MODEL_TAG, EMBEDDING_DIMENSIONS, str(vector)))


def _embed_pending(conn, client, story_id: str, query: str, sql: str,
                   to_input: Callable[..., str] = str) -> bool:
    """Returns False if the API stopped serving the run."""
    with conn, conn.cursor() as cur:
        cur.execute(query, (story_id, EMBEDDING_MODEL_TAG))
        pending = [(row[0], to_input(*row[1:])) for row in cur.fetchall()]
    for start in range(0, len(pending), EMBEDDING_BATCH_SIZE):
        try:
            _embed_batch(conn, client, story_id, sql, pending[start:start + EMBEDDING_BATCH_SIZE])
        except RateLimited:
            # Counted afresh: single retries may have saved part of the batch.
            with conn, conn.cursor() as cur:
                cur.execute(query, (story_id, EMBEDDING_MODEL_TAG))
                left = len(cur.fetchall())
            logging.error("Gemini is not serving requests: embedding stopped with %d items left", left)
            return False
        logging.info("  Embedded %d/%d", min(start + EMBEDDING_BATCH_SIZE, len(pending)), len(pending))
    return True


def embed_blocks(conn, client, story_id: str) -> bool:
    sql = _INSERT.format(table="block_embeddings", key="block_id")
    return _embed_pending(conn, client, story_id, _PENDING_BLOCKS, sql,
                          lambda block, previous: windowed_text(previous, block))


def embed_assets(conn, client, story_id: str) -> bool:
    sql = _INSERT.format(table="asset_embeddings", key="asset_id")
    return _embed_pending(conn, client, story_id, _PENDING_ASSETS, sql)


def block_coverage(conn, story_id: str) -> Tuple[int, int]:
    """(embeddable text blocks, how many of them have a vector under the current tag)."""
    with conn, conn.cursor() as cur:
        cur.execute(
            f"""SELECT COUNT(*), COUNT(*) FILTER (WHERE EXISTS (
                    SELECT 1 FROM block_embeddings e WHERE e.block_id = cb.block_id AND e.model = %s))
                {_EMBEDDABLE_BLOCKS}""",
            (EMBEDDING_MODEL_TAG, story_id),
        )
        total, embedded = cur.fetchone()
    return total, embedded
