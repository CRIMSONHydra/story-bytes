"""Model defaults + thinking-level selection (no API calls)."""

import importlib

import pytest
from google.genai import types as genai_types

from ingestion import models


def test_default_model_ids():
    assert models.IMAGE_MODEL == models.MAIN_MODEL == "gemini-3.8-flash"
    assert models.GRAPH_MODEL == "gemini-4-helium"
    assert models.GUARD_MODEL == models.LITE_MODEL == "gemini-3.5-flash-lite"
    assert models.IMAGE_GEN_MODEL == "gemini-nano-banana-3"


def test_lite_calls_use_minimal_thinking():
    config = genai_types.GenerateContentConfig(thinking_config=models.thinking_config("lite"))
    assert config.thinking_config.thinking_level == genai_types.ThinkingLevel.MINIMAL


def test_lite_override_that_rejects_minimal_keeps_default_thinking():
    assert models.thinking_config("lite", "gemini-3.8-flash") is None


def test_main_tier_keeps_default_thinking():
    assert models.thinking_config("main") is None


@pytest.mark.parametrize("override, expected", [("gemini-x", "gemini-x"), ("", "gemini-4-helium")])
def test_graph_model_env_override(monkeypatch, override, expected):
    monkeypatch.setenv("GEMINI_GRAPH_MODEL", override)
    try:
        assert importlib.reload(models).GRAPH_MODEL == expected
    finally:
        monkeypatch.delenv("GEMINI_GRAPH_MODEL")
        importlib.reload(models)
