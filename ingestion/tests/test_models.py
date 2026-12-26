"""Model defaults + thinking-level selection (no API calls)."""

from google.genai import types as genai_types

from ingestion import models


def test_default_model_ids():
    assert models.GRAPH_MODEL == models.IMAGE_MODEL == models.MAIN_MODEL == "gemini-3.8-flash"
    assert models.GUARD_MODEL == models.LITE_MODEL == "gemini-3.5-flash-lite"
    assert models.IMAGE_GEN_MODEL == "gemini-nano-banana-3"


def test_lite_calls_use_minimal_thinking():
    config = genai_types.GenerateContentConfig(thinking_config=models.thinking_config(models.LITE_MODEL))
    assert config.thinking_config.thinking_level == genai_types.ThinkingLevel.MINIMAL


def test_other_models_keep_default_thinking():
    assert models.thinking_config(models.MAIN_MODEL) is None
    assert models.thinking_config("gemini-something-else") is None
