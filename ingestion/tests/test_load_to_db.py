"""Tests for ingestion/load_to_db.py."""

import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from ingestion.load_to_db import load_json_data, parse_args
from ingestion.loader.assets import guess_media_type
from ingestion.loader.story import (
    StoryOptions,
    compute_series_title,
    file_sha256,
    resolve_content_type,
    upsert_story,
)


# ---------------------------------------------------------------------------
# resolve_content_type
# ---------------------------------------------------------------------------

class TestResolveContentType:
    def test_cli_cbz_returns_comic(self):
        assert resolve_content_type({}, "cbz") == "comic"

    def test_cli_cbr_returns_comic(self):
        assert resolve_content_type({}, "cbr") == "comic"

    def test_cli_comic_returns_comic(self):
        assert resolve_content_type({}, "comic") == "comic"

    def test_cli_manga_returns_manga(self):
        assert resolve_content_type({}, "manga") == "manga"

    def test_cli_none_json_has_comic(self):
        data = {"content_type": "comic"}
        assert resolve_content_type(data, None) == "comic"

    def test_cli_none_json_has_manga(self):
        data = {"content_type": "manga"}
        assert resolve_content_type(data, None) == "manga"

    def test_cli_none_json_no_content_type(self):
        assert resolve_content_type({}, None) == "novel"

    def test_cli_epub_returns_novel(self):
        assert resolve_content_type({}, "epub") == "novel"

    def test_cli_none_json_has_novel(self):
        # "novel" is not in ("comic", "manga"), so falls through to default
        data = {"content_type": "novel"}
        assert resolve_content_type(data, None) == "novel"

    def test_cli_none_json_unknown_content_type(self):
        data = {"content_type": "audiobook"}
        assert resolve_content_type(data, None) == "novel"


# ---------------------------------------------------------------------------
# compute_series_title
# ---------------------------------------------------------------------------

class TestComputeSeriesTitle:
    def test_volume_with_dash(self):
        assert compute_series_title("Mushoku Tensei - Volume 01") == "Mushoku Tensei"

    def test_vol_dot_with_number(self):
        result = compute_series_title("Mushoku Tensei: Jobless Reincarnation Vol. 3")
        assert result == "Mushoku Tensei: Jobless Reincarnation"

    def test_volume_with_parenthetical(self):
        result = compute_series_title("Title - Volume 01 (Author)")
        assert result == "Title"

    def test_no_volume_suffix(self):
        assert compute_series_title("Short Title") == "Short Title"

    def test_vol_without_dot(self):
        assert compute_series_title("Title Vol 2") == "Title"

    def test_empty_string(self):
        assert compute_series_title("") == ""

    def test_volume_uppercase(self):
        result = compute_series_title("My Book VOLUME 5")
        assert result == "My Book"

    def test_dash_separator_normalized_to_colon(self):
        result = compute_series_title("Series - Subseries")
        assert result == "Series: Subseries"

    def test_em_dash_separator(self):
        result = compute_series_title("Series \u2014 Volume 1")
        assert result == "Series"

    def test_en_dash_separator(self):
        result = compute_series_title("Series \u2013 Volume 2")
        assert result == "Series"


# ---------------------------------------------------------------------------
# guess_media_type
# ---------------------------------------------------------------------------

class TestGuessMediaType:
    def test_jpg(self):
        assert guess_media_type(Path("photo.jpg")) == "image/jpeg"

    def test_jpeg(self):
        assert guess_media_type(Path("photo.jpeg")) == "image/jpeg"

    def test_png(self):
        assert guess_media_type(Path("image.png")) == "image/png"

    def test_gif(self):
        assert guess_media_type(Path("anim.gif")) == "image/gif"

    def test_webp(self):
        assert guess_media_type(Path("modern.webp")) == "image/webp"

    def test_bmp(self):
        assert guess_media_type(Path("old.bmp")) == "image/bmp"

    def test_unknown_defaults_to_jpeg(self):
        assert guess_media_type(Path("file.xyz")) == "image/jpeg"

    def test_no_extension_defaults_to_jpeg(self):
        assert guess_media_type(Path("noext")) == "image/jpeg"


# ---------------------------------------------------------------------------
# load_json_data
# ---------------------------------------------------------------------------

