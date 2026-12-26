"""Tests for ingestion/graph/link_foreshadow.py build_link — validation + hint/guard flow.

Gemini is never called: generate_hint and the payoff-leak guard are monkeypatched so the
spoiler-safety logic (guard fail-closed, regeneration, dropped links) is tested in isolation.
"""

from unittest.mock import MagicMock

import pytest

from ingestion.graph import link_foreshadow as lf


@pytest.fixture
def client():
    return MagicMock()


class TestBuildLinkValidation:
    def test_rejects_payoff_not_after_setup(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "hint")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        raw = {"setup_chapter": 5, "payoff_chapter": 5, "setup_summary": "s", "payoff_summary": "p"}
        assert lf.build_link(client, raw) is None
        raw["payoff_chapter"] = 3
        assert lf.build_link(client, raw) is None

    def test_rejects_missing_summaries(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "hint")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        assert lf.build_link(client, {"setup_chapter": 1, "payoff_chapter": 4, "setup_summary": "", "payoff_summary": "p"}) is None
        assert lf.build_link(client, {"setup_chapter": 1, "payoff_chapter": 4, "setup_summary": "s", "payoff_summary": ""}) is None

    def test_rejects_non_integer_chapters(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "hint")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        assert lf.build_link(client, {"setup_chapter": "x", "payoff_chapter": 4, "setup_summary": "s", "payoff_summary": "p"}) is None

    def test_rejects_gap_below_minimum(self, client, monkeypatch):
        # Adjacent chapters (gap 1) are not genuine foreshadowing — rejected.
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "hint")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        assert lf.MIN_FORESHADOW_GAP == 2
        assert lf.build_link(client, {"setup_chapter": 5, "payoff_chapter": 6, "setup_summary": "s", "payoff_summary": "p"}) is None
        # Gap == MIN_FORESHADOW_GAP is accepted.
        assert lf.build_link(client, {"setup_chapter": 5, "payoff_chapter": 7, "setup_summary": "s", "payoff_summary": "p"}) is not None


class TestBuildLinkGuardFlow:
    RAW = {"setup_chapter": 6, "payoff_chapter": 40, "setup_summary": "A locked door in the cellar.",
           "payoff_summary": "The door hides the villain's lair.", "significance": "major", "confidence": 0.9}

    def test_clean_hint_passes(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "An odd locked door, easy to overlook.")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        link = lf.build_link(client, self.RAW)
        assert link is not None
        assert link["guard_status"] == "clean"
        assert link["emphasis_hint"] == "An odd locked door, easy to overlook."
        assert link["setup_chapter_order"] == 6 and link["payoff_chapter_order"] == 40
        assert link["significance"] == "major"
        # The payoff summary is stored (server-side) but the hint must not equal it.
        assert link["payoff_summary"] == "The door hides the villain's lair."

    def test_leaky_hint_regenerated_to_flagged(self, client, monkeypatch):
        hints = iter(["The door hides the villain's lair!", "Just an odd locked door."])
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: next(hints))
        # setup clean, first hint leaks, second is clean.
        leaks = iter([False, True, False])
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: next(leaks))
        link = lf.build_link(client, self.RAW)
        assert link["guard_status"] == "flagged"
        assert link["emphasis_hint"] == "Just an odd locked door."

    def test_leaking_setup_summary_drops_the_link_without_writing_a_hint(self, client, monkeypatch):
        hint = MagicMock(return_value="An odd door.")
        monkeypatch.setattr(lf, "generate_hint", hint)
        monkeypatch.setattr(lf.guard, "check_payoff_leak",
                            lambda c, text, p, *_: text == self.RAW["setup_summary"])
        assert lf.build_link(client, self.RAW) is None
        hint.assert_not_called()

    def test_persistently_leaky_hint_drops_the_link(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: "The villain lives behind it!")
        monkeypatch.setattr(lf.guard, "check_payoff_leak",
                            lambda c, text, p, *_: text != self.RAW["setup_summary"])
        assert lf.build_link(client, self.RAW) is None

    def test_no_hint_generated_drops_the_link(self, client, monkeypatch):
        monkeypatch.setattr(lf, "generate_hint", lambda c, s, *_: None)
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda c, h, p, *_: False)
        assert lf.build_link(client, self.RAW) is None


class TestGuardFailsClosed:
    def test_raising_client_is_a_leak(self):
        client = MagicMock()
        client.models.generate_content.side_effect = RuntimeError("model down")
        assert lf.guard.check_payoff_leak(client, "hint", "payoff") is True

    @pytest.mark.parametrize("reply", ["not json at all", "", "[1, 2]", "7", '{"reason": "x"}'])
    def test_unusable_reply_is_a_leak(self, reply):
        client = MagicMock()
        client.models.generate_content.return_value.text = reply
        client.models.generate_content.return_value.usage_metadata = None
        assert lf.guard.check_payoff_leak(client, "hint", "payoff") is True


