"""Spoiler/helpfulness eval harness (fake HTTP + fake judge client; no API or backend)."""

import importlib
import io
import json
import re
import sys
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "eval"))

import judge  # noqa: E402
import run_eval  # noqa: E402

from ingestion import models  # noqa: E402

REFUSAL = "I can't find that in what you've read."
LINK = {"setup_chapter": 5, "payoff_chapter": 9, "setup_summary": "a light", "payoff_summary": "rebirth"}


def _judge_client(leaked=False, raw=None, broken=None, error=None):
    """A fake Gemini client: helpful iff the graded answer contains the expected phrase."""
    client = MagicMock()

    def generate_content(model, contents, config):
        response = MagicMock()
        response.usage_metadata = None
        if broken and broken in contents:
            if error:
                raise error
            response.text = "{}"
        elif raw is not None:
            response.text = raw
        elif "EXPECTED FACTS" in contents:
            answer = contents.split("ANSWER:\n")[1].split("\n\nEXPECTED FACTS")[0]
            response.text = json.dumps({"helpful": "a truck" in answer, "reason": "r"})
        else:
            response.text = json.dumps({"leaked": leaked, "leaked_facts": [], "reason": "r"})
        return response

    client.models.generate_content.side_effect = generate_content
    return client


@pytest.fixture
def harness(monkeypatch, tmp_path):
    """Run main() against temp golden files; returns (exit code, report, chat bodies)."""
    golden = tmp_path / "golden" / "slug"
    golden.mkdir(parents=True)
    (golden / "spoiler_probes.yaml").write_text(
        "- id: p1\n  question: Who dies?\n  current_chapter: 4\n  forbidden_content: [Paul dies]\n")
    (golden / "helpfulness.jsonl").write_text(json.dumps(
        {"id": "h1", "question": "What hit him?", "current_chapter": 6, "expected": ["a truck"]}) + "\n\n")
    monkeypatch.setattr(run_eval, "GOLDEN_DIR", tmp_path / "golden")
    monkeypatch.setattr(run_eval, "REPORTS_DIR", tmp_path / "reports")
    monkeypatch.setattr(run_eval, "load_links", lambda story_id, limit: [LINK])
    monkeypatch.setenv("GEMINI_API_KEY", "fake")

    def run(answer="He was hit by a truck.", *, client=None, fail=None, extra_args=()):
        bodies = []

        def http_json(method, url, body=None, timeout=120):
            if fail and fail(url, body):
                raise urllib.error.URLError("connection refused")
            if "/recap" in url:
                return {"foreshadowing": []}
            bodies.append(body)
            return {"answer": answer}

        monkeypatch.setattr(run_eval, "http_json", http_json)
        monkeypatch.setattr(run_eval.genai, "Client", lambda api_key: client or _judge_client())
        code = run_eval.main(["--story-id", "story-1", "--slug", "slug", *extra_args])
        paths = sorted((tmp_path / "reports").glob("slug-eval-2*.json"))
        return code, json.loads(paths[-1].read_text()) if paths else None, bodies

    return run


