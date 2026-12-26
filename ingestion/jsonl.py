"""The terminal `result` event of the stdout JSONL contract read by the backend's pythonRunner."""

import json
from typing import Any


def emit_result(**fields: Any) -> None:
    """Print the final success line. Scripts call this once, as their last stdout output."""
    print(json.dumps({"event": "result", "status": "ok", **fields}, default=str), flush=True)
