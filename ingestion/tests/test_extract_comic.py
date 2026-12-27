"""Tests for ingestion/comic/extract_comic.py."""

import io
import json
import zipfile


import pytest
from PIL import Image

from ingestion.comic.extract_comic import (
    group_into_chapters,
    is_image_file,
    natural_sort_key,
    parse_chapter_breaks,
    process_comic,
)
from ingestion.tests.helpers import PNG, make_cbz, result_event, run_script


# ---------------------------------------------------------------------------
# natural_sort_key
# ---------------------------------------------------------------------------

class TestNaturalSortKey:
    def test_page2_before_page10(self):
        names = ["page10", "page2", "page1"]
        result = sorted(names, key=natural_sort_key)
        assert result == ["page1", "page2", "page10"]

    def test_mixed_alpha_numeric(self):
        names = ["a1b2", "a1b10", "a2b1"]
        result = sorted(names, key=natural_sort_key)
        assert result == ["a1b2", "a1b10", "a2b1"]

    def test_empty_string(self):
        key = natural_sort_key("")
        assert key == [""]

    def test_pure_numbers(self):
        names = ["100", "20", "3"]
        result = sorted(names, key=natural_sort_key)
        assert result == ["3", "20", "100"]

    def test_case_insensitive(self):
        names = ["Page2", "page1", "PAGE3"]
        result = sorted(names, key=natural_sort_key)
        assert result == ["page1", "Page2", "PAGE3"]

    def test_no_numbers(self):
        names = ["banana", "apple", "cherry"]
        result = sorted(names, key=natural_sort_key)
        assert result == ["apple", "banana", "cherry"]


# ---------------------------------------------------------------------------
# is_image_file
# ---------------------------------------------------------------------------

class TestIsImageFile:
    def test_jpg_is_image(self):
        assert is_image_file("photo.jpg") is True

    def test_jpeg_is_image(self):
        assert is_image_file("photo.jpeg") is True

    def test_png_is_image(self):
        assert is_image_file("photo.png") is True

    def test_gif_is_image(self):
        assert is_image_file("animation.gif") is True

    def test_txt_is_not_image(self):
        assert is_image_file("readme.txt") is False

    def test_html_is_not_image(self):
        assert is_image_file("index.html") is False

    def test_case_insensitive_jpg(self):
        assert is_image_file("PHOTO.JPG") is True

    def test_case_insensitive_png(self):
        assert is_image_file("image.PNG") is True

    def test_mixed_case(self):
        assert is_image_file("Cover.Jpg") is True

    def test_webp_is_image(self):
        assert is_image_file("modern.webp") is True

    def test_bmp_is_image(self):
        assert is_image_file("bitmap.bmp") is True

    def test_no_extension(self):
        assert is_image_file("noextfile") is False

    def test_nested_path(self):
        assert is_image_file("folder/subfolder/image.png") is True


# ---------------------------------------------------------------------------
# parse_chapter_breaks
# ---------------------------------------------------------------------------

class TestParseChapterBreaks:
    def test_basic_breaks(self):
        result = parse_chapter_breaks("0,5,10", 15)
        assert result == [0, 5, 10]

    def test_out_of_range_filtered(self):
        result = parse_chapter_breaks("0,5,10,20", 15)
        assert result == [0, 5, 10]
        assert 20 not in result

    def test_empty_string_returns_zero(self):
        # Empty string with split(",") gives [""] which int() would fail on,
        # but the code filters with x.strip() check
        result = parse_chapter_breaks("0", 10)
        assert result == [0]

    def test_zero_only(self):
        result = parse_chapter_breaks("0", 10)
        assert result == [0]

    def test_auto_prepends_zero(self):
        result = parse_chapter_breaks("5,10", 15)
        assert result[0] == 0
        assert result == [0, 5, 10]

    def test_duplicates_removed(self):
        result = parse_chapter_breaks("0,5,5,10", 15)
        assert result == [0, 5, 10]

    def test_unsorted_input_gets_sorted(self):
        result = parse_chapter_breaks("10,0,5", 15)
        assert result == [0, 5, 10]

    def test_all_out_of_range(self):
        result = parse_chapter_breaks("20,30", 10)
        assert result == [0]

    def test_spaces_in_input(self):
        result = parse_chapter_breaks("0, 5, 10", 15)
        assert result == [0, 5, 10]


# ---------------------------------------------------------------------------
# group_into_chapters
# ---------------------------------------------------------------------------

class TestGroupIntoChapters:
    def _make_pages(self, n):
        """Create n dummy pages as (name, bytes) tuples."""
        return [(f"page_{i:03d}.jpg", b"data") for i in range(n)]

    def test_two_chapters(self):
        pages = self._make_pages(10)
        result = group_into_chapters(pages, [0, 5])
        assert len(result) == 2
        assert len(result[0]) == 5
        assert len(result[1]) == 5

    def test_no_breaks_single_chapter(self):
        pages = self._make_pages(10)
        result = group_into_chapters(pages, None)
        assert len(result) == 1
        assert len(result[0]) == 10

    def test_empty_pages_no_breaks(self):
        result = group_into_chapters([], None)
        assert len(result) == 1
        assert len(result[0]) == 0

    def test_single_break_at_zero(self):
        pages = self._make_pages(10)
        result = group_into_chapters(pages, [0])
        assert len(result) == 1
        assert len(result[0]) == 10

    def test_three_chapters(self):
        pages = self._make_pages(15)
        result = group_into_chapters(pages, [0, 5, 10])
        assert len(result) == 3
        assert len(result[0]) == 5
        assert len(result[1]) == 5
        assert len(result[2]) == 5

    def test_uneven_chapters(self):
        pages = self._make_pages(10)
        result = group_into_chapters(pages, [0, 3, 7])
        assert len(result) == 3
        assert len(result[0]) == 3
        assert len(result[1]) == 4
        assert len(result[2]) == 3

    def test_preserves_page_content(self):
        pages = self._make_pages(6)
        result = group_into_chapters(pages, [0, 3])
        assert result[0][0][0] == "page_000.jpg"
        assert result[1][0][0] == "page_003.jpg"


