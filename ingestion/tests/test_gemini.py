"""Shared Gemini helpers (no live API calls, no database)."""

import json
from unittest.mock import MagicMock

import psycopg2
import pytest
from google import genai
from google.genai import errors, types as genai_types

from ingestion import gemini, models

_REAL_CONNECT_USAGE = gemini._connect_usage


def _client_intercepting(vectors: int, calls: list):
    """A real google-genai client whose transport is replaced, so the request body is observable."""
    client = genai.Client(api_key="fake-key")

    def fake_request(http_method, path, request_dict, http_options=None):
        calls.append(request_dict)
        response = MagicMock()
        response.headers = {}
        response.body = json.dumps({"embeddings": [{"values": [float(i)]} for i in range(vectors)]})
        return response

    client._api_client.request = fake_request
    return client


def _text_client(*outcomes):
    client = MagicMock()
    client.models.generate_content.side_effect = list(outcomes)
    return client


def _response(text, prompt=7, candidates=3, thoughts=2):
    response = MagicMock()
    response.text = text
    response.usage_metadata.prompt_token_count = prompt
    response.usage_metadata.candidates_token_count = candidates
    response.usage_metadata.thoughts_token_count = thoughts
    return response


def _api_error(code):
    cls = errors.ServerError if code >= 500 else errors.ClientError
    return cls(code, {"error": {"code": code, "message": "boom", "status": "X"}})


@pytest.fixture
def usage(monkeypatch):
    rows = []
    monkeypatch.setattr(gemini, "record_usage", lambda *a: rows.append(a))
    return rows


class TestEmbedDocuments:
    def test_embed_documents_sends_one_content_per_text(self, usage):
        calls: list = []
        client = _client_intercepting(3, calls)
        vectors = gemini.embed_documents(client, ["a", "b", "c"], story_id="s", context="embed-documents")
        assert vectors == [[0.0], [1.0], [2.0]]
        requests = calls[0]["requests"]
        assert len(requests) == 3
        assert [len(r["content"]["parts"]) for r in requests] == [1, 1, 1]
        assert [r["content"]["parts"][0]["text"] for r in requests] == ["text: a", "text: b", "text: c"]

    def test_records_estimated_tokens(self, usage):
        gemini.embed_documents(_client_intercepting(1, []), ["x" * 10], story_id="s", context="backfill-embed")
        # "text: " + 10 chars = 16 chars -> 4 tokens
        assert usage == [(models.EMBEDDING_MODEL, "backfill-embed", 4, 0, "s")]

    @pytest.mark.parametrize("returned", [1, 4])
    def test_embed_documents_raises_on_count_mismatch(self, usage, returned):
        with pytest.raises(gemini.EmbeddingCountMismatch):
            gemini.embed_documents(_client_intercepting(returned, []), ["a", "b"], story_id=None, context="c")

    def test_empty_input_makes_no_call(self, usage):
        client = MagicMock()
        assert gemini.embed_documents(client, [], story_id=None, context="c") == []
        client.models.embed_content.assert_not_called()
        assert usage == []


class TestRetry:
    @pytest.mark.parametrize("code", [429, 500, 503])
    def test_retry_on_429_then_success(self, usage, code):
        sleeps: list = []
        client = _text_client(_api_error(code), _response("hi"))
        out = gemini.generate_text(
            client, "m", "p", tier="main", story_id=None, context="c", sleep=sleeps.append)
        assert out == "hi"
        assert client.models.generate_content.call_count == 2
        assert len(sleeps) == 1 and 0 <= sleeps[0] <= gemini.BASE_DELAY

    def test_gives_up_after_five_attempts_with_growing_ceiling(self, usage, monkeypatch):
        monkeypatch.setattr(gemini.random, "uniform", lambda low, high: high)
        sleeps: list = []
        client = _text_client(*[_api_error(429)] * 5)
        with pytest.raises(errors.ClientError):
            gemini.generate_text(client, "m", "p", tier="main", story_id=None, context="c", sleep=sleeps.append)
        assert client.models.generate_content.call_count == 5
        assert sleeps == [2.0, 4.0, 8.0, 16.0]
        assert usage == []

    @pytest.mark.parametrize("error", [_api_error(400), ValueError("rate quota resource 429")])
    def test_other_errors_are_not_retried(self, usage, error):
        sleeps: list = []
        client = _text_client(error)
        with pytest.raises(type(error)):
            gemini.generate_text(client, "m", "p", tier="main", story_id=None, context="c", sleep=sleeps.append)
        assert client.models.generate_content.call_count == 1
        assert sleeps == []