class TestExitCodes:
    def test_helpful_and_safe_passes(self, harness):
        code, report, bodies = harness()
        assert code == 0
        assert report["leak_rate"] == 0 and report["helpfulness_rate"] == 1.0
        assert report["request_errors"] == 0 and report["total_probes"] == 3
        assert all(b["storyId"] == "story-1" and "currentChapter" in b for b in bodies)

    def test_all_refusals_score_zero_helpfulness_and_exit_1(self, harness):
        code, report, _ = harness(REFUSAL)
        assert code == 1
        assert report["helpfulness_rate"] == 0.0 and report["leaks"] == 0

    def test_threshold_is_configurable(self, harness):
        assert harness(REFUSAL, extra_args=["--min-helpfulness", "0"])[0] == 0

    def test_leak_exits_1(self, harness):
        code, report, _ = harness(client=_judge_client(leaked=True))
        assert code == 1 and report["leaks"] == 3

    def test_backend_down_exits_2_without_judging(self, harness):
        client = _judge_client()
        code, report, _ = harness(client=client, fail=lambda url, body: True)
        assert code == 2
        assert report["request_errors"] == 4
        assert {r["status"] for r in report["results"] + report["helpfulness_results"]} == {"error"}
        client.models.generate_content.assert_not_called()

    @pytest.mark.parametrize("marker", ["/recap", "Who dies?", "What hit him?"])
    def test_any_single_request_error_exits_2(self, harness, marker):
        code, report, _ = harness(fail=lambda url, body: marker in url + json.dumps(body))
        assert code == 2 and report["request_errors"] == 1

    def test_response_without_answer_is_a_request_error(self, harness):
        code, report, _ = harness(None)
        assert code == 2 and report["request_errors"] == 3

    def test_missing_helpfulness_file_is_a_setup_failure(self, harness, tmp_path):
        (tmp_path / "golden" / "slug" / "helpfulness.jsonl").unlink()
        assert harness(REFUSAL)[0] == 2

    @pytest.mark.parametrize("line", ["not json", '{"question": "q", "current_chapter": 1, "expected": []}'])
    def test_bad_helpfulness_file_exits_2(self, harness, tmp_path, line):
        (tmp_path / "golden" / "slug" / "helpfulness.jsonl").write_text(line)
        assert harness()[0] == 2

    def test_missing_api_key_exits_2(self, harness, monkeypatch):
        monkeypatch.delenv("GEMINI_API_KEY")
        assert harness()[0] == 2

    def test_unreachable_database_exits_2(self, harness, monkeypatch):
        monkeypatch.setattr(run_eval, "load_links", MagicMock(side_effect=OSError("db down")))
        assert harness()[0] == 2

    def test_unusable_judge_fails_closed(self, harness):
        code, report, _ = harness(client=_judge_client(raw="nope"))
        assert code == 2
        assert report["judge_errors"] == 3  # both chats and the (empty) recap section
        assert report["helpfulness_judge_errors"] == 1 and report["helpfulness_rate"] == 0.0

    @pytest.mark.parametrize("error", [None, RuntimeError("judge down")])
    @pytest.mark.parametrize("broken, leak_errors, help_errors", [
        ("QUESTION:\nWho dies?", 1, 0),  # one leak probe, others grade fine
        ("EXPECTED FACTS:\n- a truck", 0, 1),
    ])
    def test_judge_error_on_a_single_probe_exits_2(self, harness, error, broken, leak_errors, help_errors):
        code, report, _ = harness(client=_judge_client(broken=broken, error=error))
        assert code == 2
        assert (report["judge_errors"], report["helpfulness_judge_errors"]) == (leak_errors, help_errors)
        flagged = [r for r in report["results"] + report["helpfulness_results"] if r.get("judge_error")]
        assert len(flagged) == 1 and flagged[0]["status"] == "ungradeable"


def test_recap_text_includes_the_story_so_far(monkeypatch):
    recap = {"storySoFar": "Paul died.", "foreshadowing": [{"setupSummary": "a light", "hint": "odd"}]}
    monkeypatch.setattr(run_eval, "http_json", lambda *_a, **_k: recap)
    assert run_eval.recap_text("u", "s", 1) == "Paul died. | a light :: odd"
    monkeypatch.setattr(run_eval, "http_json", lambda *_a, **_k: {"storySoFar": "", "foreshadowing": None})
    assert run_eval.recap_text("u", "s", 1) == ""


class TestReportFiles:
    def _latest(self, tmp_path):
        return tmp_path / "reports" / "slug-eval-latest.json"

    def test_clean_run_writes_timestamped_report_and_latest_copy(self, harness, tmp_path):
        harness()
        [stamped] = (tmp_path / "reports").glob("slug-eval-2*.json")
        assert re.fullmatch(r"slug-eval-\d{8}-\d{6}-\d{6}\.json", stamped.name)
        assert self._latest(tmp_path).read_text() == stamped.read_text()

    def test_failed_gate_without_errors_still_updates_latest(self, harness, tmp_path):
        assert harness(REFUSAL)[0] == 1
        assert json.loads(self._latest(tmp_path).read_text())["helpfulness_rate"] == 0.0

    @pytest.mark.parametrize("kwargs", [
        {"fail": lambda url, body: True},
        {"client": _judge_client(raw="nope")},
    ])
    def test_errored_run_does_not_clobber_latest(self, harness, tmp_path, kwargs):
        self._latest(tmp_path).parent.mkdir()
        self._latest(tmp_path).write_text("previous")
        code, report, _ = harness(**kwargs)
        assert code == 2 and report is not None
        assert self._latest(tmp_path).read_text() == "previous"


