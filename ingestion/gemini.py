"""Shared Gemini helpers for the ingestion scripts: retry, parsing, and usage accounting.

Every Gemini call in `ingestion/` goes through this module. The SDK does not retry by default, so
rate limits (429) and server errors (5xx) are retried here, and each successful call records its raw
token counts in `llm_usage` (mirrors backend/src/services/usage.ts). A row belongs to the account the
script runs for (`set_account`), else to the story's owner, else to nobody (system work).
"""

import json
import logging
import math
import random
import time
from typing import Any, Callable, List, Literal, Optional, TypeVar

import psycopg2
from dotenv import load_dotenv
from google.genai import errors, types as genai_types

# Dual import: package run mode (pytest / `python -m`) and standalone CLI.
try:
    from . import db
    from .models import EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embedding_input, thinking_config
except ImportError:  # pragma: no cover - standalone CLI
    import db
    from models import EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embedding_input, thinking_config

load_dotenv()

MAX_ATTEMPTS = 5
BASE_DELAY = 2.0

Tier = Literal["main", "lite"]
Sleep = Optional[Callable[[float], None]]
T = TypeVar("T")

_usage_conn = None
_account_id: Optional[str] = None


def set_account(account_id: Optional[str]) -> None:
    """Attribute this run's usage to an account (load_to_db.py --account-id)."""
    global _account_id
    _account_id = account_id


class EmbeddingCountMismatch(RuntimeError):
    """The API returned a different number of vectors than texts sent."""


def _is_retryable(error: errors.APIError) -> bool:
    return error.code == 429 or 500 <= error.code < 600


def with_retry(fn: Callable[[], T], description: str, *, sleep: Sleep = None) -> T:
    """Call fn(), retrying 429/5xx with full-jitter exponential backoff."""
    for attempt in range(MAX_ATTEMPTS - 1):
        try:
            return fn()
        except errors.APIError as e:
            if not _is_retryable(e):
                raise
            delay = random.uniform(0, BASE_DELAY * 2**attempt)
            logging.warning(f"Gemini {e.code} during {description}; retrying in {delay:.1f}s "
                            f"(attempt {attempt + 1}/{MAX_ATTEMPTS})")
            (sleep or time.sleep)(delay)
    return fn()


def _unfenced(text: Optional[str]) -> str:
    """The text without surrounding whitespace and markdown fences."""
    t = (text or "").strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[1] if "\n" in t else t[3:]
    if t.endswith("```"):
        t = t[:-3]
    return t.strip()


def parse_json(text: Optional[str]) -> Any:
    """Parse model output as JSON, tolerating markdown fences. Returns None if unparseable."""
    try:
        return json.loads(_unfenced(text))
    except ValueError:
        return None


def _connect_usage():
    # Accounting must never stall ingestion (e.g. on a lock held by the caller's transaction).
    conn = db.connect(connect_timeout=5, options="-c lock_timeout=2000 -c statement_timeout=5000")
    conn.autocommit = True
    return conn


def _insert_usage(row: tuple) -> None:
    owner = "%s" if _account_id else "(SELECT account_id FROM stories s WHERE s.story_id = v.story_id)"
    with _usage_conn.cursor() as cur:
        cur.execute(
            f"""WITH v (context, model, input_tokens, output_tokens, story_id) AS
                    (VALUES (%s, %s, %s, %s, %s::uuid))
                INSERT INTO llm_usage (context, model, input_tokens, output_tokens, story_id, account_id)
                SELECT v.*, {owner}::uuid FROM v""",
            row + ((_account_id,) if _account_id else ()),
        )


def record_usage(model: str, context: str, input_tokens: int, output_tokens: int,
                 story_id: Optional[str]) -> None:
    """Best-effort usage row on this module's own autocommit connection; never raises."""
    global _usage_conn
    row = (context, model, input_tokens, output_tokens, str(story_id) if story_id else None)
    try:
        if _usage_conn is None or _usage_conn.closed:
            _usage_conn = _connect_usage()
        try:
            _insert_usage(row)
        except psycopg2.errors.ForeignKeyViolation:
            # A story still uncommitted in the caller's transaction is invisible here.
            _insert_usage(row[:-1] + (None,))
    except Exception as e:  # noqa: BLE001 - accounting must never fail ingestion
        logging.warning(f"Could not record LLM usage ({context}): {e}")
        _usage_conn = None


