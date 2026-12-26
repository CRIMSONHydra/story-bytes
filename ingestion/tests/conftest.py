"""Shared fixtures for ingestion tests."""

import os
import sys
import uuid
from pathlib import Path
from unittest.mock import MagicMock
from urllib.parse import unquote, urlsplit

import psycopg2
import pytest

# Ensure the ingestion package is importable
_ingestion_root = Path(__file__).resolve().parent.parent
_project_root = _ingestion_root.parent

if str(_project_root) not in sys.path:
    sys.path.insert(0, str(_project_root))
if str(_ingestion_root) not in sys.path:
    sys.path.insert(0, str(_ingestion_root))


@pytest.fixture(autouse=True)
def _no_usage_database(monkeypatch):
    """Usage accounting must never reach a real database from the test suite."""
    from ingestion import gemini

    monkeypatch.setattr(gemini, "_usage_conn", None)
    # load_to_db.main() sets this for its process; here it must not outlive the test.
    monkeypatch.setattr(gemini, "_account_id", None)
    monkeypatch.setattr(gemini, "_connect_usage", lambda: MagicMock(closed=0))


_MIGRATIONS = _project_root / "db" / "migrations"


def up_sql(path: Path) -> str:
    return path.read_text().split("-- Down Migration")[0]


@pytest.fixture(scope="session")
def temp_database():
    """A throwaway migrated database on the TEST_DATABASE_URL server; never touches its own data."""
    url = os.getenv("TEST_DATABASE_URL")
    if not url:
        pytest.skip("TEST_DATABASE_URL not set: real-Postgres loader tests skipped")
    server = urlsplit(url)
    params = dict(host=server.hostname, port=str(server.port or 5433), user=unquote(server.username or ""),
                  password=unquote(server.password or ""))
    name = f"story_bytes_py_{uuid.uuid4().hex[:10]}"
    admin = psycopg2.connect(dbname=server.path.lstrip("/") or "postgres", **params)
    admin.autocommit = True
    with admin.cursor() as cur:
        cur.execute(f'CREATE DATABASE "{name}"')
    try:
        conn = psycopg2.connect(dbname=name, **params)
        with conn, conn.cursor() as cur:
            for migration in sorted(_MIGRATIONS.glob("*.sql")):
                cur.execute(up_sql(migration))
        conn.close()
        yield {**params, "dbname": name}
    finally:
        with admin.cursor() as cur:
            cur.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        admin.close()


@pytest.fixture
def pg(temp_database, monkeypatch):
    """A connection to an emptied temp database, with DB_* pointing the scripts at it."""
    for key, value in temp_database.items():
        monkeypatch.setenv("DB_NAME" if key == "dbname" else f"DB_{key.upper()}", value)
    conn = psycopg2.connect(**temp_database)
    with conn, conn.cursor() as cur:
        cur.execute("TRUNCATE stories, llm_usage CASCADE")
    yield conn
    conn.close()
