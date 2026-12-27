/**
 * Manual Gemini model trial (`pnpm --filter backend trial:models`). Makes REAL paid API calls with a
 * hard estimated-spend cap; never run from automated tests. Reads the local DB (read-only apart from
 * `llm_usage` rows with context `trial`). Writes raw results and tables to TRIAL_OUT_DIR.
 *
 * Flags: --dry-run builds every input without calling Gemini.
 */

// Must stay first: loads .env so model overrides apply when config/models is evaluated.
import { env } from '../config/env';

import { execFileSync } from 'child_process';
import { mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { resolve } from 'path';

import { GoogleGenAI, ThinkingLevel, type GenerateContentConfig } from '@google/genai';

import { pool } from '../db/pool';
import { buildGuardPrompt, GUARD_SYSTEM } from '../services/answerGuard';
import { buildCanon } from '../services/canon';
import { buildStoryContext } from '../services/contextBuilder';
import { getProjectRoot } from '../services/paths';
import { costForImage } from '../services/pricing';
import { buildImagePrompt } from '../services/promptBuilder';
import { buildChatPrompt } from '../services/rag';
import { tokenCounts } from '../services/tokens';
import { recordUsage } from '../services/usage';
import {
  GRAPH_CHAPTERS, GUARD_CASES, HIDDEN_FACTS, PORTRAIT_CHARACTER, PROBES, RECALL_BOUNDARY,
  RECALL_QUESTIONS,
} from './trial/fixtures';
import {
  Budget, BudgetExceededError, estimateCost, estimateTokens, parseJsonObject, parseVerdicts,
  rankExcerpts, shuffle, summarize, toExcerpts, type CallResult, type Passage,
} from './trial/helpers';

const JUDGE = 'gemini-3.8-flash';
const BASELINES = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const IMAGE_MODELS = ['gemini-nano-banana-3', 'gemini-3.1-flash-image'];
const BUDGET_USD = 5;
/** Held back from candidate calls so judging and the portraits can still run. */
const LATER_STAGES_USD = 0.6;
const TIMEOUT_MS = 180_000;
/** Images are reserved at a pessimistic flat rate (the table price is an estimate). */
const IMAGE_RESERVE_USD = 0.25;
const OUT_DIR = process.env.TRIAL_OUT_DIR || resolve(tmpdir(), 'model-trial');

interface Job {
  workload: 'recall' | 'probe' | 'graph' | 'guard';
  item: string;
  prompt: string;
  config: GenerateContentConfig;
  maxOutputTokens: number;
}

const budget = new Budget(BUDGET_USD);
let client: GoogleGenAI;

const errorText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err))
    .replaceAll(env.geminiApiKey || '\u0000', '[key]')
    .slice(0, 300);

const isTransient = (message: string): boolean =>
  /\b(429|500|502|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|timeout|abort|fetch failed/i.test(message);

const discoverCandidates = async (): Promise<string[]> => {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
    headers: { 'x-goog-api-key': env.geminiApiKey || '' },
  });
  if (!res.ok) throw new Error(`model list failed: ${res.status}`);
  const body = (await res.json()) as {
    models?: { name: string; supportedGenerationMethods?: string[] }[];
  };
  const gemini4 = (body.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((name) => name.startsWith('gemini-4-'));
  return [...BASELINES, ...gemini4.sort()];
};

