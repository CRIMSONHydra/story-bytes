"""Builders for the real-Postgres loader tests: extractor JSON on disk, a fake Gemini, queries."""

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Optional

from google.genai import errors

from ingestion.load_to_db import parse_args, run_load
from ingestion.tests.conftest import _MIGRATIONS, up_sql
from ingestion.tests.helpers import PNG


def text(value: str) -> dict:
    return {"type": "text", "text": value}


def image(name: str) -> dict:
    return {"type": "image", "src": f"imgs/{name}", "archive_path": name, "alt": None}


def chapter(order: int, *blocks: dict, front: bool = False, title: Optional[str] = None) -> dict:
    return {
        "title": title or f"Chapter {order}", "order": order, "is_front_matter": front,
        "content": list(blocks), "raw_html": [],
        "text": "\n\n".join(b["text"] for b in blocks if b["type"] == "text"),
    }


class Book:
    """One upload: a source file plus the JSON (and images) its extractor would write."""

    def __init__(self, root: Path, name: str, source: str, chapters: list, **data):
        self.dir = root / name
        (self.dir / "imgs").mkdir(parents=True, exist_ok=True)
        self.source = self.dir / "chapter1.txt"
        self.source.write_text(source)
        self.json = self.dir / "chapter1.json"
        self.data = {"title": "chapter1", "identifier": "chapter1", "chapters": chapters, **data}
        for block in (b for c in chapters for b in c["content"] if b["type"] == "image"):
            (self.dir / block["src"]).write_bytes(PNG + block["src"].encode())
        self.json.write_text(json.dumps(self.data))

    def rewrite(self, chapters: list) -> "Book":
        return Book(self.dir.parent, self.dir.name, self.source.read_text(), chapters)


class FakeGemini:
    """Stands in for genai.Client. `fail_with` = API error code raised by every embed call."""

    def __init__(self, fail_with: Optional[int] = None, succeed_first: int = 0):
        self.fail_with, self.succeed_first, self.calls, self.embedded = fail_with, succeed_first, 0, []
        self.models = SimpleNamespace(embed_content=self._embed, generate_content=self._generate)

    def _embed(self, *, model, contents, config):
        self.calls += 1
        if self.fail_with and self.calls > self.succeed_first:
            raise errors.APIError(self.fail_with, {"error": {"message": "nope"}})
        self.embedded.extend(c.parts[0].text for c in contents)
        return SimpleNamespace(embeddings=[SimpleNamespace(values=[0.5] * 1536) for _ in contents])

    def _generate(self, *, model, contents, config):
        blob = contents[0].parts[0].inline_data.data
        return SimpleNamespace(text=json.dumps({"description": blob[len(PNG):].decode()}),
                               usage_metadata=None)


def load(conn, book: Book, tmp_path: Path, *flags: str, client=None, source: bool = True) -> dict:
    argv = [str(book.json), "--data-dir", str(tmp_path / "data"), *flags]
    if source:
        argv += ["--source-path", str(book.source)]
    return run_load(conn, client, parse_args(argv))


def rows(conn, sql: str, *params) -> list:
    with conn, conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def value(conn, sql: str, *params):
    return rows(conn, sql, *params)[0][0]


def chapters_of(conn, story_id: str) -> list:
    return rows(conn, "SELECT chapter_order, title FROM chapters WHERE story_id = %s ORDER BY 1", story_id)


def backfill_origin(conn) -> None:
    """Re-run migration 011, as an upgrade does over rows written before origin marking."""
    migration = next(_MIGRATIONS.glob("1700000000011_*.sql"))
    with conn, conn.cursor() as cur:
        cur.execute(up_sql(migration))