def embed_documents(client, texts: List[str], *, story_id: Optional[str], context: str,
                    sleep: Sleep = None) -> List[List[float]]:
    """Embed DOCUMENT texts, one vector per text.

    Each text must be its own Content: gemini-embedding-2 folds a list of strings into one Content
    with many parts and returns a single aggregated vector.
    """
    if not texts:
        return []
    inputs = [embedding_input(t) for t in texts]
    contents = [genai_types.Content(parts=[genai_types.Part(text=i)]) for i in inputs]
    response = with_retry(
        lambda: client.models.embed_content(
            model=EMBEDDING_MODEL,
            contents=contents,
            config=genai_types.EmbedContentConfig(output_dimensionality=EMBEDDING_DIMENSIONS),
        ),
        context, sleep=sleep,
    )
    # The Gemini API reports no token usage for embeddings; estimate ~chars/4 like the backend.
    record_usage(EMBEDDING_MODEL, context, sum(math.ceil(len(i) / 4) for i in inputs), 0, story_id)
    vectors = [e.values for e in response.embeddings or []]
    if len(vectors) != len(texts):
        raise EmbeddingCountMismatch(f"sent {len(texts)} texts, got {len(vectors)} vectors")
    return vectors


def _reason_name(reason: Any) -> Optional[str]:
    return getattr(reason, "name", reason)


def _finish_reason(response: Any) -> Optional[str]:
    candidates = getattr(response, "candidates", None)
    return _reason_name(getattr(candidates[0], "finish_reason", None)) if candidates else None


def _generate(client, model: str, prompt: Any, *, tier: Tier, story_id: Optional[str], context: str,
              system_instruction: Optional[str] = None, json_mode: bool = False,
              schema: Any = None, sleep: Sleep = None) -> Any:
    """One generate call with retry and usage accounting. Returns the SDK response."""
    config = genai_types.GenerateContentConfig(
        system_instruction=system_instruction,
        response_mime_type="application/json" if json_mode or schema else None,
        response_schema=schema,
        thinking_config=thinking_config(tier, model),
    )
    response = with_retry(
        lambda: client.models.generate_content(model=model, contents=prompt, config=config),
        context, sleep=sleep,
    )
    usage = response.usage_metadata
    record_usage(
        model, context,
        getattr(usage, "prompt_token_count", None) or 0,
        # Thinking tokens are reported separately but billed as output.
        (getattr(usage, "candidates_token_count", None) or 0)
        + (getattr(usage, "thoughts_token_count", None) or 0),
        story_id,
    )
    if not response.text:
        # A blocked reply still arrives as a success; the reasons are the only trace of why.
        block = _reason_name(getattr(getattr(response, "prompt_feedback", None), "block_reason", None))
        logging.warning(f"Gemini returned no text during {context} "
                        f"(block_reason={block}, finish_reason={_finish_reason(response)})")
    return response


def generate_text(client, model: str, prompt: Any, *, tier: Tier, story_id: Optional[str], context: str,
                  system_instruction: Optional[str] = None, json_mode: bool = False,
                  schema: Any = None, sleep: Sleep = None) -> str:
    """Generate text from a prompt string or `contents` list. `tier` picks the thinking level."""
    return _generate(
        client, model, prompt, tier=tier, story_id=story_id, context=context,
        system_instruction=system_instruction, json_mode=json_mode, schema=schema, sleep=sleep,
    ).text or ""


def generate_json(client, model: str, prompt: Any, *, tier: Tier, story_id: Optional[str], context: str,
                  system_instruction: Optional[str] = None, schema: Any = None, sleep: Sleep = None) -> Any:
    """generate_text in JSON mode, parsed. Returns None if the output is not valid JSON."""
    response = _generate(
        client, model, prompt, tier=tier, story_id=story_id, context=context,
        system_instruction=system_instruction, json_mode=True, schema=schema, sleep=sleep,
    )
    text = response.text or ""
    data = parse_json(text)
    # Empty text was already reported by _generate; a literal `null` is valid JSON.
    if data is None and text and _unfenced(text) != "null":
        logging.warning(f"Gemini returned invalid JSON during {context} "
                        f"(finish_reason={_finish_reason(response)}, length={len(text)})")
    return data