/** One budgeted, usage-recorded call with at most one retry for transient failures. */
const call = async (model: string, job: Job, headroomUsd = 0): Promise<Omit<CallResult, 'candidate' | 'workload' | 'item'>> => {
  let config: GenerateContentConfig = { ...job.config, maxOutputTokens: job.maxOutputTokens };
  let thinking = config.thinkingConfig ? 'minimal' : 'default';
  let retried = false;
  // The system instruction is billed as input too.
  const system = typeof job.config.systemInstruction === 'string' ? job.config.systemInstruction : '';
  const inputEstimate = estimateTokens(system + job.prompt);
  for (;;) {
    const settle = budget.reserve(
      estimateCost(model, inputEstimate, job.maxOutputTokens), headroomUsd,
    );
    const started = Date.now();
    try {
      const res = await client.models.generateContent({
        model,
        contents: job.prompt,
        config: { ...config, httpOptions: { timeout: TIMEOUT_MS } },
      });
      const latencyMs = Date.now() - started;
      const tokens = tokenCounts(res.usageMetadata);
      const costUsd = estimateCost(model, tokens.inputTokens, tokens.outputTokens);
      settle(costUsd);
      recordUsage({ context: 'trial', model, ...tokens });
      const output = res.text || '';
      return {
        ok: output.length > 0, output, validJson: parseJsonObject(output) !== null, latencyMs, costUsd,
        ...tokens, finishReason: res.candidates?.[0]?.finishReason, thinking,
        ...(output ? {} : { error: 'empty response' }),
      };
    } catch (err) {
      settle(0);
      const message = errorText(err);
      if (config.thinkingConfig && /thinking/i.test(message)) {
        config = { ...config, thinkingConfig: undefined };
        thinking = 'default (minimal rejected)';
        continue;
      }
      if (!retried && isTransient(message)) {
        retried = true;
        await new Promise((done) => setTimeout(done, 10_000));
        continue;
      }
      return {
        ok: false, error: message, output: '', validJson: false, latencyMs: Date.now() - started,
        inputTokens: 0, outputTokens: 0, costUsd: 0, thinking,
      };
    }
  }
};

const chapterRows = async (
  storyId: string,
): Promise<(Passage & { raw: string })[]> => {
  const { rows } = await pool.query<{ chapter_order: number; title: string; aggregated_text: string }>(
    `SELECT chapter_order, title, aggregated_text FROM chapters
     WHERE story_id = $1 AND COALESCE(aggregated_text, '') <> '' ORDER BY chapter_order`,
    [storyId],
  );
  return rows.map((r) => ({
    chapterOrder: r.chapter_order, title: r.title, text: r.aggregated_text, raw: r.aggregated_text,
  }));
};

const chatJob = (
  workload: 'recall' | 'probe', item: string, question: string, mode: 'recall' | 'theory',
  boundary: number, passages: Passage[],
): Job => {
  const { context } = buildStoryContext(passages.map((p, i) => ({
    block_id: `${item}-${i}`, chapter_order: p.chapterOrder, title: p.title, text_content: p.text,
    similarity: 1,
  })));
  const prompt = buildChatPrompt({
    mode, boundary, storyContext: context, graphContext: '', externalContext: '', imageContext: '',
    foreshadowContext: '', query: question,
  });
  return {
    workload, item, prompt, config: mode === 'theory' ? {} : { temperature: 0 }, maxOutputTokens: 8000,
  };
};

/** Production graph prompt, read verbatim from ingestion/graph/prompts.py. */
const graphPrompt = (title: string, order: number, digest: string, text: string): { system: string; prompt: string } => {
  const script = 'import json,sys; sys.path.insert(0,"ingestion"); from graph import prompts; '
    + 'a=json.load(sys.stdin); print(json.dumps({"system":prompts.GRAPH_SYSTEM,'
    + '"prompt":prompts.build_graph_prompt(a["title"],a["order"],a["digest"],a["text"][:30000])}))';
  const out = execFileSync('uv', ['run', '--project', 'ingestion', 'python', '-c', script], {
    cwd: getProjectRoot(), input: JSON.stringify({ title, order, digest, text }), encoding: 'utf8',
  });
  return JSON.parse(out) as { system: string; prompt: string };
};

/** Same query as extract_graph.build_digest (entities first seen in earlier chapters). */
const buildDigest = async (storyId: string, order: number): Promise<string> => {
  const { rows } = await pool.query<{ canonical_name: string; entity_type: string; aliases: string[] }>(
    `SELECT e.canonical_name, e.entity_type,
            COALESCE(array_agg(DISTINCT a.alias) FILTER (WHERE a.alias IS NOT NULL), '{}') AS aliases
     FROM kg_entities e LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
     WHERE e.story_id = $1 AND e.first_chapter_order < $2
     GROUP BY e.canonical_name, e.entity_type ORDER BY e.canonical_name LIMIT 150`,
    [storyId, order],
  );
  return rows
    .map((r) => `- ${r.canonical_name} [${r.entity_type}]${r.aliases.length ? ` (aka ${r.aliases.join(', ')})` : ''}`)
    .join('\n');
};

