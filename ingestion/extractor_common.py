"""Shared by the extractors: volume hint, image files on disk, JSON output and the CLI exit contract."""

import hashlib
import json
import logging
import re
import sys
from pathlib import Path, PurePosixPath
from typing import Callable, Iterable, Optional

try:  # dual import: package (pytest / -m) vs standalone (ingestion/ on sys.path)
    from ingestion.jsonl import emit_result
except ImportError:  # pragma: no cover - standalone CLI
    from jsonl import emit_result

_ONES = "one|two|three|four|five|six|seven|eight|nine"
_TEENS = "ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen"
_TENS = "twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety"
_BELOW_HUNDRED = rf"(?:(?:{_TENS})(?:[- ](?:{_ONES}))?|{_TEENS}|{_ONES})"
# "Forty-Two", "One Hundred and Five": a missed heading merges chapters and widens the spoiler boundary.
_NUMBER_WORDS = rf"(?:(?:(?:{_ONES})[- ])?hundred(?:[- ](?:and[- ])?{_BELOW_HUNDRED})?|{_BELOW_HUNDRED})"
# Digits, a well-formed roman numeral (so "Part did..." is not one) or a number word.
_NUMBER = rf"(?i:\d+|(?=[ivxlcdm])m{{0,3}}(?:cm|cd|d?c{{0,3}})(?:xc|xl|l?x{{0,3}})(?:ix|iv|v?i{{0,3}})(?<=[ivxlcdm])|{_NUMBER_WORDS})\b"
# Heading words must be capitalised: wrapped prose starts lines with "part" and "chapter" too.
NUMBERED_HEADING = re.compile(rf"^(?:Chapter|CHAPTER|Part|PART)\s+{_NUMBER}")
ABBREVIATED_HEADING = re.compile(rf"^(?:Ch|CH)\.\s*{_NUMBER}")
NAMED_HEADING = re.compile(r"^(?:Prologue|PROLOGUE|Epilogue|EPILOGUE|Interlude|INTERLUDE)\b")

_VOLUME = re.compile(r"\b(?:vol(?:ume)?\.?|book)\s*(\d+)", re.IGNORECASE)


def volume_hint(title: Optional[str]) -> Optional[int]:
    """Volume number named in a title or file stem, e.g. 'Saga Vol. 3' -> 3."""
    match = _VOLUME.search((title or "").replace("_", " "))
    return int(match.group(1)) if match else None


class ImageWriter:
    """Writes images under `<out>/<stem>_images/`, named by content hash so they cannot collide."""

    def __init__(self, output_dir: Path, stem: str) -> None:
        self.output_dir = output_dir
        self.folder = f"{stem}_images"
        self.written: set = set()

    def write(self, data: bytes, original_name: str) -> str:
        """Return the file's path relative to the output dir."""
        suffix = PurePosixPath(original_name).suffix.lower()
        relative = f"{self.folder}/{hashlib.sha256(data).hexdigest()}{suffix}"
        if relative not in self.written:
            target = self.output_dir / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            self.written.add(relative)
        return relative


def write_output(data: dict, output_dir: Path, stem: str) -> Path:
    """Save the extracted story. A story with nothing in it is a failure, not an empty success."""
    if not any(chapter["content"] for chapter in data["chapters"]):
        raise ValueError(f"No extractable content in {stem}")
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / f"{stem}.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    logging.info("Saved %s (%d chapters)", path, len(data["chapters"]))
    return path


def _summarise(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    images = {
        block["src"]
        for chapter in data["chapters"]
        for block in chapter["content"]
        if block["type"] == "image" and block.get("src")
    }
    return {
        "output": str(path),
        "chapters": len(data["chapters"]),
        "chapter_breaks_detected": data["chapter_breaks_detected"],
        "volume_number_hint": data["volume_number_hint"],
        "images": len(images),
        "skipped_pages": data.get("skipped_pages", 0),
    }


def run_extraction(inputs: Iterable[Path], process: Callable[[Path], Path]) -> None:
    """Process every input, then emit one `result` event; exit 1 if any failed or none were found.

    The event carries the last file's summary at the top level (the backend passes one file) and
    all of them under `files`.
    """
    summaries: list = []
    failed = False
    try:
        for source in inputs:
            try:
                summaries.append(_summarise(process(source)))
            except Exception:  # noqa: BLE001 - keep going so one bad file is not the only report
                logging.exception("Failed to process %s", source)
                failed = True
    except Exception:  # noqa: BLE001 - the input path itself is unusable
        logging.exception("Extraction failed")
        sys.exit(1)
    if failed or not summaries:
        if not summaries:
            logging.error("Nothing was extracted")
        sys.exit(1)
    emit_result(**summaries[-1], files=summaries)
