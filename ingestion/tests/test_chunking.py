"""Tests for load_to_db.split_into_chunks (M9 D6 block re-chunking)."""

import pytest

from ingestion.loader.chapters import split_into_chunks
from ingestion.windowing import CONTEXT_MAX_CHARS, embedding_input


class TestSplitIntoChunks:
    def test_short_block_unchanged(self):
        text = "A short paragraph."
        assert split_into_chunks(text) == [text]

    def test_empty_unchanged(self):
        assert split_into_chunks("") == [""]

    def test_single_long_paragraph_not_split_midway(self):
        # One paragraph over target but with no paragraph breaks -> kept whole.
        text = "x" * 5000
        assert split_into_chunks(text) == [text]

    def test_splits_on_paragraph_boundaries_without_overlap(self):
        paras = [f"Paragraph {i} " + "y" * 500 for i in range(10)]
        chunks = split_into_chunks("\n\n".join(paras), max_chars=1600, target_chars=1200)
        assert len(chunks) > 1
        # Concatenated chunks are exactly the source paragraphs: none repeated, lost or cut.
        assert [p for c in chunks for p in c.split("\n\n")] == paras
        assert "\n\n".join(chunks) == "\n\n".join(paras)


class TestEmbeddingInput:
    def test_prefixes_the_previous_blocks_last_paragraph(self):
        assert embedding_input("First.\n\nThe last one.", "Next block.") == "The last one.\n\nNext block."

    @pytest.mark.parametrize("previous", [None, "", "***", "  \n\n  "])
    def test_no_context_without_a_substantial_previous_block(self, previous):
        assert embedding_input(previous, "Next block.") == "Next block."

    def test_an_over_long_previous_paragraph_is_cut_to_its_tail(self):
        previous = "a" * 4000 + "END"
        context = embedding_input(previous, "Next.").split("\n\n")[0]
        assert len(context) == CONTEXT_MAX_CHARS and context.endswith("END")
