"""Shared fixtures for ingestion tests."""

import sys
from pathlib import Path
from unittest.mock import MagicMock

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
    monkeypatch.setattr(gemini.psycopg2, "connect", lambda *_, **__: MagicMock(closed=0))