class TestLoadJsonData:
    def test_loads_valid_json(self, tmp_path):
        data = {"title": "Test Story", "chapters": []}
        json_file = tmp_path / "test.json"
        json_file.write_text(json.dumps(data), encoding="utf-8")

        result = load_json_data(json_file)
        assert result == data

    def test_loads_unicode_content(self, tmp_path):
        data = {"title": "\u6a5f\u52d5\u6226\u58eb\u30ac\u30f3\u30c0\u30e0", "authors": ["\u5bcc\u91ce\u7531\u60a0\u5b63"]}
        json_file = tmp_path / "unicode.json"
        json_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        result = load_json_data(json_file)
        assert result["title"] == "\u6a5f\u52d5\u6226\u58eb\u30ac\u30f3\u30c0\u30e0"

    def test_loads_nested_structure(self, tmp_path):
        data = {
            "title": "Book",
            "chapters": [
                {
                    "title": "Ch1",
                    "content": [{"type": "text", "text": "Hello"}],
                }
            ],
        }
        json_file = tmp_path / "nested.json"
        json_file.write_text(json.dumps(data), encoding="utf-8")

        result = load_json_data(json_file)
        assert result["chapters"][0]["content"][0]["text"] == "Hello"

    def test_file_not_found_raises(self, tmp_path):
        with pytest.raises(FileNotFoundError):
            load_json_data(tmp_path / "nonexistent.json")


# ---------------------------------------------------------------------------
# story identity
# ---------------------------------------------------------------------------

class TestFileSha256:
    def test_depends_on_content_not_name(self, tmp_path):
        (tmp_path / "a.txt").write_text("same")
        (tmp_path / "b.txt").write_text("same")
        (tmp_path / "c.txt").write_text("other")
        assert file_sha256(tmp_path / "a.txt") == file_sha256(tmp_path / "b.txt")
        assert file_sha256(tmp_path / "a.txt") != file_sha256(tmp_path / "c.txt")


def _cursor(*fetches):
    cursor = MagicMock()
    cursor.fetchone.side_effect = list(fetches)
    return cursor


def _options(**overrides):
    return StoryOptions(**{"content_type": "novel", "source_sha256": "abc", "source_stem": "book",
                           **overrides})


class TestUpsertStory:
    def test_inserts_with_hash_identity_series_and_volume_hint(self):
        cursor = _cursor(None, None, ("new-id",))  # hash, legacy identifier, RETURNING
        data = {"identifier": "isbn-1", "title": "My Book - Volume 3", "volume_number_hint": 3}
        assert upsert_story(cursor, data, _options()) == "new-id"
        sql, params = cursor.execute.call_args_list[-1].args
        assert "INSERT INTO stories" in sql and "epub_path" not in sql
        assert params[0] == "sha256:abc"
        assert params[5] == "My Book"
        assert params[6] == 3

    def test_volume_flag_beats_the_hint(self):
        cursor = _cursor(None, ("new-id",))
        upsert_story(cursor, {"title": "T", "volume_number_hint": 3}, _options(volume_number=7))
        assert cursor.execute.call_args_list[-1].args[1][6] == 7

    def test_volume_is_null_without_flag_or_hint(self):
        cursor = _cursor(None, ("new-id",))
        upsert_story(cursor, {"title": "T"}, _options())
        assert cursor.execute.call_args_list[-1].args[1][6] is None

    def test_updates_the_row_with_the_same_hash(self):
        cursor = _cursor(("existing",), ("Saga", 1, "Saga", 1))  # hash, RETURNING old and new grouping
        assert upsert_story(cursor, {"title": "T"}, _options()) == "existing"
        sql = cursor.execute.call_args_list[-1].args[0]
        assert "UPDATE stories" in sql and "epub_path" not in sql

    def test_identifier_reused_by_a_different_title_is_a_new_story(self):
        cursor = _cursor(None, ("old", "Volume One"), ("new-id",))
        data = {"identifier": "isbn-1", "title": "Volume Two"}
        assert upsert_story(cursor, data, _options()) == "new-id"

    def test_same_identifier_and_title_but_different_text_is_a_new_story(self):
        cursor = _cursor(None, ("old", "Saga"), ("new-id",))
        cursor.fetchall.return_value = [("y" * 600,)]
        data = {"identifier": "isbn-1", "title": "Saga", "chapters": [{"text": "x" * 600}]}
        assert upsert_story(cursor, data, _options()) == "new-id"

    def test_stem_identifier_without_shared_text_is_a_new_story(self):
        cursor = _cursor(None, ("old", "chapter1"), ("new-id",))
        cursor.fetchall.return_value = [("another " * 80,)]
        data = {"identifier": "chapter1", "title": "chapter1", "chapters": [{"text": "different " * 80}]}
        assert upsert_story(cursor, data, _options(source_stem="chapter1")) == "new-id"

    def test_stem_identifier_with_no_text_at_all_is_a_new_story(self):
        cursor = _cursor(None, ("old", "scan"), ("new-id",))
        data = {"identifier": "scan", "title": "scan", "chapters": [{"text": ""}]}
        assert upsert_story(cursor, data, _options(source_stem="scan")) == "new-id"


class TestArguments:
    def test_diff_is_the_default_mode(self):
        args = parse_args(["x.json"])
        assert args.mode == "diff"
        assert args.volume_number is None and args.append_to_story is None

    def test_append_to_story_must_be_a_uuid(self):
        with pytest.raises(SystemExit):
            parse_args(["x.json", "--append-to-story", "nope"])
