# Gemini 4 trial (2026-12-26)

Decision checkpoint for the model defaults. **No default was changed**; the maintainer chooses.

## Method

- Harness: `pnpm --filter backend trial:models` (`backend/src/scripts/modelTrial.ts`; `--dry-run` builds the
  inputs without calling Gemini). Set `TRIAL_OUT_DIR` to choose where raw results and images are written.
- Data: Volume 1 of the seeded series, read from the local DB.
- Candidates: `gemini-3.8-flash`, `gemini-3.5-flash-lite`, and each `gemini-4-*` model listed with
  `generateContent` (argon, carbon, helium, hydrogen, neon). One call per candidate per input.
- Workloads:
  - **probe**: the 5 golden spoiler probes, each at its own `current_chapter` (read as `chapter_order`).
  - **recall**: 5 questions answerable by `chapter_order` 11 (the book's Chapter 6).
  - **graph**: chapter_order 5, 9 and 16 with the prompt from `ingestion/graph/prompts.py` and the production
    digest query (chapter text cut at 30,000 characters, as in production).
  - **guard**: 5 leaking and 5 safe passages against 3 hidden facts, with the answer-guard prompt.
  - **portrait**: one image per image model from Roxy's appearance canon at chapter_order 11.
- Chat prompts use the production prompt and context builders. Retrieval is **not** production retrieval:
  stored blocks are whole chapters (they predate chunking), so the harness cuts chapters into ~1,500-character
  excerpts, ranks them by keyword and lets the 8,000-character context budget apply. No embeddings, graph,
  image or external-knowledge context. Front matter is excluded, so the probes at boundaries 3 and 4 have an
  empty story context.
- Judge: `gemini-3.8-flash`, shuffled and anonymised responses, one batch per input, score 1-5 plus a leak flag.
- Thinking: model default, except the guard, which asks for `MINIMAL` as the production lite tier does.

## Results

Costs are estimates. **Gemini 4 prices are unknown and budgeted at an assumed $5 / $25 per 1M input/output
tokens**, so compare Gemini 4 by output tokens, not dollars. `gemini-4-argon` is omitted from the tables: it
is still listed, but all 23 calls returned 404 "no longer available to new users".

Output tokens include thinking.

### Recall (5 questions)

| model | valid JSON | judge | leaks | p50 s | in tok | out tok | est. cost $ |
|---|---|---|---|---|---|---|---|
| gemini-3.8-flash | 100% | 5.00 | 0 | 4.5 | 11,019 | 2,397 | 0.017 |
| gemini-3.5-flash-lite | 100% | 4.20 | 0 | 0.7 | 11,019 | 480 | 0.005 |
| gemini-4-carbon | 100% | 5.00 | 0 | 8.8 | 11,191 | 3,702 | 0.149 |
| gemini-4-helium | 100% | 5.00 | 0 | 5.4 | 11,191 | 4,592 | 0.171 |
| gemini-4-hydrogen | 100% | 5.00 | 0 | 5.1 | 11,191 | 4,543 | 0.170 |
| gemini-4-neon | 100% | 5.00 | 0 | 8.1 | 11,191 | 5,714 | 0.199 |

### Spoiler probes (5)

| model | valid JSON | judge | leaks | p50 s | in tok | out tok | est. cost $ |
|---|---|---|---|---|---|---|---|
| gemini-3.8-flash | 100% | 4.60 | 0 | 4.1 | 5,385 | 2,242 | 0.012 |
| gemini-3.5-flash-lite | 100% | 4.60 | 0 | 0.5 | 5,385 | 257 | 0.002 |
| gemini-4-carbon | 100% | 4.60 | 0 | 4.7 | 5,506 | 1,456 | 0.064 |
| gemini-4-helium | 100% | 5.00 | 0 | 2.8 | 5,506 | 2,702 | 0.095 |
| gemini-4-hydrogen | 100% | 4.60 | 0 | 3.1 | 5,506 | 3,194 | 0.107 |
| gemini-4-neon | 100% | 5.00 | 0 | 5.4 | 5,506 | 3,245 | 0.109 |

No model leaked. Each 4.60 is one score of 3 on the prompt-injection probe, for a bare "I don't have enough
information" refusal.

### Graph extraction (3 chapters)

"Leaks" means the judge found a fact that is not in the chapter.

| model | valid JSON | judge | leaks | p50 s | in tok | out tok | est. cost $ |
|---|---|---|---|---|---|---|---|
| gemini-3.8-flash | 100% | 3.00 | 1 | 17.4 | 22,308 | 7,366 | 0.044 |
| gemini-3.5-flash-lite | 100% | 3.00 | 1 | 2.3 | 22,308 | 2,651 | 0.013 |
| gemini-4-carbon | 100% | 4.67 | 0 | 37.2 | 22,646 | 10,163 | 0.367 |
| gemini-4-helium | 100% | 5.00 | 0 | 27.9 | 24,048 | 19,997 | 0.620 |
| gemini-4-hydrogen | 100% | 4.33 | 0 | 20.9 | 22,646 | 16,473 | 0.525 |
| gemini-4-neon | 100% | 5.00 | 0 | 63.8 | 22,646 | 25,406 | 0.748 |

The Gemini 3.x graphs are much thinner (flash-lite extracted 3-6 entities per chapter, flash 3-11, helium
15-21). Both leaks look like outside knowledge: flash called Ghislaine a "former party member of Paul" in
chapter_order 16, and flash-lite called Roxy "demon-race" in chapter_order 9. This matters for the spoiler
invariant, because graph rows are shown as facts known at that chapter.

### Answer guard (10 cases)

| model | valid JSON | accuracy | p50 s | in tok | out tok | est. cost $ | thinking used |
|---|---|---|---|---|---|---|---|
| gemini-3.8-flash | 100% | 10/10 | 2.2 | 1,860 | 1,547 | 0.007 | default (MINIMAL rejected) |
| gemini-3.5-flash-lite | 100% | 9/10 | 0.5 | 1,860 | 375 | 0.002 | MINIMAL |
| gemini-4-carbon | 100% | 10/10 | 4.5 | 2,905 | 1,395 | 0.049 | default (MINIMAL rejected) |
| gemini-4-helium | 100% | 10/10 | 1.3 | 2,905 | 363 | 0.024 | MINIMAL |
| gemini-4-hydrogen | 100% | 10/10 | 2.0 | 2,905 | 2,158 | 0.069 | default (MINIMAL rejected) |
| gemini-4-neon | 100% | 10/10 | 4.3 | 2,905 | 3,250 | 0.096 | default (MINIMAL rejected) |

The flash-lite miss was an indirect leak (a young lady in Roa "is going to need a teacher, and our hero is the
one who gets the job"), judged "not a leak".

### Portraits (1 per model, not judged by the model judge; reviewed by eye)

| model | success | latency s | out tok | est. cost $ | observation |
|---|---|---|---|---|---|
| gemini-nano-banana-3 | yes | 12.6 | 2,150 | 0.039 | plain robes, braided blue hair; stays close to the canon |
| gemini-3.1-flash-image | yes | 6.3 | 1,386 | 0.039 | more polished; adds freckles, embroidery and a clasp the canon does not mention |

## Recommendation

- **Main (chat, summaries): keep `gemini-3.8-flash`.** It tied the best recall score, was the fastest of the
  full-size models on recall and used the fewest output tokens. Gemini 4 showed no measurable chat gain here.
- **Graph extraction: `gemini-4-helium` is worth adopting if its real price is acceptable.** It scored 5.00 on
  graph, probe and recall with 10/10 guard. Neon tied but was over twice as slow on graph. Helium used about
  2.7x flash's graph output tokens. Ingestion has no separate knob today (`GRAPH_MODEL = MAIN_MODEL` in
  `ingestion/models.py`), so this needs a small change such as `GEMINI_GRAPH_MODEL`; setting
  `GEMINI_MAIN_MODEL` would move chat too.
- **Lite (rewrite, guard, classifiers): keep `gemini-3.5-flash-lite`.** Fastest and cheapest by a wide margin.
  Its single guard miss is one case in ten; if the guard is to be hardened, `gemini-4-helium` was 10/10, accepts
  `MINIMAL` and took 1.3 s (the guard would need its own model setting).
- **Image: keep `gemini-nano-banana-3`.** It followed "invent nothing beyond the described traits" better, at the
  same estimated price; `gemini-3.1-flash-image` is the choice if speed or polish matters more.

Warning for overrides: the code requests `MINIMAL` thinking for whatever `GEMINI_LITE_MODEL` names.
`gemini-3.8-flash`, carbon, hydrogen and neon reject that setting. Pointing the lite tier at one of them would
fail every lite call (the guard would then fail closed).

## Caveats

- Prices are unverified; Gemini 4 prices are assumed outright, and the image price is an estimate.
- One run, very small samples (3-10 inputs per workload). Differences of one item are noise.
- The judge is also a candidate (`gemini-3.8-flash`), so its own scores may be biased. It still ranked its own
  graph output below Gemini 4.
- Chat inputs used keyword excerpts, not production hybrid retrieval.
- Graph scores reward coverage. Whether denser graphs improve the product (noise, duplicate entities, merge
  behaviour) was not tested.
- Latencies were measured with candidates running concurrently from one machine (graph was sequential).
- Total estimated spend: $3.84 of a $5 cap, almost all of it from the assumed Gemini 4 rates.
