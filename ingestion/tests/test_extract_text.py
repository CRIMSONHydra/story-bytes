"""Tests for the M13 .txt/.md chapter splitter."""

import json

import pytest

from ingestion.extract_text import build_chapters, chapters_from_pairs, split_chapters, story_data
from ingestion.load_to_db import load_json_data
from ingestion.tests.helpers import result_event, run_script


class TestSplitChapters:
    def test_splits_on_markdown_headings(self):
        text = "# Prologue\n\nA man died.\n\n## Chapter 1\n\nHe woke as a baby."
        chapters = split_chapters(text)
        assert [t for t, _ in chapters] == ["Prologue", "Chapter 1"]
        assert "A man died." in chapters[0][1]

    def test_splits_on_chapter_lines(self):
        text = "Chapter One\n\nThe start.\n\nChapter Two\n\nThe middle."
        titles = [t for t, _ in split_chapters(text)]
        assert titles == ["Chapter One", "Chapter Two"]

    def test_no_headings_yields_one_chapter_titled_from_hint(self):
        # A headingless file becomes one chapter that takes the story title.
        chapters = build_chapters("Just some prose with no headings at all.", "My Book", single=False)
        assert len(chapters) == 1
        assert chapters[0]["title"] == "My Book"

    def test_drops_empty_sections_between_real_chapters(self):
        text = "# A\n\nbody a\n\n# Empty\n\n# B\n\nbody b"
        titles = [t for t, _ in split_chapters(text)]
        assert titles == ["A", "B"]  # the body-less "Empty" heading is dropped


class TestBuildChapters:
    def test_single_chapter_mode(self):
        chapters = build_chapters("# Not a split here\n\nbody", "Chapter 12", single=True)
        assert len(chapters) == 1
        assert chapters[0]["order"] == 0
        assert chapters[0]["content"][0]["type"] == "text"

    def test_single_chapter_uses_hint_title(self):
        chapters = build_chapters("plain body no heading", "The Book", single=False)
        assert len(chapters) == 1 and chapters[0]["title"] == "The Book"


class TestHeadingRules:
    def test_chapter_word_mid_paragraph_is_not_a_heading(self):
        text = "He sighed, for that\nchapter of my life was over.\nThen he left."
        assert len(build_chapters(text, "Book", single=False)) == 1

    def test_heading_needs_a_preceding_blank_line(self):
        assert [t for t, _ in split_chapters("body\nChapter 2\nmore")] == [""]

    def test_long_line_is_not_a_heading(self):
        text = "start\n\nPart of " + "a very long sentence " * 6 + "\n\nend"
        assert len(split_chapters(text)) == 1

    @pytest.mark.parametrize("heading", [
        "Chapter 1: The Start", "Ch. 5", "CH.6", "Part Two", "Prologue", "Epilogue: After",
        "Interlude - Roxy",
    ])
    def test_heading_forms(self, heading):
        titles = [t for t, _ in split_chapters(f"intro\n\n{heading}\n\nbody")]
        assert titles == ["", heading]

    def test_words_that_only_start_like_headings(self):
        text = "intro\n\nPartly cloudy\n\nChapters passed\n\nbody"
        assert len(split_chapters(text)) == 1

    @pytest.mark.parametrize("line", [
        "Part of me wanted to stay.", "part two of the plan", "Part did not end there.",
        "chapter 3 of my life", "Chapter and verse",
    ])
    def test_wrapped_prose_is_not_a_heading(self, line):
        assert [t for t, _ in split_chapters(f"intro\n\n{line}\n\nbody")] == [""]

    def test_number_words_past_twenty_split_chapters(self):
        headings = ["Chapter Twenty-Nine", "Chapter Thirty", "Chapter Forty-Two", "Chapter Forty Three",
                    "Chapter One Hundred", "Chapter One Hundred and Five", "Part Ninety-nine"]
        text = "intro\n\n" + "\n\n".join(f"{h}\n\nbody" for h in headings)
        assert [t for t, _ in split_chapters(text)] == ["", *headings]

    def test_front_matter_flag(self):
        chapters = build_chapters("# Copyright\n\nAll rights reserved\n\n# The Discovery\n\nbody", "B", False)
        assert [c["is_front_matter"] for c in chapters] == [True, False]


class TestTextCli:
    def _run(self, tmp_path, body, name="Saga_Vol_3.txt", *extra):
        src = tmp_path / name
        src.write_text(body, encoding="utf-8")
        return run_script("extract_text.py", src, "-o", tmp_path / "out", *extra)

    def test_no_headings(self, tmp_path):
        proc = self._run(tmp_path, "Just prose.")
        assert proc.returncode == 0, proc.stderr
        event = result_event(proc)
        data = json.loads((tmp_path / "out" / "Saga_Vol_3.json").read_text())
        assert data["chapter_breaks_detected"] is False is event["chapter_breaks_detected"]
        assert data["volume_number_hint"] == 3

    def test_with_headings(self, tmp_path):
        proc = self._run(tmp_path, "Chapter 1\n\na\n\nChapter 2\n\nb")
        assert result_event(proc)["chapter_breaks_detected"] is True

    def test_empty_file_exits_non_zero(self, tmp_path):
        assert self._run(tmp_path, "  \n").returncode == 1

    def test_missing_file_exits_non_zero(self, tmp_path):
        assert run_script("extract_text.py", tmp_path / "nope.txt").returncode == 1

    def test_corrupted_pdf_exits_non_zero(self, tmp_path):
        bad = tmp_path / "bad.pdf"
        bad.write_bytes(b"junk")
        assert run_script("extract_pdf.py", bad, "-o", tmp_path / "out").returncode == 1


def test_character_pages_are_marked_in_the_written_json(tmp_path):
    data = story_data("T", "t", chapters_from_pairs([("Characters", "Rudy."), ("Chapter 1", "Prose.")], "T"))
    path = tmp_path / "t.json"
    path.write_text(json.dumps(data))
    loaded = load_json_data(path)["chapters"]
    assert [(c["is_character_page"], c["is_front_matter"]) for c in loaded] == [(True, False), (False, False)]