class TestPrompts:
    def test_every_extraction_and_linking_prompt_forbids_outside_knowledge(self):
        from ingestion.graph import extract_appearance, prompts

        for text in (prompts.build_graph_prompt("T", 1, "", "body"), prompts.build_foreshadow_prompt("beats"),
                     prompts.build_hint_prompt("setup"), extract_appearance._PROMPT):
            assert "unpublished manuscript" in text and "Use ONLY the provided text" in text


def _seed_story_with_link(pg, prompt_version=2):
    with pg, pg.cursor() as cur:
        cur.execute("INSERT INTO stories (title) VALUES ('s') RETURNING story_id")
        story_id = str(cur.fetchone()[0])
        cur.execute("INSERT INTO kg_plot_threads (story_id, name, first_chapter_order) "
                    "VALUES (%s, 'door', 1) RETURNING thread_id", (story_id,))
        thread_id = cur.fetchone()[0]
        for order in (1, 5):
            cur.execute("INSERT INTO kg_thread_beats (thread_id, chapter_order, beat_kind, description) "
                        "VALUES (%s, %s, 'setup', 'd')", (thread_id, order))
        cur.execute(
            """INSERT INTO kg_foreshadow_links (story_id, setup_chapter_order, payoff_chapter_order,
                   setup_summary, emphasis_hint, payoff_summary, extraction_model, prompt_version)
               VALUES (%s, 1, 5, 'old setup', 'old hint', 'old payoff', 'm', %s)""", (story_id, prompt_version))
    return story_id


def _setups(pg, story_id):
    with pg, pg.cursor() as cur:
        cur.execute("SELECT setup_summary FROM kg_foreshadow_links WHERE story_id = %s", (story_id,))
        return [r[0] for r in cur.fetchall()]


NEW_LINK = {"setup_chapter": 1, "payoff_chapter": 5, "setup_summary": "new setup", "payoff_summary": "p",
            "thread": "door"}


class TestLinkRebuild:
    @pytest.fixture(autouse=True)
    def _quiet(self, monkeypatch):
        monkeypatch.setattr(lf, "CALL_DELAY", 0)
        monkeypatch.setattr(lf, "generate_hint", lambda *_: "new hint")
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda *_: False)

    @pytest.mark.parametrize("data", [None, {"links": []}, {"links": "junk"}, {"links": [{"bad": 1}]}, []])
    def test_empty_regeneration_keeps_existing_links(self, pg, monkeypatch, data):
        story_id = _seed_story_with_link(pg)
        monkeypatch.setattr(lf, "generate_json", lambda *_a, **_k: data)
        assert lf.link_story(story_id, MagicMock())["stored"] == 0
        assert _setups(pg, story_id) == ["old setup"]

    def test_failed_regeneration_keeps_existing_links(self, pg, monkeypatch):
        story_id = _seed_story_with_link(pg)

        def _down(*_a, **_k):
            raise RuntimeError("model down")
        monkeypatch.setattr(lf, "generate_json", _down)
        with pytest.raises(RuntimeError):
            lf.link_story(story_id, MagicMock())
        assert _setups(pg, story_id) == ["old setup"]

    def test_all_links_rejected_by_the_guard_keeps_existing_links(self, pg, monkeypatch):
        story_id = _seed_story_with_link(pg)
        monkeypatch.setattr(lf, "generate_json", lambda *_a, **_k: {"links": [NEW_LINK]})
        monkeypatch.setattr(lf.guard, "check_payoff_leak", lambda *_: True)
        stats = lf.link_story(story_id, MagicMock())
        assert (stats["stored"], stats["blocked"]) == (0, 1)
        assert _setups(pg, story_id) == ["old setup"]

    def test_successful_regeneration_replaces_links_of_every_prompt_version(self, pg, monkeypatch):
        story_id = _seed_story_with_link(pg)
        monkeypatch.setattr(lf, "generate_json", lambda *_a, **_k: {"links": [NEW_LINK]})
        assert lf.link_story(story_id, MagicMock())["stored"] == 1
        assert _setups(pg, story_id) == ["new setup"]

    @pytest.mark.parametrize("data", [None, {"links": []}])
    def test_unguarded_legacy_links_are_deleted_even_if_nothing_replaces_them(self, pg, monkeypatch, data):
        story_id = _seed_story_with_link(pg, prompt_version=1)
        monkeypatch.setattr(lf, "generate_json", lambda *_a, **_k: data)
        lf.link_story(story_id, MagicMock())
        assert _setups(pg, story_id) == []