class TestGenerate:
    def test_generate_json_strips_fences(self, usage):
        client = _text_client(_response('```json\n{"a": 1}\n```'))
        assert gemini.generate_json(client, "m", "p", tier="main", story_id=None, context="c") == {"a": 1}

    @pytest.mark.parametrize("text", ["not json", "", None])
    def test_generate_json_unparseable_is_none(self, usage, text):
        client = _text_client(_response(text))
        assert gemini.generate_json(client, "m", "p", tier="main", story_id=None, context="c") is None

    def test_records_thinking_tokens_as_output(self, usage):
        gemini.generate_text(_text_client(_response("x")), "m", "p", tier="main", story_id="s", context="enrich")
        assert usage == [("m", "enrich", 7, 5, "s")]

    def test_missing_usage_metadata_records_zero(self, usage):
        response = _response("x")
        response.usage_metadata = None
        gemini.generate_text(_text_client(response), "m", "p", tier="main", story_id=None, context="c")
        assert usage == [("m", "c", 0, 0, None)]

    def test_lite_tier_asks_for_minimal_thinking_only_of_models_that_accept_it(self, usage):
        client = _text_client(_response("{}"), _response("{}"), _response("{}"))
        gemini.generate_json(client, models.LITE_MODEL, "p", tier="lite", story_id=None, context="c")
        gemini.generate_json(client, models.LITE_MODEL, "p", tier="main", story_id=None, context="c")
        gemini.generate_json(client, models.MAIN_MODEL, "p", tier="lite", story_id=None, context="c")
        lite, main, rejecting = [c.kwargs["config"] for c in client.models.generate_content.call_args_list]
        assert lite.thinking_config.thinking_level.value == "MINIMAL"
        assert main.thinking_config is None and rejecting.thinking_config is None
        assert lite.response_mime_type == "application/json"

    def test_passes_system_instruction_and_schema(self, usage):
        client = _text_client(_response("{}"))
        schema = {"type": "OBJECT"}
        gemini.generate_json(
            client, "m", "p", tier="main", story_id=None, context="c",
            system_instruction="sys", schema=schema)
        config = client.models.generate_content.call_args.kwargs["config"]
        assert config.system_instruction == "sys"
        assert config.response_schema is not None


def _reply(text=None, *, block=None, finish=None):
    """A real SDK response, so the enum and missing-field shapes match the live ones."""
    return genai_types.GenerateContentResponse(
        prompt_feedback=genai_types.GenerateContentResponsePromptFeedback(block_reason=block) if block else None,
        candidates=[genai_types.Candidate(
            finish_reason=finish,
            content=genai_types.Content(parts=[genai_types.Part(text=text)]) if text else None,
        )] if finish or text else None,
    )


def _warnings(caplog):
    return [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]


