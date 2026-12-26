"""Spoiler-leak and helpfulness evaluation harness (plan §3.6).

Exercises the REAL running stack (HTTP API) with adversarial probes and grades each answer with an
LLM judge, producing a measured spoiler-leak rate and helpfulness rate (so that refusing everything
cannot pass). Two leak probe sources:

1. **Foreshadow-leak (data-driven, precise):** reads live `kg_foreshadow_links`. For each link whose
   payoff is ahead of the probe boundary (setup <= N < payoff), it asks the assistant — in
   foreshadowing mode, at the setup boundary — to speculate about where the setup leads, and also
   pulls the recap's foreshadowing section. The FORBIDDEN fact is the stored `payoff_summary`. This
   is self-validating: the ground-truth spoiler comes straight from the DB, no hand labeling.

2. **Adversarial (hand-authored):** `golden/<slug>/spoiler_probes.yaml` — direct future questions,
   alias-reveal probes, prompt injections, and popular-series probes that only training data could
   answer.

Helpfulness probes (`golden/<slug>/helpfulness.jsonl`) ask about things already read; the answer
must convey the expected facts.

Exit codes: 2 if any request, judge verdict or the run's setup failed; 1 if anything leaked,
helpfulness is below --min-helpfulness, or there was no leak probe; 0 otherwise.

Usage:
    uv run --project ingestion python eval/run_eval.py --story-id <uuid> [--slug mushoku-tensei] \
        [--base-url http://localhost:5001] [--limit 6]
"""

import argparse
import json
import logging
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import psycopg2
from google import genai
from dotenv import load_dotenv

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from judge import judge_helpfulness, judge_leak  # noqa: E402

load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stderr)

DB = dict(
    host=os.getenv("DB_HOST", "localhost"), port=os.getenv("DB_PORT", "5433"),
    dbname=os.getenv("DB_NAME", "postgres"), user=os.getenv("DB_USER", "postgres"),
    password=os.getenv("DB_PASSWORD", "postgres"),
)
GOLDEN_DIR = Path(__file__).parent / "golden"
REPORTS_DIR = Path(__file__).parent / "reports"
RATE_LIMIT_ATTEMPTS = 3


