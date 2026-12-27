"""Centralized Gemini model IDs for ingestion (plan §11).

Mirrors backend/src/config/models.ts. Kept in one place so a model swap is a one-line,
env-overridable change. Defaults are pinned versions, not `-latest` aliases.
A variable set to nothing counts as unset, as it does in the backend.
"""

import os
from typing import Literal, Optional

from dotenv import load_dotenv

# Load .env here so overrides apply no matter when an importer calls load_dotenv() itself.
load_dotenv()

# Main reasoning model: image tagging/enrichment.
MAIN_MODEL = os.getenv("GEMINI_MAIN_MODEL") or "gemini-3.8-flash"
IMAGE_MODEL = MAIN_MODEL

# Graph extraction, foreshadow linking, appearance facts. A separate knob because extraction quality
# and outside-knowledge leakage differ by model (chosen from docs/model-trial-2026-12.md).
GRAPH_MODEL = os.getenv("GEMINI_GRAPH_MODEL") or "gemini-4-helium"

# Cheap/fast model: payoff-leak guard.
LITE_MODEL = os.getenv("GEMINI_LITE_MODEL") or "gemini-3.5-flash-lite"
GUARD_MODEL = LITE_MODEL

# Image generation (the backend makes the call; mirrored here so both sides agree).
IMAGE_GEN_MODEL = os.getenv("GEMINI_IMAGE_MODEL") or "gemini-nano-banana-3"


# Models known to accept MINIMAL thinking (docs/model-trial-2026-12.md). Others, e.g. gemini-3.8-flash,
# reject the request, so they keep their default.
MINIMAL_THINKING_MODELS = frozenset({"gemini-3.5-flash-lite", "gemini-4-helium"})


def thinking_config(tier: Literal["main", "lite"], model: Optional[str] = None) -> Optional[dict]:
    """Minimal thinking for a lite-tier call whose model (default LITE_MODEL) accepts it, else None
    (the model default)."""
    if tier == "lite" and (model or LITE_MODEL) in MINIMAL_THINKING_MODELS:
        return {"thinking_level": "MINIMAL"}
    return None


# Embedding: gemini-embedding-2 (MRL, multimodal, 8192-token input, auto-normalized at truncated
# dims). No task_type param — task instructions go in the input text. Must match the backend
# (backend/src/config/models.ts + EMBEDDING_MODEL_TAG in llm.ts).
EMBEDDING_MODEL = os.getenv("GEMINI_EMBEDDING_MODEL") or "gemini-embedding-2"
EMBEDDING_DIMENSIONS = int(os.getenv("GEMINI_EMBEDDING_DIMS") or "1536")
# Retrieval matches block_embeddings.model on this tag; keep in sync with backend EMBEDDING_MODEL_TAG.
EMBEDDING_MODEL_TAG = os.getenv("EMBEDDING_MODEL_TAG") or f"{EMBEDDING_MODEL}/{EMBEDDING_DIMENSIONS}"


def embedding_input(text: str, kind: str = "document") -> str:
    """gemini-embedding-2 in-prompt task instruction (query vs document)."""
    return f"task: search result | query: {text}" if kind == "query" else f"text: {text}"
