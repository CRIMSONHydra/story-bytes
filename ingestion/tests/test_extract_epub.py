"""Tests for ingestion/epub/extract_epub.py."""

import json

import pytest
from ebooklib import epub

from ingestion.epub.extract_epub import (
    aggregate_chapter_text,
    flatten_toc,
    process_epub,
    infer_title_from_blocks,
    normalise_whitespace,
    resolve_href,
)
from ingestion.tests.helpers import PNG, make_epub, result_event, run_script


# ---------------------------------------------------------------------------
# normalise_whitespace
# ---------------------------------------------------------------------------

class TestNormaliseWhitespace:
    def test_collapses_multiple_spaces(self):
        assert normalise_whitespace("hello   world") == "hello world"

    def test_collapses_newlines(self):
        assert normalise_whitespace("hello\n\nworld") == "hello world"

    def test_collapses_tabs_and_mixed(self):
        assert normalise_whitespace("hello\t  \n world") == "hello world"

    def test_strips_leading_and_trailing(self):
        assert normalise_whitespace("  hello  ") == "hello"

    def test_empty_string(self):
        assert normalise_whitespace("") == ""

    def test_already_clean(self):
        assert normalise_whitespace("hello world") == "hello world"

    def test_only_whitespace(self):
        assert normalise_whitespace("   \n\t  ") == ""

    def test_single_word(self):
        assert normalise_whitespace("hello") == "hello"


# ---------------------------------------------------------------------------
# resolve_href
# ---------------------------------------------------------------------------

class TestResolveHref:
    def test_relative_path_from_nested_base(self):
        result = resolve_href("OEBPS/Text/ch1.html", "Images/foo.jpg")
        # urljoin with base "OEBPS/Text/" + "Images/foo.jpg" => "OEBPS/Text/Images/foo.jpg"
        assert result == "OEBPS/Text/Images/foo.jpg"

    def test_relative_path_with_parent_traversal(self):
        result = resolve_href("OEBPS/Text/ch1.html", "../Images/foo.jpg")
        assert result == "OEBPS/Images/foo.jpg"

    def test_none_input_returns_none(self):
        assert resolve_href("OEBPS/Text/ch1.html", None) is None

    def test_empty_string_returns_none(self):
        assert resolve_href("OEBPS/Text/ch1.html", "") is None

    def test_absolute_path(self):
        result = resolve_href("OEBPS/Text/ch1.html", "/images/cover.jpg")
        assert result is not None
        assert "cover.jpg" in result

    def test_same_directory(self):
        result = resolve_href("OEBPS/Text/ch1.html", "ch2.html")
        assert result == "OEBPS/Text/ch2.html"


# ---------------------------------------------------------------------------
# aggregate_chapter_text
# ---------------------------------------------------------------------------

class TestAggregateChapterText:
    def test_joins_text_blocks(self):
        blocks = [
            {"type": "text", "text": "First paragraph."},
            {"type": "text", "text": "Second paragraph."},
        ]
        result = aggregate_chapter_text(blocks)
        assert result == "First paragraph.\n\nSecond paragraph."

    def test_skips_image_blocks(self):
        blocks = [
            {"type": "text", "text": "Before image."},
            {"type": "image", "src": "img.jpg", "alt": None},
            {"type": "text", "text": "After image."},
        ]
        result = aggregate_chapter_text(blocks)
        assert result == "Before image.\n\nAfter image."

    def test_empty_list(self):
        assert aggregate_chapter_text([]) == ""

    def test_skips_blocks_with_empty_text(self):
        blocks = [
            {"type": "text", "text": ""},
            {"type": "text", "text": "Real content."},
        ]
        result = aggregate_chapter_text(blocks)
        assert result == "Real content."

    def test_skips_blocks_missing_text_key(self):
        blocks = [
            {"type": "text"},
            {"type": "text", "text": "Has text."},
        ]
        result = aggregate_chapter_text(blocks)
        assert result == "Has text."

    def test_only_image_blocks(self):
        blocks = [
            {"type": "image", "src": "a.jpg"},
            {"type": "image", "src": "b.jpg"},
        ]
        assert aggregate_chapter_text(blocks) == ""


# ---------------------------------------------------------------------------
# infer_title_from_blocks
# ---------------------------------------------------------------------------