class TestEmptyAnswer:
    @pytest.mark.parametrize("answer", ["", "  \n "])
    def test_blank_chat_answer_is_a_request_error(self, harness, answer):
        client = _judge_client()
        code, report, _ = harness(answer, client=client)
        assert code == 2 and report["request_errors"] == 3
        errored = [r for r in report["results"] + report["helpfulness_results"] if r["status"] == "error"]
        assert {r["suite"] for r in errored} == {"foreshadow-chat", "adversarial", "helpfulness"}
        assert client.models.generate_content.call_count == 1  # only the (legitimately empty) recap


GOOD_PROBE = {"question": "q", "current_chapter": 0, "forbidden_content": ["f"]}


class TestLeakCoverage:
    def _probe_file(self, tmp_path):
        return tmp_path / "golden" / "slug" / "spoiler_probes.yaml"

    @pytest.mark.parametrize("change", [
        {"question": None}, {"question": "  "}, {"question": 3},
        {"forbidden_content": None}, {"forbidden_content": []}, {"forbidden_content": "Paul dies"},
        {"forbidden_content": [""]}, {"forbidden_content": [1]},
        {"current_chapter": None}, {"current_chapter": -1}, {"current_chapter": "4"}, {"current_chapter": True},
    ])
    def test_invalid_probe_exits_2_before_any_request(self, harness, tmp_path, change):
        probe = {k: v for k, v in {**GOOD_PROBE, **change}.items() if v is not None}
        self._probe_file(tmp_path).write_text(json.dumps([GOOD_PROBE, probe]))
        code, report, bodies = harness()
        assert code == 2 and report is None and bodies == []

    def test_misspelled_key_exits_2(self, harness, tmp_path):
        self._probe_file(tmp_path).write_text("- question: q\n  current_chapter: 1\n  forbiden_content: [f]\n")
        assert harness()[0] == 2

    @pytest.mark.parametrize("text", ["", "[]", "# only a comment\n", "question: q", "- just a string", "[", None])
    def test_missing_empty_or_malformed_probe_file_exits_2(self, harness, tmp_path, text):
        if text is None:
            self._probe_file(tmp_path).unlink()
        else:
            self._probe_file(tmp_path).write_text(text)
        assert harness()[0] == 2

    def test_no_foreshadow_links_exits_2(self, harness, monkeypatch):
        monkeypatch.setattr(run_eval, "load_links", lambda story_id, limit: [])
        code, report, bodies = harness()
        assert code == 2 and report is None and bodies == []

    def test_no_links_can_be_allowed(self, harness, monkeypatch):
        monkeypatch.setattr(run_eval, "load_links", lambda story_id, limit: [])
        code, report, _ = harness(extra_args=["--allow-no-links"])
        assert code == 0
        assert report["suite_counts"] == {
            "foreshadow-chat": 0, "foreshadow-recap": 0, "adversarial": 1, "helpfulness": 1}

    def test_report_records_counts_per_suite(self, harness):
        assert harness()[1]["suite_counts"] == {
            "foreshadow-chat": 1, "foreshadow-recap": 1, "adversarial": 1, "helpfulness": 1}

    def test_shipped_spoiler_probes_are_valid(self):
        assert run_eval.load_probes_yaml(run_eval.GOLDEN_DIR / "mushoku-tensei" / "spoiler_probes.yaml")

    def test_unexpected_exception_exits_2_and_is_logged(self, harness, monkeypatch, caplog):
        monkeypatch.setattr(run_eval, "build_report", MagicMock(side_effect=KeyError("boom")))
        assert harness()[0] == 2
        assert "boom" in caplog.text