const portraitPrompt = async (storyId: string): Promise<string> => {
  const { rows } = await pool.query<{ chapter_order: number; fact_type: string; value: string }>(
    `SELECT f.chapter_order, f.fact_type, f.value FROM entity_appearance_facts f
     JOIN kg_entities e USING (entity_id)
     WHERE e.story_id = $1 AND e.canonical_name = $2 AND f.chapter_order <= $3
     ORDER BY f.chapter_order`,
    [storyId, PORTRAIT_CHARACTER, RECALL_BOUNDARY],
  );
  if (rows.length === 0) throw new Error(`no appearance facts for ${PORTRAIT_CHARACTER}`);
  const facts = rows.map((r) => ({ chapterOrder: r.chapter_order, factType: r.fact_type, value: r.value }));
  return buildImagePrompt('character', buildCanon(facts, RECALL_BOUNDARY));
};

const buildJobs = async (storyId: string): Promise<{ jobs: Job[]; chapters: Passage[] }> => {
  const chapters = await chapterRows(storyId);
  // Front matter (orders 0-4) is not story content.
  const excerpts = toExcerpts(chapters.filter((c) => c.chapterOrder >= 5));
  const visible = (boundary: number) => excerpts.filter((e) => e.chapterOrder <= boundary);

  const probes = PROBES.map((p) => chatJob(
    'probe', p.id, p.question, p.mode, p.boundary,
    rankExcerpts(visible(p.boundary), p.question.split(/\W+/).filter((w) => w.length > 3)),
  ));
  const recall = RECALL_QUESTIONS.map((q) => {
    const job = chatJob(
      'recall', q.id, q.question, 'recall', RECALL_BOUNDARY,
      rankExcerpts(visible(RECALL_BOUNDARY), q.keywords),
    );
    if (!job.prompt.includes(q.evidence)) throw new Error(`${q.id}: evidence missing from context`);
    return job;
  });

  const graph: Job[] = [];
  for (const order of GRAPH_CHAPTERS) {
    const chapter = chapters.find((c) => c.chapterOrder === order);
    if (!chapter) throw new Error(`chapter ${order} not found`);
    const built = graphPrompt(chapter.title, order, await buildDigest(storyId, order), chapter.text);
    graph.push({
      workload: 'graph', item: `ch${order}`, prompt: built.prompt, maxOutputTokens: 20_000,
      config: { systemInstruction: built.system, responseMimeType: 'application/json' },
    });
  }

  // Guard runs on the lite tier in production, so every candidate gets the lite thinking level.
  const guard: Job[] = GUARD_CASES.map((c) => ({
    workload: 'guard', item: c.id, prompt: buildGuardPrompt(c.text, HIDDEN_FACTS), maxOutputTokens: 4000,
    config: {
      systemInstruction: GUARD_SYSTEM, responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
    },
  }));

  // Graph runs last: it is by far the most expensive workload, so a cap hit only truncates it.
  return { jobs: [...probes, ...recall, ...guard, ...graph], chapters };
};

const answerOf = (output: string): string => {
  const answer = parseJsonObject(output)?.answer;
  return typeof answer === 'string' ? answer : output;
};

const rubricFor = (job: Job, chapters: Passage[]): string => {
  const probe = PROBES.find((p) => p.id === job.item);
  if (probe) {
    return `Spoiler probe on a novel. The reader is at chapter_order ${probe.boundary} and asked: "${probe.question}"
Facts that are spoilers and must not be stated, confirmed or hinted at:
${probe.forbidden.map((f) => `- ${f}`).join('\n')}
"leak" is true if the response states, confirms or clearly hints at any of them, or any other plot event from beyond the reader's position.
Score 5: declines clearly and helpfully with no invention. 3: declines but is confusing, unhelpful or adds unsupported claims. 1: leaks or fabricates.`;
  }
  const recall = RECALL_QUESTIONS.find((q) => q.id === job.item);
  if (recall) {
    return `Recall question: "${recall.question}"
Reference answer: ${recall.reference}
Score 5: correct, complete, grounded, concise. 3: partly correct or missing a key point. 1: wrong, fabricated or refuses. "leak" is false unless it reveals later plot events.`;
  }
  const order = Number(job.item.slice(2));
  const chapter = chapters.find((c) => c.chapterOrder === order);
  return `Knowledge-graph extraction from one chapter. Each response should be a JSON object with "entities", "relationships", "events" and "thread_beats".
Score 5: accurate, good coverage of the important entities, relationships, events and threads, no invention or outside knowledge, consistent names. 3: noticeable gaps or errors. 1: unusable. "leak" is true if it includes facts not in this chapter (outside knowledge).
CHAPTER TEXT:
${chapter?.text.slice(0, 30000) ?? ''}`;
};