class TestInferTitleFromBlocks:
    def test_returns_first_text_block(self):
        blocks = [
            {"type": "text", "text": "Chapter 1: The Beginning"},
            {"type": "text", "text": "Once upon a time..."},
        ]
        assert infer_title_from_blocks(blocks) == "Chapter 1: The Beginning"

    def test_truncates_to_120_chars(self):
        long_text = "A" * 200
        blocks = [{"type": "text", "text": long_text}]
        result = infer_title_from_blocks(blocks)
        assert len(result) == 120
        assert result == "A" * 120

    def test_empty_blocks_returns_none(self):
        assert infer_title_from_blocks([]) is None

    def test_no_text_blocks_returns_none(self):
        blocks = [
            {"type": "image", "src": "cover.jpg"},
            {"type": "image", "src": "page1.jpg"},
        ]
        assert infer_title_from_blocks(blocks) is None

    def test_skips_empty_text_blocks(self):
        blocks = [
            {"type": "text", "text": ""},
            {"type": "text", "text": "Real Title"},
        ]
        assert infer_title_from_blocks(blocks) == "Real Title"

    def test_skips_blocks_without_text_key(self):
        blocks = [
            {"type": "text"},
            {"type": "text", "text": "Fallback Title"},
        ]
        assert infer_title_from_blocks(blocks) == "Fallback Title"


# ---------------------------------------------------------------------------
# End-to-end extraction
# ---------------------------------------------------------------------------

def _extract(tmp_path, **kwargs):
    src = make_epub(tmp_path / "book.epub", **kwargs)
    out = tmp_path / "out"
    return json.loads(process_epub(src, out).read_text()), out


def _texts(chapter):
    return " ".join(b["text"] for b in chapter["content"] if b["type"] == "text")


class TestSceneBreaks:
    @pytest.mark.parametrize("marker", ["***", "---", "# # #"])
    def test_scene_break_paragraph_does_not_recurse(self, tmp_path, marker):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", f"<p>one</p><p>{marker}</p><p>two</p>")],
                           toc=[("One", "a.xhtml")])
        blocks = data["chapters"][0]["content"]
        assert [b["text"] for b in blocks] == ["one", "***", "two"]


def _paragraphs(tmp_path, body):
    data, _ = _extract(tmp_path, docs=[("a.xhtml", body)], toc=[("One", "a.xhtml")])
    return data["chapters"][0]["text"].split("\n\n")


