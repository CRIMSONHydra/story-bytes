"""Every script the backend runs ends with a JSONL `result` event and fails with a non-zero exit."""

import json
from unittest.mock import MagicMock

import pytest

import ingestion.backfill_embeddings as backfill
import ingestion.enrich_images as enrich
import ingestion.graph.extract_appearance as appearance
import ingestion.graph.extract_graph as graph
import ingestion.graph.link_foreshadow as foreshadow
from ingestion.tests.helpers import run_script


def _events(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.strip().splitlines()]


def _setup(monkeypatch, module, argv):
    monkeypatch.setattr("sys.argv", argv)
    monkeypatch.setattr(module.genai, "Client", MagicMock())
    if hasattr(module, "GEMINI_API_KEY"):
        monkeypatch.setattr(module, "GEMINI_API_KEY", "k")


def test_extract_graph_result(monkeypatch, capsys):
    _setup(monkeypatch, graph, ["x", "--story-id", "s1"])
    monkeypatch.setattr(graph, "extract_story", lambda *_: {"chapters": 2})
    graph.main()
    assert _events(capsys) == [{"event": "result", "status": "ok", "story_id": "s1", "chapters": 2}]


def test_link_foreshadow_result(monkeypatch, capsys):
    _setup(monkeypatch, foreshadow, ["x", "--story-id", "s1"])
    monkeypatch.setattr(foreshadow, "link_story", lambda *_: {"stored": 3})
    foreshadow.main()
    assert _events(capsys) == [{"event": "result", "status": "ok", "story_id": "s1", "stored": 3}]


def test_extract_appearance_result(monkeypatch, capsys):
    _setup(monkeypatch, appearance, ["x", "--story-id", "s1"])
    monkeypatch.setattr(appearance, "_db", MagicMock())
    monkeypatch.setattr(appearance, "extract_for_story", lambda *_: {"facts": 1})
    appearance.main()
    assert _events(capsys) == [{"event": "result", "status": "ok", "story_id": "s1", "facts": 1}]


def test_enrich_images_result(monkeypatch, capsys):
    _setup(monkeypatch, enrich, ["x", "--story-id", "s1"])
    monkeypatch.setattr(enrich, "enrich_story", lambda *_: {"enriched": 2, "failed": 0})
    enrich.main()
    assert _events(capsys) == [
        {"event": "result", "status": "ok", "story_id": "s1", "enriched": 2, "failed": 0}
    ]


def test_backfill_embeddings_result(monkeypatch, capsys):
    _setup(monkeypatch, backfill, ["x", "--story-id", "s1"])
    monkeypatch.setattr(backfill, "get_db_connection", MagicMock())
    monkeypatch.setattr(backfill, "backfill_story", lambda *_: {"blocks": 1, "embedded": 1, "chapters": 1})
    backfill.main()
    event = _events(capsys)[-1]
    assert event["event"] == "result" and event["embedded"] == 1


def test_enrich_images_without_api_key_fails(monkeypatch):
    monkeypatch.setattr("sys.argv", ["x", "--story-id", "s1"])
    monkeypatch.setattr(enrich, "GEMINI_API_KEY", None)
    with pytest.raises(SystemExit) as exit_info:
        enrich.main()
    assert exit_info.value.code == 1


def test_load_to_db_missing_input_fails(tmp_path):
    assert run_script("load_to_db.py", tmp_path / "nope.json").returncode == 1


@pytest.mark.parametrize("argv", [["x", "--story-id", "s1"], ["x", "--all"]])
def test_extract_graph_exits_1_when_every_attempted_chapter_failed(monkeypatch, capsys, argv):
    _setup(monkeypatch, graph, argv)
    conn = MagicMock()
    conn.cursor.return_value.__enter__.return_value.fetchall.return_value = [("s1", "t")]
    monkeypatch.setattr(graph, "get_db_connection", lambda: conn)
    monkeypatch.setattr(graph, "extract_story", lambda *_: {"chapters": 0, "failed": 2})
    with pytest.raises(SystemExit) as exit_info:
        graph.main()
    assert exit_info.value.code == 1
    event = _events(capsys)[-1]
    assert event["event"] == "result" and event["status"] == "error"


def test_extract_graph_partial_failure_succeeds(monkeypatch, capsys):
    _setup(monkeypatch, graph, ["x", "--story-id", "s1"])
    monkeypatch.setattr(graph, "extract_story", lambda *_: {"chapters": 1, "failed": 2})
    graph.main()
    assert _events(capsys)[-1]["failed"] == 2
