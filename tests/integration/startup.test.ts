import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { startServer, type StartedServer } from '@hear-my-cart/server/app';
import { createLineCapture, joinSeparatedDigits } from '@hear-my-cart/server/logging';
import { afterEach, describe, expect, it } from 'vitest';

import { PRODUCTION_VALUES } from '../support/environments.js';

const started: StartedServer[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((server) => server.stop()));
});

function collectStderr(): { stderr: { write(text: string): void }; chunks: string[] } {
  const chunks: string[] = [];
  return {
    chunks,
    stderr: {
      write(text: string): void {
        chunks.push(text);
      },
    },
  };
}

describe('[T18] start-up', () => {
  it('[T18] local mode starts with no secrets and no environment', async () => {
    const capture = createLineCapture();
    const { stderr, chunks } = collectStderr();
    const scheduler = createFakeScheduler(1_767_225_600_000);
    const server = await startServer({
      env: {},
      stderr,
      destination: capture.destination,
      listen: { port: 0 },
      webRoot: null,
      services: { clock: scheduler, scheduler, random: createSeededRandom(5) },
    });
    started.push(server);

    expect(server.exitCode).toBe(0);
    expect(server.app).not.toBeNull();
    expect(chunks).toEqual([]);
    expect(server.port).toBeGreaterThan(0);

    const response = await fetch(`http://127.0.0.1:${String(server.port)}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');

    const startedLines = capture.records().filter((record) => record.msg === 'server started');
    expect(startedLines).toHaveLength(1);
    expect(startedLines[0]).toMatchObject({ mode: 'local', aiProvider: 'fake' });

    await server.stop();
    expect(capture.records().some((record) => record.msg === 'server stopped')).toBe(true);
    expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\d{4,}/);
  });

  it('[T18] a production environment with missing secrets refuses to start', async () => {
    const capture = createLineCapture();
    const { stderr, chunks } = collectStderr();
    const rejectedUrl = 'http://example.com';
    const rejectedKey = 'k'.repeat(5);
    const server = await startServer({
      env: {
        APP_MODE: 'production',
        PUBLIC_BASE_URL: rejectedUrl,
        AI_API_KEY: rejectedKey,
      },
      stderr,
      destination: capture.destination,
      listen: { port: 0 },
      webRoot: null,
    });
    started.push(server);

    expect(server.exitCode).toBe(1);
    expect(server.app).toBeNull();
    expect(server.port).toBeNull();

    const lines = chunks
      .join('')
      .split('\n')
      .filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^[A-Z][A-Z0-9_]*: \S.*$/);
    const keys = lines.map((line) => line.slice(0, line.indexOf(':')));
    for (const key of ['PUBLIC_BASE_URL', 'AI_API_KEY', 'TWILIO_ACCOUNT_SID', 'SESSION_SECRET']) {
      expect(keys).toContain(key);
    }

    const output = chunks.join('') + capture.lines.join('');
    for (const value of [rejectedUrl, rejectedKey, ...Object.values(PRODUCTION_VALUES)]) {
      expect(output).not.toContain(value);
    }
    expect(capture.lines).toEqual([]);
  });
});