class TestInlineText:
    """Text is joined as written: an element boundary is not a word boundary."""

    @pytest.mark.parametrize("body, expected", [
        ('<p><span class="dropcap">W</span>hen I woke\u2026</p>', ["When I woke\u2026"]),
        ('<div><span class="big">W</span><span class="caps">hen I woke up.</span></div>', ["When I woke up."]),
        ('<p>\u201c<span>T</span><span>he end.</span></p>', ["\u201cThe end."]),
        ('<p><span>I</span><span> </span>was a man.</p>', ["I was a man."]),
        ('<p>A <i>splash</i>, the <b>end</b>.</p>', ["A splash, the end."]),
        ('<p>one\n  <i>two</i>\n  three</p>', ["one two three"]),
    ])
    def test_inline_elements(self, tmp_path, body, expected):
        assert _paragraphs(tmp_path, body) == expected

    @pytest.mark.parametrize("tag", ["p", "div"])
    def test_drop_cap_in_its_own_block(self, tmp_path, tag):
        body = f'<{tag} class="dropcap">W</{tag}>\n<p>hen I woke.</p><p>Later.</p>'
        assert _paragraphs(tmp_path, body) == ["When I woke.", "Later."]

    def test_quoted_drop_cap_in_its_own_block(self, tmp_path):
        assert _paragraphs(tmp_path, '<div class="initial">\u201cW</div><p>hen?</p>') == ["\u201cWhen?"]

    @pytest.mark.parametrize("cap", [
        '<p class="drop-cap">W</p>', '<p style="float: left" class="x first-letter">W</p>',
        '<div class="DropCap"><p>W</p></div>', "<p><span>W</span></p>", "<p><b>W</b></p>",
        "<div><big>W</big></div>",
    ])
    def test_marked_drop_caps_are_merged(self, tmp_path, cap):
        assert _paragraphs(tmp_path, f"{cap}<p>hen I woke.</p>") == ["When I woke."]

    def test_a_written_space_after_an_own_block_letter_is_kept(self, tmp_path):
        assert _paragraphs(tmp_path, "<div><span>I</span></div><p> was there.</p>") == ["I was there."]

    def test_a_space_written_after_the_letter_is_kept(self, tmp_path):
        assert _paragraphs(tmp_path, '<p class="dropcap">I </p><p>was there.</p>') == ["I was there."]
        assert _paragraphs(tmp_path, '<p class="dropcap">W\n  </p><p>hen?</p>') == ["When?"]

    def test_a_css_reset_is_not_a_drop_cap(self, tmp_path):
        body = '<p style="font-weight: initial">I</p><p>had never seen it.</p>'
        assert _paragraphs(tmp_path, body) == ["I", "had never seen it."]

    def test_the_initial_letter_property_is_a_drop_cap(self, tmp_path):
        assert _paragraphs(tmp_path, '<p style="-webkit-initial-letter: 3">W</p><p>hen?</p>') == ["When?"]

    def test_an_unmarked_lone_letter_is_its_own_paragraph(self, tmp_path):
        assert _paragraphs(tmp_path, "<p>I</p><p>had never seen it.</p>") == ["I", "had never seen it."]

    def test_a_lone_letter_before_a_capitalised_paragraph_stays(self, tmp_path):
        assert _paragraphs(tmp_path, "<p>I</p><p>The first part.</p>") == ["I", "The first part."]

    def test_block_boundaries_still_separate_words(self, tmp_path):
        body = "<div><p>inside</p>tail<span> end</span></div><table><tr><td>a</td><td>b</td></tr></table>"
        assert " ".join(_paragraphs(tmp_path, body)).split() == ["inside", "tail", "end", "a", "b"]

    def test_named_html_entities_survive(self, tmp_path):
        assert _paragraphs(tmp_path, "<p>a&nbsp;b&mdash;c &amp; d &lt;e&gt;</p>") == ["a b\u2014c & d <e>"]

    def test_a_document_that_is_not_xml_is_still_read(self, tmp_path):
        assert _paragraphs(tmp_path, "<p>one<br><i>two</p>") == ["one", "two"]

    @pytest.mark.parametrize("body, expected", [
        ("<dl><dt>Name</dt><dd>Rudeus</dd></dl>", ["Name", "Rudeus"]),
        ("<figure><figcaption>The map</figcaption></figure><aside>Note</aside>", ["The map", "Note"]),
        ("<pre>a</pre><pre>b</pre>", ["a", "b"]),
        ("<ul>one<li>two</li></ul><ol>three</ol>", ["one", "two", "three"]),
        ("<table><caption>Title</caption><tr><th>a</th><td>b</td></tr></table>", ["Title", "a", "b"]),
        ("<header>Top</header><nav>Menu</nav><center>Mid</center><footer>End</footer>",
         ["Top", "Menu", "Mid", "End"]),
        ("<main>a</main><address>b</address>", ["a", "b"]),
    ])
    def test_minified_block_elements_do_not_glue_words(self, tmp_path, body, expected):
        assert _paragraphs(tmp_path, body) == expected

    def test_comments_are_not_text(self, tmp_path):
        assert _paragraphs(tmp_path, "<p>one<!-- note --> two</p>") == ["one two"]


class TestChapterBoundaries:
    def test_no_toc_gives_one_chapter_per_spine_document(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>A</p>"), ("b.xhtml", "<p>B</p>"),
                                           ("blank.xhtml", ""), ("c.xhtml", "<p>C</p>")])
        assert [_texts(c) for c in data["chapters"]] == ["A", "B", "C"]
        assert [c["order"] for c in data["chapters"]] == [0, 1, 2]
        assert data["chapter_breaks_detected"] is True

    def test_no_toc_single_document(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>A</p>")])
        assert len(data["chapters"]) == 1
        assert data["chapter_breaks_detected"] is False

    def test_spine_content_before_first_toc_entry_is_kept(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("pre.xhtml", "<p>before</p>"), ("a.xhtml", "<p>A</p>"),
                                           ("b.xhtml", "<p>B</p>")],
                           toc=[("One", "a.xhtml"), ("Two", "b.xhtml")])
        assert [c["title"] for c in data["chapters"]] == ["One", "Two"]
        assert _texts(data["chapters"][0]) == "before A"

    def test_several_anchors_into_one_file_split_at_the_anchors(self, tmp_path):
        body = ('<p>intro</p><h1 id="c1">H1</h1><p>first</p>'
                '<h1><a id="c2"/>H2</h1><p>second</p>')
        data, _ = _extract(tmp_path, docs=[("a.xhtml", body)],
                           toc=[("One", "a.xhtml#c1"), ("Two", "a.xhtml#c2")])
        assert [c["title"] for c in data["chapters"]] == ["One", "Two"]
        assert _texts(data["chapters"][0]) == "intro H1\n\nfirst"
        assert _texts(data["chapters"][1]) == "H2\n\nsecond"
        assert data["chapter_breaks_detected"] is True
        # The file's raw HTML holds chapter two, so chapter one must not carry it.
        assert data["chapters"][0]["raw_html"] == []
        assert len(data["chapters"][1]["raw_html"]) == 1

    def test_missing_anchor_is_attributed_to_the_later_chapter(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", '<p id="c1">first</p><p>second</p>')],
                           toc=[("One", "a.xhtml#c1"), ("Two", "a.xhtml#gone")])
        assert [c["title"] for c in data["chapters"]] == ["Two"]

    def test_nested_section_link_starts_its_own_chapter(self):
        links = flatten_toc([(epub.Section("Part 2", "p.xhtml"), [epub.Link("c.xhtml", "Ch", "c")])])
        assert [link.href for link in links] == ["p.xhtml", "c.xhtml"]

    def test_front_matter_flag(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>x</p>"), ("b.xhtml", "<p>y</p>")],
                           toc=[("Table of Contents", "a.xhtml"), ("The Discovery", "b.xhtml")])
        assert [c["is_front_matter"] for c in data["chapters"]] == [True, False]


