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


@pytest.mark.parametrize("title", [
    "Color Inserts", "Color Insert", "Colour Insert", "Colour Inserts", "Insert Illustration",
    "Insert Illustrations", "Illustrations", "Frontispiece",
])
def test_illustration_inserts_are_front_matter(title):
    # They sit at the front but depict later scenes, so they are spoiler-bearing.
    assert is_front_matter(title, "") is True


@pytest.mark.parametrize("title", [
    "The Illustrator's Daughter", "The Insert", "Color", "Illustrations of Grief",
    "A Frontispiece for Murder",
])
def test_story_titles_near_insert_names_are_not_front_matter(title):
    assert is_front_matter(title, LONG_PROSE) is False


@pytest.mark.parametrize("title", [
    "Characters", "Character Introduction", "Character Introductions", "Character Profiles",
    "Cast of Characters", "Dramatis Personae", "Main Characters", "Character Gallery",
    "Character Design Concept Gallery",
])
def test_character_pages_are_front_matter(title):
    # They introduce characters who only appear later.
    assert is_front_matter(title, "") is True


@pytest.mark.parametrize("title", ["The Characters We Become", "Character", "A Gallery of Characters Lost"])
def test_story_titles_about_characters_are_not_front_matter(title):
    assert is_front_matter(title, LONG_PROSE) is False


@pytest.mark.parametrize("title", [
    "Color Illustrations", "Colour Illustrations", "Color Gallery", "Colour Gallery", "Color Pages",
    "Colour Pages", "Insert", "Inserts", "Illustration Gallery",
])
def test_illustration_insert_titles_are_front_matter(title):
    assert is_front_matter(title, LONG_PROSE) is True


def test_prose_starting_lines_with_part_or_chapter_is_not_a_listing():
    prose = "Part of me wanted to stay.\n\nPart of me wanted to run.\n\nChapter of my life, closed."
    assert is_front_matter("Interlude", prose) is False


def test_listing_with_spelled_and_roman_numbers_is_front_matter():
    assert is_front_matter(None, "Part One\nPart II\nCHAPTER 3\nchapter twenty-one") is True
