import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLineCapture, createLogger } from '@hear-my-cart/server/logging';
import { createMetricsRecorder, type LatencyMeasure } from '@hear-my-cart/server/metrics';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/latency-summary.mjs', import.meta.url));

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script; `input` is its whole standard input. */
function runScript(args: readonly string[], input = ''): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [SCRIPT, ...args], (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
      } else if (typeof error.code === 'number') {
        resolve({ code: error.code, stdout, stderr });
      } else {
        reject(new Error(`The summary could not run: ${error.message}`));
      }
    });
    child.stdin?.end(input);
  });
}

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

/** Writes each text to a file of its own under a temporary folder; returns the paths. */
async function files(...texts: string[]): Promise<string[]> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'latency-summary-'));
  folders.push(folder);
  return Promise.all(
    texts.map(async (text, index) => {
      const file = path.join(folder, `${String.fromCharCode(97 + index)}.log`);
      await fs.writeFile(file, text);
      return file;
    }),
  );
}

/** A latency line as the server writes it; `time` is the logger's, when the line was written. */
function line(measure: string, durationMs: unknown, time = 1): string {
  return JSON.stringify({ level: 30, time, measure, durationMs, msg: 'latency' });
}

function lines(measure: string, ...times: number[]): string {
  return times.map((time) => `${line(measure, time)}\n`).join('');
}

interface Figures {
  readonly size: number;
  readonly median?: number;
  readonly slowest?: number;
}

/**
 * The figures the output gives for one measure. Fails when its block is missing or says something
 * else, so an output that reports nothing can never look like a pass.
 */
function figuresOf(result: RunResult, measure: 'reply' | 'correction'): Figures {
  const block = result.stdout.split('\n\n').find((part) => part.startsWith(`${measure}: `));
  expect(block, `no block for ${measure} in: ${result.stdout}`).toBeDefined();
  const size = Number(/^ {2}sample size: (\d+)$/m.exec(block ?? '')?.[1]);
  const median = /^ {2}median: ([\d.]+) ms$/m.exec(block ?? '')?.[1];
  const slowest = /^ {2}slowest: ([\d.]+) ms$/m.exec(block ?? '')?.[1];
  if (size === 0) expect(block).toContain('no sample, so no median and no slowest');
  return {
    size,
    ...(median === undefined ? {} : { median: Number(median) }),
    ...(slowest === undefined ? {} : { slowest: Number(slowest) }),
  };
}

function unreadOf(result: RunResult): number {
  const match = /^Lines that named a latency but could not be read: (\d+)$/m.exec(result.stdout);
  expect(match, `count missing from: ${result.stdout}`).not.toBeNull();
  return Number(match?.[1]);
}

const ADVICE = 'These may be one measurement read twice: give each file and each period once.';

function repeatedOf(result: RunResult): number {
  const match = /^Latency lines that are the same as an earlier one: (\d+)$/m.exec(result.stdout);
  expect(match, `count missing from: ${result.stdout}`).not.toBeNull();
  const count = Number(match?.[1]);
  expect(result.stdout.includes(ADVICE), 'the advice goes with a count that is not 0').toBe(
    count > 0,
  );
  return count;
}