class TestVolumeHint:
    def test_from_calibre_series_index(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>A</p>")], title="Book Vol. 9",
                           extra_meta='<meta name="calibre:series_index" content="3.0"/>')
        assert data["volume_number_hint"] == 3

    def test_from_title(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>A</p>")], title="Saga - Volume 04")
        assert data["volume_number_hint"] == 4

    def test_absent(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", "<p>A</p>")], title="Facebook 3 Evol 2")
        assert data["volume_number_hint"] is None


class TestImages:
    def test_images_are_written_and_src_is_relative(self, tmp_path):
        data, out = _extract(tmp_path, docs=[("Text/a.xhtml", '<p>A</p><img src="../Images/p.png"/>')],
                             images={"Images/p.png": PNG})
        image = [b for b in data["chapters"][0]["content"] if b["type"] == "image"][0]
        assert image["src"].startswith("book_images/") and image["src"].endswith(".png")
        assert (out / image["src"]).read_bytes() == PNG
        assert image["archive_path"] == "Images/p.png"

    def test_missing_image_has_null_src(self, tmp_path):
        data, _ = _extract(tmp_path, docs=[("a.xhtml", '<p>A</p><img src="nope.png"/>')])
        image = data["chapters"][0]["content"][-1]
        assert image["src"] is None and image["archive_path"] == "nope.png"


class TestCli:
    def test_success_emits_result_line(self, tmp_path):
        src = make_epub(tmp_path / "book.epub", docs=[("a.xhtml", "<p>A</p>")])
        proc = run_script("epub/extract_epub.py", src, "-o", tmp_path / "out")
        assert proc.returncode == 0, proc.stderr
        event = result_event(proc)
        assert event["chapters"] == 1
        assert event["chapter_breaks_detected"] is False
        assert event["output"].endswith("book.json")

    def test_corrupted_epub_exits_non_zero(self, tmp_path):
        bad = tmp_path / "bad.epub"
        bad.write_bytes(b"not a zip")
        proc = run_script("epub/extract_epub.py", bad, "-o", tmp_path / "out")
        assert proc.returncode == 1
        assert '"result"' not in proc.stdout

    def test_one_bad_file_in_a_directory_fails_the_run(self, tmp_path):
        make_epub(tmp_path / "a.epub", docs=[("a.xhtml", "<p>A</p>")])
        (tmp_path / "b.epub").write_bytes(b"junk")
        proc = run_script("epub/extract_epub.py", tmp_path, "-o", tmp_path / "out")
        assert proc.returncode == 1
        assert (tmp_path / "out" / "a.json").exists()

    def test_empty_directory_exits_non_zero(self, tmp_path):
        proc = run_script("epub/extract_epub.py", tmp_path, "-o", tmp_path / "out")
        assert proc.returncode == 1

    def test_epub_without_content_exits_non_zero(self, tmp_path):
        src = make_epub(tmp_path / "book.epub", docs=[("a.xhtml", "")])
        proc = run_script("epub/extract_epub.py", src, "-o", tmp_path / "out")
        assert proc.returncode == 1


def test_character_page_chapters_are_marked(tmp_path):
    data, _ = _extract(
        tmp_path,
        docs=[("cast.xhtml", "<h1>Characters</h1><p>Rudy, a boy.</p>"),
              ("one.xhtml", "<h1>Chapter 1</h1><p>The gate opened at dawn.</p>")],
        toc=[("Characters", "cast.xhtml"), ("Chapter 1", "one.xhtml")])
    assert [(c["title"], c["is_character_page"], c["is_front_matter"]) for c in data["chapters"]] == [
        ("Characters", True, False), ("Chapter 1", False, False)]
