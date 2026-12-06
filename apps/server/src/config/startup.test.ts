import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

/*
 * Starts the real entry point in a child process with an explicit, minimal environment, and checks
 * that production refuses to start: non-zero exit, the key named on standard error, and no
 * supplied value on either stream. The child never listens, so no port is used.
 */

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const ENTRY_POINT = 'apps/server/src/main.ts';
/** A guard against a child that hangs; the test waits for the child to exit, not for this. */
const CHILD_TIME_LIMIT_MS = 60_000;

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runEntryPoint(env: Record<string, string>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY_POINT], {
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
