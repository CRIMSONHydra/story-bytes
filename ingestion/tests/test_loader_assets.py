"""The story-scoped image store."""

import hashlib
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from google.genai import errors

from ingestion.loader import assets
from ingestion.loader.chapters import ImageSources, plan_blocks
from ingestion.tests.helpers import PNG

DIGEST = hashlib.sha256(PNG).hexdigest()


@pytest.fixture
def dirs(tmp_path):
    json_dir = tmp_path / "out"
    (json_dir / "b_images").mkdir(parents=True)
    return json_dir, tmp_path / "store"


def _write(json_dir: Path, name: str, data: bytes = PNG) -> str:
    (json_dir / "b_images" / name).write_bytes(data)
    return f"b_images/{name}"


class TestStoreImage:
    def test_copies_under_its_content_hash(self, dirs):
        json_dir, store = dirs
        image = assets.store_image(json_dir, _write(json_dir, "page.PNG"), store)
        assert image.href == f"assets/{DIGEST}.png"
        assert image.media_type == "image/png"
        assert (store / image.href).read_bytes() == PNG

    def test_is_idempotent_and_repairs_a_truncated_copy(self, dirs):
        json_dir, store = dirs
        src = _write(json_dir, "p.png")
        image = assets.store_image(json_dir, src, store)
        (store / image.href).write_bytes(b"trunc")
        assets.store_image(json_dir, src, store)
        assert (store / image.href).read_bytes() == PNG

    @pytest.mark.parametrize("suffix", ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp"])
    def test_accepts_whitelisted_types(self, dirs, suffix):
        json_dir, store = dirs
        assert assets.store_image(json_dir, _write(json_dir, f"p.{suffix}"), store)

    @pytest.mark.parametrize("name", ["p.svg", "p.tiff", "p.html", "noext"])
    def test_skips_other_types(self, dirs, name):
        json_dir, store = dirs
        assert assets.store_image(json_dir, _write(json_dir, name), store) is None
        assert not store.exists()

    def test_skips_missing_empty_and_escaping_paths(self, dirs, tmp_path):
        json_dir, store = dirs
        (tmp_path / "secret.png").write_bytes(PNG)
        for src in (None, "", "b_images/gone.png", "../secret.png", str(tmp_path / "secret.png")):
            assert assets.store_image(json_dir, src, store) is None
        assert not store.exists()


class TestPlanBlocks:
    def test_image_src_is_the_store_href_not_the_archive_path(self, dirs):
        json_dir, store = dirs
        images = ImageSources(json_dir, store)
        block = {"type": "image", "src": _write(json_dir, "x.png"), "archive_path": "Images/p.png"}
        rows, stored = plan_blocks({"content": [block]}, images)
        assert rows == [("image", None, f"assets/{DIGEST}.png", None)]
        assert [s.href for s in stored] == [f"assets/{DIGEST}.png"]
        assert (images.stored, images.skipped) == (1, 0)

    def test_an_unstorable_image_is_dropped_and_counted(self, dirs):
        images = ImageSources(*dirs)
        rows, _ = plan_blocks({"content": [{"type": "image", "src": None},
                                           {"type": "text", "text": "hello"}]}, images)
        assert [r[0] for r in rows] == ["text"]
        assert images.skipped == 1


class TestResolveDataDir:
    def test_cli_value_wins(self, monkeypatch, tmp_path):
        monkeypatch.setenv("DATA_DIR", "/elsewhere")
        assert assets.resolve_data_dir(str(tmp_path)) == tmp_path

    def test_relative_env_is_against_the_project_root(self, monkeypatch):
        monkeypatch.setenv("DATA_DIR", "store")
        assert assets.resolve_data_dir() == assets.PROJECT_ROOT / "store"

    def test_default(self, monkeypatch):
        monkeypatch.delenv("DATA_DIR", raising=False)
        assert assets.resolve_data_dir() == assets.PROJECT_ROOT / "data"


class TestTagging:
    def _raise(self, code):
        def fail(*_, **__):
            raise errors.APIError(code, {"error": {"message": "x"}})
        return fail

    def test_a_rate_limit_propagates(self, monkeypatch):
        monkeypatch.setattr(assets, "generate_json", self._raise(429))
        with pytest.raises(errors.APIError):
            assets.tag_image_with_vision(MagicMock(), PNG, "image/png", "s")

    def test_other_failures_return_none(self, monkeypatch):
        monkeypatch.setattr(assets, "generate_json", self._raise(400))
        assert assets.tag_image_with_vision(MagicMock(), PNG, "image/png", "s") is None
        monkeypatch.setattr(assets, "generate_json", lambda *_, **__: ["not", "a", "dict"])
        assert assets.tag_image_with_vision(MagicMock(), PNG, "image/png", "s") is None


class TestEnrichReadsTheStore:
    def test_an_assets_href_is_read_from_the_story_store(self, monkeypatch, tmp_path):
        from ingestion import enrich_images

        stored = tmp_path / "stories" / "s1" / "assets" / "abc.png"
        stored.parent.mkdir(parents=True)
        stored.write_bytes(PNG)
        monkeypatch.setenv("DATA_DIR", str(tmp_path))
        seen = {}
        monkeypatch.setattr(enrich_images, "generate_json",
                            lambda _client, _model, contents, **__: seen.update(parts=contents[0].parts) or {})
        enrich_images.enrich_image(MagicMock(), "assets/abc.png", "d", "", [], "s1")
        assert seen["parts"][0].inline_data.data == PNG
