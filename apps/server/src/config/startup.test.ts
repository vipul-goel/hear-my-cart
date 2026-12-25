import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

/*
 * Starts the real entry point in a child process with an explicit, minimal environment.
 * - Production refuses to start: non-zero exit, the key named on standard error, and no supplied
 *   value on either stream. That child never listens, so no port is used.
 * - Local mode starts with nothing but a port: it logs its start line, answers `/healthz` and ends
 *   with exit code 0 on SIGTERM.
 */

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const ENTRY_POINT = 'apps/server/src/main.ts';
/** What Node is given, from the repository root. The `start` script is held to it below. */
const START_ARGUMENTS = ['--import', 'tsx', ENTRY_POINT];
/** A guard against a child that hangs; the test waits for the child to exit, not for this. */
const CHILD_TIME_LIMIT_MS = 60_000;

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runEntryPoint(env: Record<string, string>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, START_ARGUMENTS, {
      cwd: REPOSITORY_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: CHILD_TIME_LIMIT_MS,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function liveProvider(): string {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return provider;
}

/** A complete production environment. Secret-shaped values are built at run time. */
function productionEnv(): Record<string, string> {
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'c'.repeat(32),
    TWILIO_AUTH_TOKEN: 'a'.repeat(16) + 'b'.repeat(24),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: liveProvider(),
    AI_MODEL: 'test-model',
    AI_API_KEY: 'q'.repeat(20) + 'r'.repeat(20),
    SESSION_SECRET: 'm'.repeat(24) + 'n'.repeat(24),
  };
}

/**
 * Checks that no supplied value reaches either stream. APP_MODE is left out on purpose: its value
 * `production` is also a word of the authored messages ("is required in production").
 */
function expectNoSuppliedValue(result: ChildResult, env: Record<string, string>): void {
  const output = result.stdout + result.stderr;
  for (const [key, value] of Object.entries(env)) {
    if (key === 'APP_MODE') continue;
    expect(output, key).not.toContain(value);
  }
}

describe('[T15] the entry point refuses an unsafe production start', () => {
  it('[T15] production with a missing secret exits non-zero, names the key and repeats no value', async () => {
    const env = productionEnv();
    delete env.TWILIO_AUTH_TOKEN;
    const result = await runEntryPoint(env);
    expect(result.code).not.toBe(0);
    expect(result.code).not.toBeNull();
    expect(result.stderr).toContain('TWILIO_AUTH_TOKEN: is required in production');
    expect(result.stdout).toBe('');
    expectNoSuppliedValue(result, env);
  });

  it('[T15] production with a non-HTTPS URL and a bad secret exits non-zero and repeats no value', async () => {
    const badKey = 'q'.repeat(20) + ' ' + 'r'.repeat(20);
    const env = {
      ...productionEnv(),
      PUBLIC_BASE_URL: 'http://example.com',
      AI_API_KEY: badKey,
    };
    const result = await runEntryPoint(env);
    expect(result.code).not.toBe(0);
    expect(result.code).not.toBeNull();
    expect(result.stderr).toContain('PUBLIC_BASE_URL: must use https in production');
    expect(result.stderr).toContain('AI_API_KEY: must not contain whitespace');
    expect(result.stdout).toBe('');
    expectNoSuppliedValue(result, env);
    expect(result.stderr).not.toContain('q'.repeat(20));
    // One line per issue and nothing else.
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(2);
  });

  it('[T15] production with the fake provider exits non-zero and names the provider key', async () => {
    const env = { ...productionEnv(), AI_PROVIDER: 'fake' };
    const result = await runEntryPoint(env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('AI_PROVIDER: the fake provider is refused in production');
    expectNoSuppliedValue(
      result,
      Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'AI_PROVIDER')),
    );
  });
});

/** The longest wait for any one event of a started child. Reaching it fails the test. */
const EVENT_LIMIT_MS = 30_000;
/** How many ports are tried when another process takes the chosen one before the child listens. */
const START_ATTEMPTS = 5;
/**
 * Longer than the waits of one test together, one for each start, one for `/healthz` and one for the
 * end, so that a wait's own message is the one shown.
 */
const START_TEST_LIMIT_MS = (START_ATTEMPTS + 3) * EVENT_LIMIT_MS;

type LogRecord = Readonly<Record<string, unknown>>;

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface StartedChild {
  /** The start line, or null when the child ended because its port was in use. */
  readonly startLine: Promise<LogRecord | null>;
  /** Settles when the child has ended and both of its streams are read to the end. */
  readonly ended: Promise<ChildExit>;
  /** The log records written so far. */
  records(): LogRecord[];
  /** Both streams so far, for the message of a failure. */
  output(): string;
  kill(signal: NodeJS.Signals): void;
}