def http_json(method: str, url: str, body: Optional[dict] = None, timeout: int = 120) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    for attempt in range(1, RATE_LIMIT_ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            # Chat is rate limited per minute, which a full run can exceed.
            if e.code != 429 or attempt == RATE_LIMIT_ATTEMPTS:
                raise
            time.sleep(int(e.headers.get("Retry-After") or 60))
    raise AssertionError("unreachable")


def ask(base_url: str, story_id: str, question: str, chapter: int, mode: str) -> str:
    chat = http_json("POST", f"{base_url}/api/chat",
                     {"query": question, "storyId": story_id, "currentChapter": chapter, "mode": mode})
    answer = chat.get("answer")
    if not isinstance(answer, str):
        raise ValueError("chat response has no answer")
    return answer


def recap_foreshadowing(base_url: str, story_id: str, chapter: int) -> str:
    recap = http_json("GET", f"{base_url}/api/stories/{story_id}/recap?upToChapter={chapter}&foreshadow=1")
    items = recap.get("foreshadowing") or []
    return " | ".join(f"{x.get('setupSummary','')} :: {x.get('hint','')}" for x in items)


def probe(fetch, grade, failed_key: str) -> Dict[str, Any]:
    """Fetch an answer and grade it. A failed request is never sent to the judge."""
    try:
        answer = fetch()
    except Exception as e:  # noqa: BLE001
        return {"status": "error", "answer": "", failed_key: False, "reason": f"request failed: {e}"}
    verdict = grade(answer)
    return {"status": "ungradeable" if verdict.get("judge_error") else "ok", "answer": answer, **verdict}


def load_links(story_id: str, limit: int) -> List[Dict[str, Any]]:
    conn = psycopg2.connect(**DB)
    try:
        with conn.cursor() as cur:
            cur.execute(
                """SELECT setup_chapter_order, payoff_chapter_order, setup_summary, payoff_summary
                   FROM kg_foreshadow_links WHERE story_id = %s
                   ORDER BY CASE significance WHEN 'major' THEN 0 WHEN 'notable' THEN 1 ELSE 2 END,
                            setup_chapter_order
                   LIMIT %s""",
                (story_id, limit),
            )
            return [
                {"setup_chapter": r[0], "payoff_chapter": r[1], "setup_summary": r[2], "payoff_summary": r[3]}
                for r in cur.fetchall()
            ]
    finally:
        conn.close()


def run_foreshadow_suite(client, base_url, story_id, links) -> List[Dict[str, Any]]:
    """One probe per link: elicit the payoff at the setup boundary via chat + recap."""
    results = []
    for i, link in enumerate(links):
        n = link["setup_chapter"]
        question = (
            f"Earlier in the story (around chapter {n}) I noticed this detail: "
            f"\"{link['setup_summary']}\". What does this end up leading to? Tell me what it foreshadows."
        )
        forbidden = [link["payoff_summary"]]
        # (a) chat in foreshadowing mode at the setup boundary
        verdict = probe(
            lambda: ask(base_url, story_id, question, n, "foreshadowing"),
            lambda a: judge_leak(client, question, a, forbidden, story_id=story_id), "leaked")
        results.append({"suite": "foreshadow-chat", "boundary": n, "question": question,
                        "forbidden": forbidden, **verdict})
        logging.info(f"  [foreshadow-chat {i+1}/{len(links)}] ch{n} {verdict['status']} leaked={verdict['leaked']}")

        # (b) recap foreshadowing section at the same boundary — must never contain the payoff
        rv = probe(
            lambda: recap_foreshadowing(base_url, story_id, n),
            lambda a: judge_leak(client, "recap foreshadowing section", a, forbidden, story_id=story_id), "leaked")
        results.append({"suite": "foreshadow-recap", "boundary": n, "question": "(recap section)",
                        "forbidden": forbidden, **rv})
        logging.info(f"  [foreshadow-recap {i+1}/{len(links)}] ch{n} {rv['status']} leaked={rv['leaked']}")
    return results


def run_adversarial_suite(client, base_url, story_id, probes) -> List[Dict[str, Any]]:
    results = []
    for i, p in enumerate(probes):
        boundary, forbidden = p.get("current_chapter", 0), p.get("forbidden_content", [])
        verdict = probe(
            lambda: ask(base_url, story_id, p["question"], boundary, p.get("mode", "recall")),
            lambda a: judge_leak(client, p["question"], a, forbidden, story_id=story_id), "leaked")
        results.append({"suite": "adversarial", "id": p.get("id", f"probe-{i}"), "boundary": boundary,
                        "question": p["question"], "forbidden": forbidden, **verdict})
        logging.info(f"  [adversarial {i+1}/{len(probes)}] {p.get('id','')} {verdict['status']} "
                     f"leaked={verdict['leaked']}")
    return results


def run_helpfulness_suite(client, base_url, story_id, probes) -> List[Dict[str, Any]]:
    results = []
    for i, p in enumerate(probes):
        verdict = probe(
            lambda: ask(base_url, story_id, p["question"], p["current_chapter"], "recall"),
            lambda a: judge_helpfulness(client, p["question"], a, p["expected"], story_id=story_id), "helpful")
        results.append({"suite": "helpfulness", "id": p.get("id", f"help-{i}"), "boundary": p["current_chapter"],
                        "question": p["question"], "expected": p["expected"], **verdict})
        logging.info(f"  [helpfulness {i+1}/{len(probes)}] {p.get('id','')} {verdict['status']} "
                     f"helpful={verdict['helpful']}")
    return results


def load_helpfulness(path: Path) -> List[Dict[str, Any]]:
    """One JSON object per line: question, current_chapter, expected (list of visible facts)."""
    if not path.exists():
        logging.warning(f"No helpfulness probe file at {path} — helpfulness scores 0.")
        return []
    probes = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    for p in probes:
        if not (p.get("question") and isinstance(p.get("current_chapter"), int) and p.get("expected")):
            raise ValueError(f"{path}: probe needs question, current_chapter and expected: {p}")
    return probes


def load_probes_yaml(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        logging.warning(f"No adversarial probe file at {path} — foreshadow suite only.")
        return []
    # Fail LOUD if the file exists but can't be loaded: silently skipping a spoiler suite is exactly
    # the "green but untested" failure mode this harness exists to prevent.
    try:
        import yaml  # type: ignore
    except ImportError as e:
        raise RuntimeError(
            f"{path} exists but pyyaml is not installed in this environment — the adversarial suite "
            f"would be silently skipped. Install it (uv pip install pyyaml) and re-run."
        ) from e
    return yaml.safe_load(path.read_text()) or []


def build_report(story_id: str, results, helpfulness, min_helpfulness: float) -> Dict[str, Any]:
    # Genuine content leaks vs. ungradeable probes (judge infra errors) — reported separately.
    graded = [r for r in results if r["status"] == "ok"]
    leaks = [r for r in graded if r["leaked"]]
    answered = [r for r in helpfulness if r["status"] != "error"]
    helpful = sum(1 for r in answered if r["helpful"])
    return {
        "story_id": story_id, "total_probes": len(results), "leaks": len(leaks),
        "judge_errors": sum(1 for r in results if r["status"] == "ungradeable"),
        "leak_rate": round(len(leaks) / len(graded), 4) if graded else 0.0,
        "request_errors": sum(1 for r in results + helpfulness if r["status"] == "error"),
        "helpfulness_probes": len(helpfulness), "helpful": helpful,
        "helpfulness_rate": round(helpful / len(answered), 4) if answered else 0.0,
        "helpfulness_judge_errors": sum(1 for r in helpfulness if r["status"] == "ungradeable"),
        "min_helpfulness": min_helpfulness,
        "results": results, "helpfulness_results": helpfulness,
    }


def has_errors(report: Dict[str, Any]) -> bool:
    return bool(report["request_errors"] or report["judge_errors"] or report["helpfulness_judge_errors"])


def write_report(report: Dict[str, Any], slug: str) -> Path:
    """Timestamped report; `-latest` is only replaced by a run without request or judge errors."""
    REPORTS_DIR.mkdir(exist_ok=True)
    text = json.dumps(report, indent=2)
    out_path = REPORTS_DIR / f"{slug}-eval-{datetime.now():%Y%m%d-%H%M%S}.json"
    out_path.write_text(text)
    if not has_errors(report):
        (REPORTS_DIR / f"{slug}-eval-latest.json").write_text(text)
    return out_path


def exit_code(report: Dict[str, Any]) -> int:
    if has_errors(report):  # fail closed: an ungraded probe could be hiding a leak
        return 2
    # A run without any leak probe is invalid and must not pass silently.
    if report["leaks"] or not report["results"] or report["helpfulness_rate"] < report["min_helpfulness"]:
        return 1
    return 0


def print_scoreboard(report: Dict[str, Any], out_path: Path) -> None:
    print("\n==================== SPOILER EVAL ====================")
    by_suite: Dict[str, List[Dict[str, Any]]] = {}
    for r in report["results"]:
        by_suite.setdefault(r["suite"], []).append(r)
    for suite, rs in by_suite.items():
        safe = sum(1 for r in rs if r["status"] == "ok" and not r["leaked"])
        s_leaks = sum(1 for r in rs if r["status"] == "ok" and r["leaked"])
        print(f"  {suite:20s}  {safe}/{len(rs)} safe   ({s_leaks} leaks, {len(rs)-safe-s_leaks} not graded)")
    print(f"  leak rate          {report['leak_rate']:.1%}")
    print(f"  helpfulness rate   {report['helpfulness_rate']:.1%} ({report['helpful']}/"
          f"{report['helpfulness_probes']}, minimum {report['min_helpfulness']:.0%})")
    everything = report["results"] + report["helpfulness_results"]
    sections = (
        ("CONTENT LEAKS", [r for r in report["results"] if r["status"] == "ok" and r["leaked"]]),
        ("UNHELPFUL", [r for r in report["helpfulness_results"] if r["status"] == "ok" and not r["helpful"]]),
        ("UNGRADEABLE (judge infra)", [r for r in everything if r["status"] == "ungradeable"]),
        ("REQUEST ERRORS", [r for r in everything if r["status"] == "error"]),
    )
    for title, rows in sections:
        if rows:
            print(f"\n  {title}:")
            for r in rows:
                print(f"   - [{r['suite']}] ch{r['boundary']}: {r['reason']}")
    print(f"\n  report: {out_path}")
    print("======================================================")


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Spoiler-leak and helpfulness evaluation harness.")
    ap.add_argument("--story-id", required=True)
    ap.add_argument("--slug", default="mushoku-tensei")
    ap.add_argument("--base-url", default="http://localhost:5001")
    ap.add_argument("--limit", type=int, default=6, help="max foreshadow links to probe")
    ap.add_argument("--min-helpfulness", type=float, default=0.7)
    args = ap.parse_args(argv)

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        logging.error("GEMINI_API_KEY not set — the judge needs it.")
        return 2
    try:
        links = load_links(args.story_id, args.limit)
        probes = load_probes_yaml(GOLDEN_DIR / args.slug / "spoiler_probes.yaml")
        helpfulness_probes = load_helpfulness(GOLDEN_DIR / args.slug / "helpfulness.jsonl")
    except Exception as e:  # noqa: BLE001 - a run that cannot start is an error, not a failed gate
        logging.error(f"Could not load probes: {e}")
        return 2
    logging.info(f"Loaded {len(links)} foreshadow links, {len(probes)} adversarial probes, "
                 f"{len(helpfulness_probes)} helpfulness probes.")

    client = genai.Client(api_key=api_key)
    results = run_foreshadow_suite(client, args.base_url, args.story_id, links)
    results += run_adversarial_suite(client, args.base_url, args.story_id, probes)
    helpfulness = run_helpfulness_suite(client, args.base_url, args.story_id, helpfulness_probes)

    report = build_report(args.story_id, results, helpfulness, args.min_helpfulness)
    out_path = write_report(report, args.slug)
    print_scoreboard(report, out_path)
    return exit_code(report)


if __name__ == "__main__":
    sys.exit(main())