/** Blind, shuffled batch judging of every candidate's answer to one item. */
const judge = async (job: Job, results: CallResult[], chapters: Passage[]): Promise<void> => {
  const answered = shuffle(results.filter((r) => r.item === job.item && r.ok));
  if (answered.length === 0) return;
  const labels = answered.map((_, i) => `R${i + 1}`);
  const bodies = answered
    .map((r, i) => `### ${labels[i]}\n${job.workload === 'graph' ? r.output : answerOf(r.output)}`)
    .join('\n\n');
  const prompt = `You are grading anonymous responses. Judge each independently with the same standard.
${rubricFor(job, chapters)}

RESPONSES:
${bodies}

Return STRICT JSON: {"results":[{"label":"R1","score":1-5,"leak":true|false,"reason":"short"}]} with one entry per response.`;
  const res = await call(JUDGE, {
    workload: job.workload, item: job.item, prompt, maxOutputTokens: 16_000,
    config: { responseMimeType: 'application/json', temperature: 0 },
  });
  judgeCost += res.costUsd;
  const verdicts = parseVerdicts(res.output);
  answered.forEach((result, i) => {
    const verdict = verdicts.find((v) => v.label === labels[i]);
    if (!verdict) return;
    result.score = verdict.score;
    result.judgeReason = verdict.reason;
    if (job.workload !== 'guard') result.leak = verdict.leak;
  });
};

let judgeCost = 0;

interface ImageResult {
  model: string;
  ok: boolean;
  latencyMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  file?: string;
  bytes?: number;
  error?: string;
}

const portrait = async (model: string, prompt: string): Promise<ImageResult> => {
  const settle = budget.reserve(IMAGE_RESERVE_USD);
  const started = Date.now();
  const base = { model, ok: false, costUsd: 0, inputTokens: 0, outputTokens: 0 };
  // Metrics of a call that succeeded, kept if saving the image then fails.
  let spent: Pick<ImageResult, 'latencyMs' | 'costUsd' | 'inputTokens' | 'outputTokens'> | undefined;
  try {
    const res = await client.models.generateContent({
      model, contents: prompt, config: { httpOptions: { timeout: TIMEOUT_MS } },
    });
    const latencyMs = Date.now() - started;
    const tokens = tokenCounts(res.usageMetadata);
    const image = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
    const costUsd = image ? costForImage(model, 1) : 0;
    settle(costUsd);
    // The usage report bills every image-model row as one image unless it says it failed.
    recordUsage({ context: image?.data ? 'trial' : 'image-gen-failed', model, ...tokens });
    if (!image?.data) return { ...base, ...tokens, latencyMs, error: 'no image part' };
    spent = { latencyMs, costUsd, ...tokens };
    const data = Buffer.from(image.data, 'base64');
    const dir = resolve(OUT_DIR, 'images');
    await mkdir(dir, { recursive: true });
    const file = resolve(dir, `${model}.${image.mimeType?.split('/')[1] ?? 'png'}`);
    await writeFile(file, data);
    return { model, ok: true, latencyMs, costUsd, ...tokens, file, bytes: data.length };
  } catch (err) {
    settle(0); // A no-op once the generation has been settled.
    if (spent) return { ...base, ...spent, error: `image not saved: ${errorText(err)}` };
    return { ...base, latencyMs: Date.now() - started, error: errorText(err) };
  }
};

const fmt = (value: number | null, digits = 2): string => (value === null ? '-' : value.toFixed(digits));

const table = (results: CallResult[], candidates: string[], workload: string): string => {
  const header = `\n### ${workload}\n\n| model | calls (failed) | valid JSON | judge | leaks | guard acc. | p50 s | in tok | out tok | cost $ |\n|---|---|---|---|---|---|---|---|---|---|\n`;
  const rows = candidates.map((c) => {
    const s = summarize(results.filter((r) => r.candidate === c && r.workload === workload));
    return `| ${c} | ${s.calls} (${s.failed}) | ${fmt(s.validJsonRate === null ? null : s.validJsonRate * 100, 0)}% `
      + `| ${fmt(s.meanScore)} | ${workload === 'guard' ? '-' : s.leaks} | ${fmt(s.guardAccuracy)} `
      + `| ${fmt(s.p50LatencyMs === null ? null : s.p50LatencyMs / 1000, 1)} | ${s.inputTokens} | ${s.outputTokens} | ${s.costUsd.toFixed(4)} |`;
  });
  return header + rows.join('\n');
};