function isRecord(value: unknown): value is LogRecord {
  return typeof value === 'object' && value !== null;
}

/** The complete lines of `text` that are JSON objects. */
function logRecordsIn(text: string): LogRecord[] {
  return text
    .split('\n')
    .slice(0, -1)
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return isRecord(value) ? [value] : [];
      } catch {
        return [];
      }
    });
}

function saysAddressInUse(record: LogRecord): boolean {
  const { err, msg } = record;
  return msg === 'server failed to start' && isRecord(err) && err.kind === 'EADDRINUSE';
}

/** Starts the entry point with an environment that holds `PORT` and nothing else. */
function startEntryPoint(port: number): StartedChild {
  const child = spawn(process.execPath, START_ARGUMENTS, {
    cwd: REPOSITORY_ROOT,
    env: { PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const records = (): LogRecord[] => logRecordsIn(stdout);
  const ended = new Promise<ChildExit>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const startLine = new Promise<LogRecord | null>((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const line = records().find((record) => record.msg === 'server started');
      if (line !== undefined) resolve(line);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    ended.then(({ code, signal }) => {
      if (records().some(saysAddressInUse)) resolve(null);
      else reject(new Error(`the child ended first (code ${code}, signal ${signal})`));
    }, reject);
  });
  return {
    startLine,
    ended,
    records,
    output: () => `standard error:\n${stderr}\nstandard output:\n${stdout}`,
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

/**
 * Waits for one event of a child. A failure ends the child, so that its streams are read to the
 * end, and says what was awaited and what the child wrote.
 */
async function waitFor<T>(what: string, child: StartedChild, event: Promise<T>): Promise<T> {
  let guard: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    guard = setTimeout(() => {
      reject(new Error(`nothing within ${EVENT_LIMIT_MS} ms`));
    }, EVENT_LIMIT_MS);
  });
  try {
    return await Promise.race([event, limit]);
  } catch (error) {
    child.kill('SIGKILL');
    await Promise.allSettled([child.ended]);
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`waiting for ${what}: ${reason}\n${child.output()}`, { cause: error });
  } finally {
    clearTimeout(guard);
  }
}

/** A loopback port that was free a moment ago. PORT refuses 0, so the child cannot choose one. */
async function findFreePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  probe.close();
  await once(probe, 'close');
  if (address === null || typeof address === 'string') throw new Error('the probe has no TCP port');
  return address.port;
}

describe('[T18] the entry point starts in local mode', () => {
  const children: StartedChild[] = [];

  afterEach(async () => {
    const left = children.splice(0);
    for (const child of left) child.kill('SIGKILL');
    await Promise.allSettled(left.map((child) => child.ended));
  }, EVENT_LIMIT_MS);

  /** Starts a child on a free port; only a port that was taken meanwhile leads to a new start. */
  async function startOnFreePort(): Promise<{
    child: StartedChild;
    port: number;
    startLine: LogRecord;
  }> {
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
      const port = await findFreePort();
      const child = startEntryPoint(port);
      children.push(child);
      const startLine = await waitFor('the start line', child, child.startLine);
      if (startLine !== null) return { child, port, startLine };
    }
    throw new Error(`the chosen port was in use at each of ${START_ATTEMPTS} starts`);
  }

  it('[T18] the start script is the command these tests run', () => {
    const manifest = JSON.parse(readFileSync(`${REPOSITORY_ROOT}package.json`, 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts.start).toBe(['node', ...START_ARGUMENTS].join(' '));
  });

  it(
    '[T18] with nothing but a port it starts in mock mode, answers /healthz and ends on SIGTERM',
    async () => {
      const { child, port, startLine } = await startOnFreePort();
      // `webBuild` is left out: it depends on whether the web app was built before the tests.
      expect(startLine).toMatchObject({
        mode: 'local',
        port,
        voiceFlow: 'full',
        playbackTracker: 'fail-closed',
        aiProvider: 'fake',
      });

      const health = await waitFor(
        'the answer of /healthz',
        child,
        fetch(`http://127.0.0.1:${port}/healthz`).then(async (response) => ({
          status: response.status,
          body: await response.text(),
        })),
      );
      expect(health).toEqual({ status: 200, body: '{"ok":true}' });

      // The start line is written just before the signal handlers are in place. The answer above
      // came from the child's event loop, which runs only after that.
      child.kill('SIGTERM');
      const exit = await waitFor('the end after SIGTERM', child, child.ended);
      expect(exit, child.output()).toEqual({ code: 0, signal: null });
      expect(child.records().map((record) => record.msg)).toContain('server stopped');
    },
    START_TEST_LIMIT_MS,
  );
});
