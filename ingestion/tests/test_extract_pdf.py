"""Tests for PDF chapter detection: pages carry no blank lines and often repeat running headers."""

import json

import pytest

from ingestion.extract_pdf import split_pages
from ingestion.tests.helpers import make_pdf, result_event, run_script


def _titles(pages):
    return [title for title, _ in split_pages(pages)]


class TestSplitPages:
    def test_running_header_counts_once(self):
        pages = [f"Chapter 1: Start\ntext of page {n}" for n in range(3)]
        chapters = split_pages(pages)
        assert [t for t, _ in chapters] == ["Chapter 1: Start"]
        assert chapters[0][1] == "text of page 0\ntext of page 1\ntext of page 2"

    def test_running_header_is_matched_ignoring_case_and_spacing(self):
        assert _titles(["Chapter 1\na", "CHAPTER  1\nb"]) == ["Chapter 1"]

    def test_header_after_a_mid_page_chapter_start(self):
        pages = ["Chapter 1\na\nChapter 2\nb", "Chapter 2\nc"]
        assert split_pages(pages) == [("Chapter 1", "a"), ("Chapter 2", "b\nc")]

    def test_header_alternating_with_the_book_title(self):
        pages = ["Chapter 1\na", "My Book\nb", "Chapter 1\nc"]
        assert _titles(pages) == ["Chapter 1"]

    def test_heading_only_page_followed_by_headers(self):
        assert split_pages(["Chapter 1", "Chapter 1\nbody"]) == [("Chapter 1", "body")]

    def test_new_header_starts_a_new_chapter(self):
        pages = ["Chapter 1\na", "Chapter 1\nb", "Chapter 2\nc", "Chapter 2\nd"]
        assert split_pages(pages) == [("Chapter 1", "a\nb"), ("Chapter 2", "c\nd")]

    def test_mid_page_heading_needs_no_blank_line(self):
        chapters = split_pages(["Chapter 1\ntext\n\nmore\nChapter 2\nlater secret"])
        assert [t for t, _ in chapters] == ["Chapter 1", "Chapter 2"]
        assert "later secret" not in chapters[0][1] and chapters[1][1] == "later secret"

    @pytest.mark.parametrize("heading", [
        "Chapter 12", "CHAPTER XIV", "Part Two", "Chapter twenty: End", "Prologue",
        "Epilogue - Home", "Interlude", "Chapter Twenty-Nine", "Chapter Thirty", "Chapter Forty-Two",
        "Chapter One Hundred",
    ])
    def test_heading_forms(self, heading):
        assert _titles([f"intro\n{heading}\nbody"]) == ["", heading]

    @pytest.mark.parametrize("line", [
        "chapter of my life was over.", "Part of me knew.", "part two of the plan", "Part did not return.", "Ch. 5", "Chapter", "Chapters 1 and 2",
        "Chapter 1 " + "long " * 20,
    ])
    def test_prose_and_loose_forms_do_not_split(self, line):
        assert _titles([f"intro\n{line}\nbody"]) == [""]

    def test_no_pages(self):
        assert split_pages([]) == []


class TestPdfCli:
    def _extract(self, tmp_path, pages):
        src = make_pdf(tmp_path / "book.pdf", pages)
        proc = run_script("extract_pdf.py", src, "-o", tmp_path / "out")
        assert proc.returncode == 0, proc.stderr
        return json.loads((tmp_path / "out" / "book.json").read_text()), result_event(proc)

    def test_end_to_end_chapters(self, tmp_path):
        data, event = self._extract(tmp_path, [
            ["Chapter 1", "first page"], ["Chapter 1", "more text", "Chapter 2", "later secret"],
        ])
        assert [c["title"] for c in data["chapters"]] == ["Chapter 1", "Chapter 2"]
        assert data["chapters"][1]["text"] == "later secret"
        assert data["chapter_breaks_detected"] is True is event["chapter_breaks_detected"]

    def test_running_headers_report_no_breaks(self, tmp_path):
        data, _ = self._extract(tmp_path, [["Chapter 1: Start", f"page {n}"] for n in range(3)])
        assert len(data["chapters"]) == 1
        assert data["chapter_breaks_detected"] is False