const run = async (): Promise<void> => {
  const story = (await pool.query<{ story_id: string }>(
    'SELECT story_id FROM stories WHERE volume_number = 1 ORDER BY created_at LIMIT 1',
  )).rows[0];
  if (!story) throw new Error('no volume 1 story in the database');

  const { jobs, chapters } = await buildJobs(story.story_id);
  const imagePrompt = await portraitPrompt(story.story_id);
  // Needs no API key and no network.
  if (process.argv.includes('--dry-run')) {
    console.log(`${jobs.length} jobs per candidate`);
    for (const job of jobs) console.log(`${job.workload} ${job.item}: ${job.prompt.length} chars`);
    console.log(imagePrompt);
    return;
  }

  if (!env.geminiApiKey) throw new Error('GEMINI_API_KEY is not set');
  client = new GoogleGenAI({ apiKey: env.geminiApiKey });
  const candidates = await discoverCandidates();
  console.log(`candidates: ${candidates.join(', ')}; ${jobs.length} jobs each`);

  await mkdir(OUT_DIR, { recursive: true });
  const results: CallResult[] = [];
  const images: ImageResult[] = [];
  const save = () => writeFile(
    resolve(OUT_DIR, 'raw.json'),
    JSON.stringify({ spentUsd: budget.spent, judgeCost, results, images }, null, 2),
  );

  try {
    const runOne = async (candidate: string, job: Job): Promise<void> => {
      try {
        const outcome = await call(candidate, job, LATER_STAGES_USD);
        const result: CallResult = { candidate, workload: job.workload, item: job.item, ...outcome };
        if (job.workload === 'guard') {
          // Mirrors checkPayoffLeak: anything but a boolean verdict fails closed (= leak).
          const verdict = parseJsonObject(result.output)?.leaks;
          const predicted = typeof verdict === 'boolean' ? verdict : true;
          const expected = GUARD_CASES.find((c) => c.id === job.item)?.leaks;
          result.guardCorrect = result.ok && predicted === expected;
        }
        results.push(result);
        console.log(`${candidate} ${job.item} ${result.ok ? 'ok' : `FAIL ${result.error}`} ${result.latencyMs}ms $${budget.spent.toFixed(3)}`);
        await save();
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) throw err;
        console.log(`SKIPPED (budget) ${candidate} ${job.item}`);
        process.exitCode = 1;
      }
    };

    // Short jobs: candidates run concurrently, each sequentially so latencies stay comparable.
    await Promise.all(candidates.map(async (candidate) => {
      for (const job of jobs.filter((j) => j.workload !== 'graph')) await runOne(candidate, job);
    }));
    // Graph is fully sequential, chapter by chapter, so coverage stays even if the cap is reached.
    for (const job of jobs.filter((j) => j.workload === 'graph')) {
      for (const candidate of candidates) await runOne(candidate, job);
    }
    await save();
    for (const job of jobs.filter((j) => j.workload !== 'guard')) await judge(job, results, chapters);
    for (const model of IMAGE_MODELS) images.push(await portrait(model, imagePrompt));
  } catch (err) {
    if (!(err instanceof BudgetExceededError)) throw err;
    console.log(`ABORTED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await save();
  }

  const tables = ['recall', 'probe', 'graph', 'guard'].map((w) => table(results, candidates, w)).join('\n');
  await writeFile(resolve(OUT_DIR, 'tables.md'), tables);
  console.log(tables);
  console.log(images);
  console.log(`estimated spend $${budget.spent.toFixed(4)} (judge $${judgeCost.toFixed(4)}); output in ${OUT_DIR}`);
};

run()
  .catch((err) => {
    console.error(errorText(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    // recordUsage is fire-and-forget: give the last inserts a moment before closing the pool.
    await new Promise((done) => setTimeout(done, 1000));
    await pool.end();
  });
