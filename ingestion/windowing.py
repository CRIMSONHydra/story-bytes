"""What a block's embedding is computed from. Mirrored in backend/src/services/chunk.ts.

Stored blocks never repeat text (the reader renders them all), so the retrieval context a split would
lose is added here instead: the embedding input is the last paragraph of the block immediately before
(same chapter), a blank line, then the block. A short previous block (a scene break) adds nothing, and
neither does an image, so context never crosses a scene boundary.
"""

import re
from typing import Optional

# Blocks of this many characters or fewer (scene breaks and the like) carry nothing searchable.
MIN_SUBSTANTIAL_CHARS = 10
# One unbroken paragraph can be any length; keep only its tail so the input stays within the model's.
CONTEXT_MAX_CHARS = 1200


def embedding_input(previous_block: Optional[str], block: str) -> str:
    previous = (previous_block or "").strip()
    if len(previous) <= MIN_SUBSTANTIAL_CHARS:
        return block
    last_paragraph = re.split(r"\n\s*\n", previous)[-1]
    return f"{last_paragraph[-CONTEXT_MAX_CHARS:]}\n\n{block}"