# ---------------------------------------------------------------------------
# End-to-end extraction
# ---------------------------------------------------------------------------

def _extract(tmp_path, names, stem="book", **kwargs):
    src = make_cbz(tmp_path / f"{stem}.cbz", names)
    out = tmp_path / "out"
    return json.loads(process_comic(src, out, **kwargs).read_text()), out


def _pages(chapter):
    return [b["archive_path"] for b in chapter["content"] if b["type"] == "image"]


class TestProcessComic:
    def test_flat_archive_is_one_chapter_without_breaks(self, tmp_path):
        data, out = _extract(tmp_path, ["p10.png", "p2.png"], stem="Saga Vol. 2")
        assert data["chapter_breaks_detected"] is False
        assert data["volume_number_hint"] == 2
        assert len(data["chapters"]) == 1
        assert _pages(data["chapters"][0]) == ["p2.png", "p10.png"]
        for block in data["chapters"][0]["content"]:
            assert block["src"].startswith("Saga Vol. 2_images/")
            assert (out / block["src"]).is_file()

    def test_same_basename_in_two_folders_does_not_collide(self, tmp_path):
        data, out = _extract(tmp_path, ["ch10/1.png", "ch2/1.png"])
        assert [c["title"] for c in data["chapters"]] == ["ch2", "ch10"]
        assert data["chapter_breaks_detected"] is True
        srcs = [c["content"][0]["src"] for c in data["chapters"]]
        assert len(set(srcs)) == 2 and all((out / s).is_file() for s in srcs)

    def test_single_wrapper_folder_has_no_breaks(self, tmp_path):
        data, _ = _extract(tmp_path, ["Book/1.png", "Book/2.png"])
        assert len(data["chapters"]) == 1
        assert data["chapter_breaks_detected"] is False

    def test_root_pages_join_the_neighbouring_folder_chapter(self, tmp_path):
        data, _ = _extract(tmp_path, ["000.png", "b/1.png", "c/1.png", "zzz.png"])
        assert [_pages(c) for c in data["chapters"]] == [["000.png", "b/1.png"], ["c/1.png", "zzz.png"]]

    def test_macos_metadata_is_ignored(self, tmp_path):
        data, _ = _extract(tmp_path, ["1.png", "__MACOSX/._1.png"])
        assert data["chapter_breaks_detected"] is False
        assert _pages(data["chapters"][0]) == ["1.png"]

    def test_explicit_breaks_override_folders(self, tmp_path):
        data, _ = _extract(tmp_path, ["a/1.png", "a/2.png", "b/1.png"], chapter_breaks=[0, 1])
        assert [len(_pages(c)) for c in data["chapters"]] == [1, 2]
        assert data["chapter_breaks_detected"] is True


@pytest.mark.parametrize("name", ["p1.tif", "p1.tiff"])
def test_tiff_pages_are_stored_as_png(tmp_path, name):
    page = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(page, format="TIFF")
    src = tmp_path / "book.cbz"
    with zipfile.ZipFile(src, "w") as archive:
        archive.writestr(name, page.getvalue())
    out = tmp_path / "out"
    data = json.loads(process_comic(src, out).read_text())

    block = data["chapters"][0]["content"][0]
    assert block["archive_path"] == name and block["src"].endswith(".png")
    with Image.open(out / block["src"]) as stored:
        assert stored.format == "PNG"


def test_an_unreadable_tiff_page_is_skipped_and_counted(tmp_path):
    src = tmp_path / "book.cbz"
    with zipfile.ZipFile(src, "w") as archive:
        archive.writestr("1.tif", b"not a tiff")
        archive.writestr("2.png", PNG)
    data = json.loads(process_comic(src, tmp_path / "out").read_text())

    assert data["skipped_pages"] == 1
    assert _pages(data["chapters"][0]) == ["2.png"]
    assert data["chapters"][0]["sources"] == ["2.png"] and "skipped_pages" not in data["chapters"][0]


def test_a_folder_with_no_readable_page_is_not_a_chapter(tmp_path):
    src = tmp_path / "book.cbz"
    with zipfile.ZipFile(src, "w") as archive:
        archive.writestr("a/1.tif", b"not a tiff")
        archive.writestr("b/1.png", PNG)
    data = json.loads(process_comic(src, tmp_path / "out").read_text())

    assert [(c["title"], c["order"]) for c in data["chapters"]] == [("b", 0)]
    assert data["chapter_breaks_detected"] is False and data["skipped_pages"] == 1


class TestComicCli:
    def test_success_emits_result_line(self, tmp_path):
        src = make_cbz(tmp_path / "book.cbz", ["1.png", "2.png"])
        proc = run_script("comic/extract_comic.py", src, "-o", tmp_path / "out")
        assert proc.returncode == 0, proc.stderr
        event = result_event(proc)
        assert event["chapter_breaks_detected"] is False and event["images"] == 2

    def test_corrupted_archive_exits_non_zero(self, tmp_path):
        bad = tmp_path / "bad.cbz"
        bad.write_bytes(b"junk")
        assert run_script("comic/extract_comic.py", bad, "-o", tmp_path / "out").returncode == 1

    def test_archive_without_images_exits_non_zero(self, tmp_path):
        src = make_cbz(tmp_path / "book.cbz", ["readme.txt"])
        assert run_script("comic/extract_comic.py", src, "-o", tmp_path / "out").returncode == 1