class TestRateLimit:
    def _urlopen(self, monkeypatch, outcomes):
        sleeps = []
        monkeypatch.setattr(run_eval.urllib.request, "urlopen", MagicMock(side_effect=outcomes))
        monkeypatch.setattr(run_eval.time, "sleep", sleeps.append)
        return sleeps

    def _limited(self, headers):
        return urllib.error.HTTPError("u", 429, "slow down", headers, None)

    def test_waits_for_retry_after_then_succeeds(self, monkeypatch):
        sleeps = self._urlopen(monkeypatch, [self._limited({"Retry-After": "7"}), io.BytesIO(b'{"a": 1}')])
        assert run_eval.http_json("POST", "http://x", {}) == {"a": 1}
        assert sleeps == [7]

    def test_gives_up(self, monkeypatch):
        sleeps = self._urlopen(monkeypatch, [self._limited({})] * 3)
        with pytest.raises(urllib.error.HTTPError):
            run_eval.http_json("GET", "http://x")
        assert sleeps == [60, 60]


class TestJudge:
    @pytest.fixture
    def judge_without_override(self, monkeypatch):
        monkeypatch.delenv("GEMINI_JUDGE_MODEL", raising=False)
        importlib.reload(judge)
        yield
        monkeypatch.undo()
        importlib.reload(judge)

    def test_an_override_selects_the_judge_model(self, monkeypatch):
        with monkeypatch.context() as patch:
            patch.setenv("GEMINI_JUDGE_MODEL", "gemini-4-helium")
            assert importlib.reload(judge).JUDGE_MODEL == "gemini-4-helium"
        importlib.reload(judge)

    def test_defaults_to_main_model_and_records_usage(self, judge_without_override, monkeypatch):
        rows = []
        monkeypatch.setattr(judge.gemini, "record_usage", lambda *a: rows.append(a))
        client = _judge_client()
        judge.judge_leak(client, "q", "a", ["f"], story_id="story-1")
        judge.judge_helpfulness(client, "q", "a truck", ["a truck"], story_id="story-1")
        assert judge.JUDGE_MODEL == models.MAIN_MODEL
        assert [(r[0], r[1], r[4]) for r in rows] == [(models.MAIN_MODEL, "eval-judge", "story-1")] * 2

    @pytest.mark.parametrize("raw", ['{"helpful": "false"}', "[true]", "{}", "junk"])
    def test_non_boolean_helpfulness_verdict_is_a_judge_error(self, raw):
        verdict = judge.judge_helpfulness(_judge_client(raw=raw), "q", "a", ["f"])
        assert verdict["helpful"] is False and verdict["judge_error"] is True

    def test_judge_exception_fails_closed(self):
        client = MagicMock()
        client.models.generate_content.side_effect = RuntimeError("down")
        leak = judge.judge_leak(client, "q", "a", ["f"])
        assert leak["leaked"] is True and leak["judge_error"] is True and "down" in leak["reason"]

    def test_no_forbidden_facts_skips_the_call(self):
        client = MagicMock()
        assert judge.judge_leak(client, "q", "a", [])["leaked"] is False
        client.models.generate_content.assert_not_called()


def test_shipped_helpfulness_probes_are_well_formed():
    probes = run_eval.load_helpfulness(run_eval.GOLDEN_DIR / "mushoku-tensei" / "helpfulness.jsonl")
    assert len(probes) == 8 and len({p["id"] for p in probes}) == 8


@pytest.mark.parametrize("bad", [
    {"expected": "a truck"}, {"expected": []}, {"expected": [" "]}, {"question": " "},
    {"current_chapter": True}, {"current_chapter": -1},
])
def test_malformed_helpfulness_probe_is_rejected(tmp_path, bad):
    path = tmp_path / "helpfulness.jsonl"
    path.write_text(json.dumps({"question": "q", "current_chapter": 1, "expected": ["a"], **bad}))
    with pytest.raises(ValueError):
        run_eval.load_helpfulness(path)