describe('[F10] the latency summary', () => {
  it('[F10] a file given twice counts every line, and says how many are the same as earlier', async () => {
    const [file = ''] = await files(
      `${line('reply', 100, 1)}\n${line('reply', 300, 2)}\n${line('correction', 800, 3)}\n`,
    );
    const result = await runScript([file, file]);
    expect(figuresOf(result, 'reply')).toEqual({ size: 4, median: 200, slowest: 300 });
    expect(figuresOf(result, 'correction')).toEqual({ size: 2, median: 800, slowest: 800 });
    expect(repeatedOf(result)).toBe(3);
  });

  it('[F10] the same line under other host text is seen as the same, in one file or two', async () => {
    const written = line('reply', 420, 5);
    const paths = await files(
      `2026-01-01T00:00:00Z app[web] ${written}\n2026-01-02T10:30:00Z app[web] ${written}\n`,
      JSON.stringify({ log: `${written}\n`, stream: 'stdout' }),
    );
    const result = await runScript(paths);
    expect(figuresOf(result, 'reply')).toEqual({ size: 3, median: 420, slowest: 420 });
    expect(repeatedOf(result)).toBe(2);
  });

  it('[F10] lines that differ in time, measure or duration are not counted as the same', async () => {
    const text = [
      line('reply', 420, 1),
      line('reply', 420, 2),
      line('correction', 420, 1),
      line('reply', 421, 1),
    ].join('\n');
    const result = await runScript(await files(text));
    expect(figuresOf(result, 'reply').size).toBe(3);
    expect(figuresOf(result, 'correction').size).toBe(1);
    expect(repeatedOf(result)).toBe(0);
  });

  it('[F10] with no latency line the count of the same lines is 0', async () => {
    const result = await runScript([], 'server started\n');
    expect(repeatedOf(result)).toBe(0);
    expect((await runScript(['--help'])).stdout).toContain('same as an earlier one');
  });

  it('[F10] one sample is its own median and slowest; the other measure gives no number', async () => {
    const result = await runScript(await files(lines('reply', 420)));
    expect(result.code).toBe(0);
    expect(figuresOf(result, 'reply')).toEqual({ size: 1, median: 420, slowest: 420 });
    expect(figuresOf(result, 'correction')).toEqual({ size: 0 });
    expect(unreadOf(result)).toBe(0);
  });

  it('[F10] an odd count of unsorted times gives the middle one', async () => {
    const result = await runScript(await files(lines('correction', 900, 80, 12_345, 750, 1_000)));
    expect(result.code).toBe(0);
    expect(figuresOf(result, 'correction')).toEqual({ size: 5, median: 900, slowest: 12_345 });
    expect(figuresOf(result, 'reply')).toEqual({ size: 0 });
  });

  it('[F10] an even count gives the mean of the two middle values', async () => {
    const text = lines('reply', 2_000, 100, 401, 200) + lines('correction', 760, 750);
    const result = await runScript(await files(text));
    expect(figuresOf(result, 'reply')).toEqual({ size: 4, median: 300.5, slowest: 2_000 });
    expect(figuresOf(result, 'correction')).toEqual({ size: 2, median: 755, slowest: 760 });
  });

  it('[F10] with no sample it says so, gives no number and exits 1', async () => {
    for (const text of ['', 'server started\n{"level":30,"time":1,"msg":"server started"}\n']) {
      const result = await runScript(await files(text));
      expect(result.code).toBe(1);
      expect(figuresOf(result, 'reply')).toEqual({ size: 0 });
      expect(figuresOf(result, 'correction')).toEqual({ size: 0 });
      expect(result.stdout).not.toMatch(/^ {2}(median|slowest):/m);
      expect(unreadOf(result)).toBe(0);
    }
  });

  it('[F10] lines that are not latency lines are passed over', async () => {
    const text = [
      'Build succeeded',
      '',
      '{"level":30,"time":1,"req":{"method":"GET","path":"/healthz"},"durationMs":9000,"msg":"request"}',
      line('reply', 100),
      '{"level":30,"time":1,"event":"speechSent","msg":"speech was sent"}',
      'latency looked high today',
      '[1,2,3]',
      'null',
      '{ not json }',
      line('reply', 300),
    ].join('\r\n');
    const result = await runScript(await files(text));
    expect(figuresOf(result, 'reply')).toEqual({ size: 2, median: 200, slowest: 300 });
    expect(unreadOf(result)).toBe(0);
  });

  it('[F10] reads a line with a log host’s text around it, or wrapped by the host', async () => {
    const text = [
      `2026-01-01T00:00:00Z app[web] ${line('reply', 10)}`,
      `[info] {worker} ${line('reply', 20)} (stdout)`,
      JSON.stringify({ log: `${line('reply', 30)}\n`, stream: 'stdout' }),
      JSON.stringify({ severity: 'info', jsonPayload: JSON.parse(line('reply', 40)) as unknown }),
      JSON.stringify({ message: 'latency', measure: 'reply', durationMs: 50 }),
      // The same measurement as text and as fields is one.
      JSON.stringify({
        message: line('reply', 60),
        fields: JSON.parse(line('reply', 60)) as unknown,
      }),
      `2026-01-01T00:00:00Z ${JSON.stringify({ message: `app | ${line('reply', 70)}` })}`,
    ].join('\n');
    const result = await runScript(await files(text));
    expect(figuresOf(result, 'reply')).toEqual({ size: 7, median: 40, slowest: 70 });
    expect(unreadOf(result)).toBe(0);
  });

  it('[F10] counts a damaged latency line, takes no time from it and prints nothing of it', async () => {
    const marker = 'zebra';
    const whole = line('reply', 5_000);
    const damaged = [
      `${marker} ${whole.slice(0, whole.indexOf('"msg"'))}`,
      `${marker} ${whole.slice(whole.indexOf('"measure"'))}`,
      JSON.stringify({ log: whole }).slice(0, -12),
      line('reply', '[redacted]'),
      line('reply', -5),
      line('reply', 1.5),
      line(marker, 5_000),
      JSON.stringify({ message: 'latency', attributes: { measure: 'reply', durationMs: 5_000 } }),
      `[${line('reply', 5_000)},${line('reply', 6_000)}]`,
      `${line('reply', 5_000)} ${line('reply', 6_000)}`,
      `${line('reply', 5_000)} ${line('reply', 6_000).slice(0, -8)}`,
      JSON.stringify({ first: line('reply', 5_000), second: line('reply', 6_000) }),
    ];
    const result = await runScript(await files([line('reply', 100), ...damaged].join('\n')));
    expect(result.code).toBe(0);
    expect(figuresOf(result, 'reply')).toEqual({ size: 1, median: 100, slowest: 100 });
    expect(unreadOf(result)).toBe(damaged.length);
    expect(result.stdout + result.stderr).not.toContain(marker);
    expect(result.stdout + result.stderr).not.toContain('redacted');
    expect(result.stdout + result.stderr).not.toContain('5000');
  });

  it('[F10] only damaged lines give no result and exit 1', async () => {
    const result = await runScript(await files(line('reply', 100).slice(0, -5)));
    expect(result.code).toBe(1);
    expect(figuresOf(result, 'reply')).toEqual({ size: 0 });
    expect(unreadOf(result)).toBe(1);
  });

  it('[F10] several files make one sample for each measure', async () => {
    const paths = await files(
      lines('reply', 500, 100),
      lines('correction', 800),
      lines('reply', 300).trimEnd(),
    );
    const result = await runScript(paths);
    expect(result.code).toBe(0);
    expect(figuresOf(result, 'reply')).toEqual({ size: 3, median: 300, slowest: 500 });
    expect(figuresOf(result, 'correction')).toEqual({ size: 1, median: 800, slowest: 800 });
  });

  it('[F10] reads standard input when no file is given', async () => {
    const result = await runScript([], lines('reply', 30, 10, 20));
    expect(result.code).toBe(0);
    expect(figuresOf(result, 'reply')).toEqual({ size: 3, median: 20, slowest: 30 });
  });

  it('[F10] a file that cannot be read exits 2, names it and gives no figures', async () => {
    const [first = ''] = await files(lines('reply', 100));
    const missing = path.join(path.dirname(first), 'missing.log');
    for (const paths of [[missing], [first, missing], [path.dirname(first)]]) {
      const result = await runScript(paths);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`Cannot read ${paths[paths.length - 1] ?? ''}`);
      expect(result.stdout).toBe('');
    }
  });

  it('[F10] an unknown option exits 2 with the usage; help exits 0', async () => {
    const wrong = await runScript(['--mean']);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain('Usage:');
    expect(wrong.stdout).toBe('');

    const help = await runScript(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stdout).toContain('log host');
  });

  it('[F10] says beside the figures what they are', async () => {
    const result = await runScript([], lines('reply', 100));
    const words = result.stdout.replaceAll(/\s+/g, ' ');
    expect(words).toContain(
      'from the final caller prompt to the first text the server sends in answer',
    );
    expect(words).toContain('outside a pause is included, those with a fixed answer too');
    expect(words).toContain('its median is not the time of the language model');
    expect(words).toContain("from the register's verified change to the text that tells of it");
    expect(words).toContain(
      'the window in which register updates are gathered (750 ms by default)',
    );
    expect(words).toContain('The time starts when the server settles the request as verified');
    expect(words).toContain(
      "if the register's update is late to reach the server, that wait is not in the figure",
    );
    expect(words).toContain('taken in the server and are not what is heard on the phone');
    expect(words).toContain('Calls typed at a terminal are not measured');
    expect(words).toContain('The sample size counts measurements, not calls');
  });

  it('[F10] reads the lines the server’s own recorder and logger write', async () => {
    const capture = createLineCapture();
    const recorder = createMetricsRecorder({
      logger: createLogger({ destination: capture.destination }),
    });
    const times: [LatencyMeasure, number][] = [
      ['reply', 12_345],
      ['reply', 0],
      ['correction', 750],
    ];
    for (const [measure, time] of times) recorder.latency(measure, time);
    const result = await runScript([], capture.lines.join(''));
    expect(figuresOf(result, 'reply')).toEqual({ size: 2, median: 6172.5, slowest: 12_345 });
    expect(figuresOf(result, 'correction')).toEqual({ size: 1, median: 750, slowest: 750 });
    expect(unreadOf(result)).toBe(0);
  });
});
