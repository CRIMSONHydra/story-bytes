"""Builders for tiny on-disk fixtures, plus a runner for the extractor CLIs."""

import json
import subprocess
import sys
import zipfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]

PNG = b"\x89PNG\r\n\x1a\n" + b"fake-image-bytes"


def run_script(script: str, *args) -> subprocess.CompletedProcess:
    """Run an ingestion script the way the backend does (by path, from the project root)."""
    return subprocess.run(
        [sys.executable, str(PROJECT_ROOT / "ingestion" / script), *map(str, args)],
        cwd=PROJECT_ROOT, capture_output=True, text=True, timeout=60,
    )


def result_event(proc: subprocess.CompletedProcess) -> dict:
    """The last stdout line must be the JSONL result event."""
    event = json.loads(proc.stdout.strip().splitlines()[-1])
    assert event["event"] == "result"
    return event


def xhtml(body: str) -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml">'
        f"<head><title>t</title></head><body>{body}</body></html>"
    )


def make_epub(path: Path, docs, toc=(), images=None, title="Book", extra_meta="") -> Path:
    """docs: [(name, body)] in spine order. toc: [(label, href)]. images: {name: bytes}."""
    images = images or {}
    manifest = ['<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>']
    spine = []
    for i, (name, _) in enumerate(docs):
        manifest.append(f'<item id="d{i}" href="{name}" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="d{i}"/>')
    for i, name in enumerate(images):
        manifest.append(f'<item id="i{i}" href="{name}" media-type="image/png"/>')
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f'<dc:identifier id="uid">id-1</dc:identifier><dc:title>{title}</dc:title>'
        f"<dc:language>en</dc:language>{extra_meta}</metadata>"
        f'<manifest>{"".join(manifest)}</manifest><spine toc="ncx">{"".join(spine)}</spine></package>'
    )
    points = "".join(
        f'<navPoint id="n{i}" playOrder="{i + 1}"><navLabel><text>{label}</text></navLabel>'
        f'<content src="{href}"/></navPoint>'
        for i, (label, href) in enumerate(toc)
    )
    ncx = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
        f"<head/><docTitle><text>{title}</text></docTitle><navMap>{points}</navMap></ncx>"
    )
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" '
            'xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
            '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>'
            "</rootfiles></container>",
        )
        zf.writestr("OEBPS/content.opf", opf)
        zf.writestr("OEBPS/toc.ncx", ncx)
        for name, body in docs:
            zf.writestr(f"OEBPS/{name}", xhtml(body))
        for name, data in images.items():
            zf.writestr(f"OEBPS/{name}", data)
    return path


def make_cbz(path: Path, names) -> Path:
    with zipfile.ZipFile(path, "w") as zf:
        for name in names:
            zf.writestr(name, PNG + name.encode())
    return path