class TestReplyDiagnostics:
    def _text(self, response):
        return gemini.generate_text(_text_client(response), "m", "secret prompt", tier="main",
                                    story_id=None, context="graph-extract")

    def _json(self, response):
        return gemini.generate_json(_text_client(response), "m", "secret prompt", tier="main",
                                    story_id=None, context="graph-extract")

    def test_blocked_prompt_names_the_block_reason(self, usage, caplog):
        assert self._text(_reply(block="PROHIBITED_CONTENT")) == ""
        [message] = _warnings(caplog)
        assert "graph-extract" in message and "PROHIBITED_CONTENT" in message
        assert "secret prompt" not in message

    def test_stopped_candidate_names_the_finish_reason(self, usage, caplog):
        assert self._text(_reply(finish="SAFETY")) == ""
        [message] = _warnings(caplog)
        assert "graph-extract" in message and "SAFETY" in message

    def test_no_candidates_and_no_feedback_still_warns(self, usage, caplog):
        assert self._text(_reply()) == ""
        [message] = _warnings(caplog)
        assert "graph-extract" in message

    def test_empty_json_reply_warns_once(self, usage, caplog):
        assert self._json(_reply(finish="RECITATION")) is None
        [message] = _warnings(caplog)
        assert "RECITATION" in message

    def test_invalid_json_names_finish_reason_and_length_not_text(self, usage, caplog):
        text = '{"entities": [{"name": "Aria"'
        assert self._json(_reply(text, finish="MAX_TOKENS")) is None
        [message] = _warnings(caplog)
        assert "graph-extract" in message and "MAX_TOKENS" in message
        assert str(len(text)) in message and "Aria" not in message

    @pytest.mark.parametrize("text", ['{"a": 1}', "null", "```json\nnull\n```"])
    def test_valid_json_reply_is_silent(self, usage, caplog, text):
        self._json(_reply(text, finish="STOP"))
        assert _warnings(caplog) == []


def _fake_conn():
    conn = MagicMock()
    conn.closed = 0
    return conn


def _cursor(conn):
    return conn.cursor.return_value.__enter__.return_value


class TestUsageConnection:
    def test_is_autocommit_with_short_timeouts_on_port_5433(self, monkeypatch):
        seen: dict = {}
        monkeypatch.delenv("DB_PORT", raising=False)
        monkeypatch.setattr(gemini.psycopg2, "connect", lambda **kw: seen.update(kw) or _fake_conn())
        conn = _REAL_CONNECT_USAGE()
        assert conn.autocommit is True
        assert seen["port"] == "5433"
        assert "lock_timeout" in seen["options"]


class TestRecordUsage:
    def test_rows_go_to_the_usage_connection(self, monkeypatch):
        usage_conn = _fake_conn()
        monkeypatch.setattr(gemini, "_connect_usage", lambda: usage_conn)
        gemini.record_usage("m", "guard", 1, 2, "story")
        gemini.record_usage("m", "guard", 3, 4, None)
        assert _cursor(usage_conn).execute.call_count == 2
        assert _cursor(usage_conn).execute.call_args_list[0].args[1] == ("guard", "m", 1, 2, "story")

    def test_connection_is_cached(self, monkeypatch):
        connect = MagicMock(return_value=_fake_conn())
        monkeypatch.setattr(gemini, "_connect_usage", connect)
        gemini.record_usage("m", "c", 0, 0, None)
        gemini.record_usage("m", "c", 0, 0, None)
        assert connect.call_count == 1

    def test_connect_failure_is_swallowed_and_retried_next_time(self, monkeypatch):
        connect = MagicMock(side_effect=[psycopg2.OperationalError("down"), _fake_conn()])
        monkeypatch.setattr(gemini, "_connect_usage", connect)
        gemini.record_usage("m", "c", 0, 0, None)
        gemini.record_usage("m", "c", 0, 0, None)
        assert connect.call_count == 2

    def test_uncommitted_story_is_recorded_without_attribution(self, monkeypatch):
        conn = _fake_conn()
        _cursor(conn).execute.side_effect = [psycopg2.errors.ForeignKeyViolation("fk"), None]
        monkeypatch.setattr(gemini, "_connect_usage", lambda: conn)
        gemini.record_usage("m", "c", 5, 6, "new-story")
        assert _cursor(conn).execute.call_args.args[1] == ("c", "m", 5, 6, None)
