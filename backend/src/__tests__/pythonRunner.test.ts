/**
 * pythonRunner tests (M3 JSONL contract). Uses Node itself as the subprocess (via `process.execPath`
 * + `-e`) rather than python3 — the runner's job is streaming/parsing/exit handling, and the backend
 * test job in CI runs before Python is installed, so depending on python3 here would be flaky.
 */

import { describe, expect, it, vi } from 'vitest';
import { publicMessage, redactStderr, runPythonJson } from '../services/pythonRunner';
import { extractionName } from '../services/extraction';

const node = process.execPath;

describe('runPythonJson', () => {
  it('parses JSONL events, forwards progress, and returns the terminal result', async () => {
    const emit = [
      '-e',
      `console.log(JSON.stringify({event:'progress',stage:'a'}));
       console.log(JSON.stringify({event:'progress',stage:'b'}));
       console.log(JSON.stringify({event:'result',status:'ok',story_id:'s1'}));
       console.error('a human log line');`,
    ];
    const progress: unknown[] = [];
    const res = await runPythonJson(process.cwd(), emit, { command: [node], onProgress: (e) => progress.push(e) });

    expect(res.result).toMatchObject({ event: 'result', story_id: 's1' });
    expect(res.events).toHaveLength(3);
    expect(progress).toHaveLength(2);
    expect(res.stderrTail).toContain('a human log line');
  });

  it('ignores non-JSON lines on stdout', async () => {
    const emit = [
      '-e',
      `console.log('not json at all');
       console.log(JSON.stringify({event:'result',status:'ok'}));`,
    ];
    const res = await runPythonJson(process.cwd(), emit, { command: [node] });
    expect(res.events).toHaveLength(1);
    expect(res.result).toMatchObject({ event: 'result' });
  });

  it('flushes a final line without a trailing newline', async () => {
    const emit = ['-e', `process.stdout.write(JSON.stringify({event:'result',status:'ok',n:1}))`];
    const res = await runPythonJson(process.cwd(), emit, { command: [node] });
    expect(res.result).toMatchObject({ event: 'result', n: 1 });
  });

  it('rejects on a non-zero exit, surfacing the stderr tail', async () => {
    const emit = ['-e', `process.stderr.write('boom happened'); process.exit(3);`];
    await expect(
      runPythonJson(process.cwd(), emit, { command: [node] }),
    ).rejects.toThrow(/exited 3.*boom happened/s);
  });

  it('quotes the reason a failing script gives in its result, not its stderr', async () => {
    const emit = ['-e', `process.stderr.write('trace');
      console.log(JSON.stringify({ event: 'result', status: 'error', message: 'Missing images' }));
      process.exit(1);`];
    await expect(runPythonJson(process.cwd(), emit, { command: [node] })).rejects.toThrow(/^Missing images$/);
  });

  it('takes the reason from `error` when there is no `message`', async () => {
    const emit = ['-e', `console.log(JSON.stringify({ event: 'result', status: 'error', error: 'all 2 failed' }));
      process.exit(1);`];
    await expect(runPythonJson(process.cwd(), emit, { command: [node] })).rejects.toThrow(/^all 2 failed$/);
  });

  it('rejects when the process exceeds the timeout', async () => {
    const emit = ['-e', `setTimeout(() => {}, 10000)`];
    await expect(
      runPythonJson(process.cwd(), emit, { command: [node], timeoutMs: 200 }),
    ).rejects.toThrow(/timed out/);
  });

  it('rejects a script that exits 0 without a result event', async () => {
    const emit = ['-e', `console.log(JSON.stringify({event:'progress'})); console.error('quiet end');`];
    await expect(runPythonJson(process.cwd(), emit, { command: [node] }))
      .rejects.toThrow(/exited 0 without a result event: quiet end/);
  });

  it('kills the child when the signal aborts, and settles once it is gone', async () => {
    const controller = new AbortController();
    let pid = 0;
    const emit = ['-e', `console.log(JSON.stringify({event:'progress',pid:process.pid})); setInterval(() => {}, 1000)`];
    const run = runPythonJson(process.cwd(), emit, {
      command: [node],
      signal: controller.signal,
      onProgress: (e) => { pid = Number(e.pid); controller.abort(); },
    });
    await expect(run).rejects.toThrow(/was aborted/);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('does not start a script for an already aborted signal', async () => {
    await expect(runPythonJson(process.cwd(), ['-e', 'process.exit(0)'], {
      command: [node], signal: AbortSignal.abort(),
    })).rejects.toThrow(/aborted before it started/);
  });

  it('sends SIGKILL to a child and its own child that ignore SIGTERM', async () => {
    const controller = new AbortController();
    // The grandchild reports readiness itself, so both are known to be ignoring SIGTERM at the abort.
    const stubborn = `process.on('SIGTERM', () => {});
      console.log(JSON.stringify({event:'progress',pid:process.pid}));
      setInterval(() => {}, 1000)`;
    const emit = ['-e', `
      process.on('SIGTERM', () => {});
      require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], {stdio:'inherit'});
      setInterval(() => {}, 1000);`];
    let grandchild = 0;
    let abortedAt = 0;
    await expect(runPythonJson(process.cwd(), emit, {
      command: [node],
      signal: controller.signal,
      onProgress: (e) => {
        grandchild = Number(e.pid);
        abortedAt = performance.now();
        controller.abort();
      },
    })).rejects.toThrow(/was aborted/);
    // Monotonic clock: the wall clock can step backwards (WSL2 time sync). 100 ms of timer slack.
    expect(performance.now() - abortedAt).toBeGreaterThanOrEqual(4900);
    // Generous bound: the orphaned grandchild stays signallable until its new parent reaps it.
    await vi.waitFor(() => expect(() => process.kill(grandchild, 0)).toThrow(), { timeout: 10_000 });
  }, 30_000);
});

describe('redactStderr', () => {
  it('drops the tail of a runner failure and leaves other messages alone', () => {
    expect(redactStderr('Python process timed out after 5ms: secret\nmore')).toBe('Python process timed out after 5ms');
    expect(redactStderr('Unsupported file type: .xyz')).toBe('Unsupported file type: .xyz');
  });
});

describe('publicMessage', () => {
  it.each([
    ["ENOENT: no such file or directory, open '/app/processed/j/.json'", "ENOENT: no such file or directory, open '<path>'"],
    ["[Errno 2] No such file or directory: '/home/me/My Books/x.pdf'", "[Errno 2] No such file or directory: '<path>'"],
    ['Could not read /srv/data/pending/1/x.json: bad', 'Could not read <path>: bad'],
    ['Python process exited with code 1: Traceback /app/x.py', 'Python process exited with code 1'],
    ['See https://ai.google.dev/gemini-api/docs for quota', 'See https://ai.google.dev/gemini-api/docs for quota'],
    ['This file has 3 chapters and/or pages', 'This file has 3 chapters and/or pages'],
  ])('hides server paths in %s', (message, expected) => {
    expect(publicMessage(message)).toBe(expected);
  });
});

describe('extractionName', () => {
  it.each([['book.epub', 'book.json'], ['a.b.txt', 'a.b.json'], ['.txt', '.txt.json']])(
    'names the output of %s as the extractors do', (file, name) => {
      expect(extractionName(file)).toBe(name);
    },
  );
});
