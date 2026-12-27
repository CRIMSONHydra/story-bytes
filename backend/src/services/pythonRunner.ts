/**
 * Python subprocess runner with the M3 JSONL stdout contract (Platform F6).
 *
 * Ingestion scripts emit newline-delimited JSON events on STDOUT (`progress` / `usage` / `result`)
 * and human logs on STDERR. This runner streams STDOUT line-by-line, parses each event, forwards
 * `progress` to an optional callback, and returns the terminal `result` event — so callers read
 * structured fields (e.g. `story_id`) instead of regex-scraping log text. STDERR is kept as a bounded
 * tail for diagnostics, and the whole run is bounded by a timeout.
 */

import { spawn } from 'child_process';
import { logger } from './logger';

export interface PyEvent {
  event: string;
  [key: string]: unknown;
}

export interface PyRunResult {
  /** The terminal `result` event. */
  result: PyEvent;
  /** All parsed JSONL events, in order. */
  events: PyEvent[];
  /** Bounded tail of STDERR (human logs), for error reporting. */
  stderrTail: string;
}

export interface PyRunOptions {
  timeoutMs?: number;
  /** Aborting it stops the script. */
  signal?: AbortSignal;
  /** Called for each `progress` event as it streams in. */
  onProgress?: (event: PyEvent) => void;
  /** Command to run (default `uv run python`), split into argv. */
  command?: string[];
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const STDERR_TAIL_LIMIT = 16 * 1024; // keep the last 16 KB of stderr only
const KILL_GRACE_MS = 5000;

/** Scripts run in their own process group, so `uv` and the Python it starts die together. */
const liveGroups = new Set<number>();

const killGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

/** Kill every script still running, without waiting. */
export const killAllScripts = (): void => liveGroups.forEach((pid) => killGroup(pid, 'SIGKILL'));

process.on('exit', killAllScripts);

/** Drop the stderr tail that failure messages carry: it can hold paths and other server details. */
export const redactStderr = (message: string): string =>
  message.replace(/(Python process [^:]*):[\s\S]*/, '$1');

const QUOTED_PATH = /(['"])\/[^'"\n]*\1/g;
/** Two segments or more; not the path of a URL, which follows a host or another slash. */
const BARE_PATH = /(?<![\w<.:/-])\/(?:[^\s/'"<>:]+\/)+[^\s'"<>:,)]*/g;

/** A job's error as a non-admin may see it: no script output and no server paths. */
export const publicMessage = (message: string): string =>
  redactStderr(message).replace(QUOTED_PATH, "'<path>'").replace(BARE_PATH, '<path>');

/**
 * Run a Python script and collect its JSONL events. Rejects on non-zero exit, a missing `result`
 * event, spawn error, timeout or abort — the rejection message carries the stderr tail so the caller
 * can surface a useful error. A timed-out or aborted script gets SIGTERM, then SIGKILL after 5 s, and
 * the promise settles only once it has gone.
 */
export const runPythonJson = (
  cwd: string,
  scriptArgs: string[],
  options: PyRunOptions = {},
): Promise<PyRunResult> => {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onProgress,
    signal,
    // Run under the locked ingestion project env (M3): `uv run --project ingestion python`.
    command = ['uv', 'run', '--project', 'ingestion', 'python'],
  } = options;
  const [cmd, ...cmdArgs] = command;

  return new Promise<PyRunResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Python process was aborted before it started'));
      return;
    }
    const proc = spawn(cmd, [...cmdArgs, ...scriptArgs], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    if (proc.pid) liveGroups.add(proc.pid);

    const events: PyEvent[] = [];
    let result: PyEvent | null = null;
    let stdoutBuffer = '';
    let stderrTail = '';
    let settled = false;
    /** Why we killed it, if we did. */
    let stopReason: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (reason: string) => {
      const { pid } = proc;
      if (stopReason || !pid) return;
      stopReason = reason;
      killGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(pid, 'SIGKILL'), KILL_GRACE_MS);
    };
    const onAbort = () => stop('was aborted');
    const timer = setTimeout(() => stop(`timed out after ${timeoutMs}ms`), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      if (proc.pid) liveGroups.delete(proc.pid);
      return true;
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: PyEvent;
      try {
        parsed = JSON.parse(trimmed) as PyEvent;
      } catch {
        // Non-JSON on stdout (stray print) — log at debug and ignore; contract is JSONL only.
        logger.debug({ line: trimmed.slice(0, 200) }, 'Ignoring non-JSON line on python stdout');
        return;
      }
      events.push(parsed);
      if (parsed.event === 'result') result = parsed;
      else if (parsed.event === 'progress') onProgress?.(parsed);
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString();
      let nl = stdoutBuffer.indexOf('\n');
      while (nl !== -1) {
        handleLine(stdoutBuffer.slice(0, nl));
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        nl = stdoutBuffer.indexOf('\n');
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
    });

    proc.on('error', (err) => {
      if (settle()) reject(err);
    });

    proc.on('close', (code) => {
      if (!settle()) return;
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer); // flush any tail without a trailing newline
      const fail = (what: string) => reject(new Error(`Python process ${what}: ${stderrTail.slice(-500)}`));
      if (stopReason) fail(stopReason);
      // A script that says why it gave up is quoted as is; stderr is for the log.
      // The loader calls it `message`, the graph and enrichment scripts `error`.
      else if (code !== 0 && result?.status === 'error' && typeof (result.message ?? result.error) === 'string') {
        logger.warn({ code, stderr: stderrTail.slice(-500) }, 'Python process reported an error');
        reject(new Error(String(result.message ?? result.error)));
      } else if (code !== 0) fail(`exited ${code}`);
      else if (!result) fail('exited 0 without a result event');
      else resolve({ result, events, stderrTail });
    });
  });
};
