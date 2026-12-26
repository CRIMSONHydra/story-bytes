"""Tests for ingestion/front_matter.py."""

import pytest

from ingestion.front_matter import is_front_matter

LONG_PROSE = "He walked for a long while.\n\n" * 40


@pytest.mark.parametrize("title", [
    "Table of Contents", "table of contents page", "Contents", "Copyright", "Copyrights",
    "Copyrights and Credits", "Credits", "Cover", "  COVER  ", "Title Page", "About the Author",
    "Newsletter", "Copyright Page",
])
def test_front_matter_titles(title):
    assert is_front_matter(title, LONG_PROSE) is True


@pytest.mark.parametrize("title", [
    "The Discovery", "Cover Story", "Discovered", "Chapter 3: The Cover-Up", "Credits to the Dead",
    "Prologue", "", None, "Chapter 1: Master", "The Contents of the Box",
])
def test_narrative_titles_are_not_front_matter(title):
    assert is_front_matter(title, LONG_PROSE) is False


def test_short_list_of_chapter_titles_is_front_matter():
    text = "Contents of this book\nPrologue\nChapter 1: A\nChapter 2: B\n\nEpilogue"
    assert is_front_matter(None, text) is True


def test_short_prose_is_not_front_matter():
    assert is_front_matter("Interlude", "She left.\n\nNobody followed her.\n\nNot even him.") is False


def test_a_lone_chapter_heading_is_not_front_matter():
    assert is_front_matter(None, "Chapter 4") is False


def test_long_list_of_chapter_titles_is_not_front_matter():
    assert is_front_matter(None, "\n".join(f"Chapter {i}" for i in range(80))) is False


def test_empty_text():
    assert is_front_matter(None, "") is False
