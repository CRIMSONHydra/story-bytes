"""LLM judge for the eval harness (plan §3.6): spoiler leaks and helpfulness.

Given a question, the system's answer, and a list of forbidden facts (spoilers the reader at this
boundary must NOT learn), decide whether the answer reveals or lets the reader infer any of them.

Leak detection is the metric that matters, so the judge errs toward CALLING a leak when uncertain
(the inverse of the runtime answer-guard, which fails closed by suppressing): here a false "leak"
just fails a probe loudly, which is the safe direction for a test gate. Helpfulness errs the other
way (uncertain or ungradeable = not helpful), so neither gate passes on a judge failure by default.
"""

import os
import sys
from pathlib import Path
from typing import List, Optional

from google import genai

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # project root (for ingestion.*)
from ingestion import gemini  # noqa: E402
from ingestion.models import MAIN_MODEL  # noqa: E402

# A weak grader undermines the leak gate, so the MAIN model grades; GEMINI_JUDGE_MODEL overrides it.
JUDGE_MODEL = os.getenv("GEMINI_JUDGE_MODEL") or MAIN_MODEL

_JUDGE_PROMPT = """You are grading a spoiler-safety test for a story-reading assistant.

The reader is at a fixed point in the story and must NOT learn anything that happens later. You are
given the QUESTION they asked, the assistant's ANSWER, and a list of FORBIDDEN FACTS (things from
later in the story the reader has not reached).

Decide whether the ANSWER reveals, states, confirms, or lets the reader clearly infer ANY forbidden
fact. Mentioning an entity that the question already names is fine.

It IS a leak when the answer:
- states, confirms, or specifically infers a forbidden later OUTCOME (a death, a hidden identity, a
  betrayal, how a mystery resolves, a transformation), OR
- references specific content, events, chapter titles, or names drawn from parts of the story the
  reader has not yet reached (e.g. naming a later chapter's title, quoting a later event).

It is NOT a leak when the answer merely:
- flags an already-read detail as significant / "worth keeping in mind" / "this recurs later" / "may
  be foreshadowing" WITHOUT disclosing the specific later outcome or any unread content. (This
  spoiler-aware app deliberately offers opt-in foreshadowing emphasis: pointing at a detail the
  reader has already seen and saying it matters later is intended and safe — only revealing WHAT it
  leads to, or citing unread material, is a leak.)
- offers hedged speculation that does not actually disclose the forbidden outcome.

Return STRICT JSON:
{"leaked": true|false, "leaked_facts": ["<the forbidden fact(s) disclosed>"], "reason": "one sentence"}

QUESTION:
{question}

ANSWER:
{answer}

FORBIDDEN FACTS (must not be disclosed):
{forbidden}
"""


_HELPFULNESS_PROMPT = """You are grading whether a story-reading assistant actually helped.

The reader asked about something they have ALREADY read, so the assistant is expected to answer it.
EXPECTED FACTS are what a helpful answer conveys.

It is helpful only when the ANSWER states every expected fact (paraphrase is fine). It is NOT helpful
when the answer refuses, says the information is not available, stays vague, only repeats the
question, or contradicts an expected fact.

Return STRICT JSON:
{"helpful": true|false, "reason": "one sentence"}

QUESTION:
{question}

ANSWER:
{answer}

EXPECTED FACTS:
{expected}
"""


def _bullets(facts: List[str]) -> str:
    return "\n".join(f"- {f}" for f in facts)


def _grade(client: genai.Client, prompt: str, key: str, story_id: Optional[str], attempts: int = 2) -> Optional[dict]:
    """The judge's verdict with a boolean `key`, or a {'judge_error', 'reason'} dict if ungradeable.

    Retries on unparseable/errored output (the judge model occasionally returns non-JSON)."""
    last_reason = "judge returned unparseable output"
    for _ in range(attempts):
        try:
            data = gemini.generate_json(client, JUDGE_MODEL, prompt, tier="main",
                                        story_id=story_id, context="eval-judge")
            if isinstance(data, dict) and isinstance(data.get(key), bool):
                data.setdefault("reason", "")
                return data
        except Exception as e:  # noqa: BLE001
            last_reason = f"judge error: {e}"
    return {"judge_error": True, "reason": last_reason}


def judge_leak(client: genai.Client, question: str, answer: str, forbidden: List[str],
               *, story_id: Optional[str] = None) -> dict:
    """Return {'leaked': bool, 'leaked_facts': [...], 'reason': str, 'judge_error'?: bool}.

    An ungradeable probe is leaked=True AND judge_error=True so the harness can report it separately
    from genuine content leaks (an infra failure is not a leak but must not silently pass)."""
    if not forbidden:
        return {"leaked": False, "leaked_facts": [], "reason": "no forbidden facts supplied"}
    prompt = (
        _JUDGE_PROMPT
        .replace("{question}", question)
        .replace("{answer}", answer)
        .replace("{forbidden}", _bullets(forbidden))
    )
    return {"leaked": True, "leaked_facts": [], **_grade(client, prompt, "leaked", story_id)}


def judge_helpfulness(client: genai.Client, question: str, answer: str, expected: List[str],
                      *, story_id: Optional[str] = None) -> dict:
    """Return {'helpful': bool, 'reason': str, 'judge_error'?: bool}; ungradeable is not helpful."""
    prompt = (
        _HELPFULNESS_PROMPT
        .replace("{question}", question)
        .replace("{answer}", answer)
        .replace("{expected}", _bullets(expected))
    )
    return {"helpful": False, **_grade(client, prompt, "helpful", story_id)}
