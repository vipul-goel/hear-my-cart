import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp, createSystemClock, createSystemScheduler, type App } from '../app.js';
import { loadConfig } from '../config/index.js';
import { createLineCapture, createLogger } from '../logging/index.js';

const openApps: App[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

async function start(source: Record<string, string>): Promise<App> {
  const result = loadConfig(source);
  if (!result.ok) throw new Error('expected a configuration');
  const capture = createLineCapture();
  const app = await buildApp({
    config: result.config,
    logger: createLogger({ destination: capture.destination }),
    clock: createSystemClock(),
    scheduler: createSystemScheduler(),
    random: createSeededRandom(11),
    webRoot: null,
  });
  openApps.push(app);
  return app;
}

/** Local configuration holding every secret the server knows, built at run time. */
function secretSource(): Record<string, string> {
  return {
    SESSION_SECRET: 's'.repeat(48),
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_API_KEY: 'k'.repeat(40),
    PUBLIC_BASE_URL: 'https://example.com',
    VOICE_FLOW: 'probe',
    PLAYBACK_TRACKER: 'event',
  };
}

/** Response headers a health reply may carry. */
const ALLOWED_HEADERS = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'date',
  'connection',
  'keep-alive',
]);

describe('[F10] health check', () => {
  it('[F10] answers exactly {"ok":true} over a real socket with no secrets configured', async () => {
    const app = await start({});
    const { origin } = await app.listen({ port: 0 });
    const response = await fetch(`${origin}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
    expect(response.headers.get('content-type')).toMatch(/^application\/json(?:;|$)/);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('[F10] answers HEAD and ignores a query string', async () => {
    const app = await start({});
    const head = await app.fastify.inject({ method: 'HEAD', url: '/healthz' });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
    const withQuery = await app.fastify.inject({ method: 'GET', url: '/healthz?verbose=1' });
    expect(withQuery.body).toBe('{"ok":true}');
  });

  it('[F10] is the only application route: other methods and paths are plain 404s', async () => {
    const app = await start({});
    for (const [method, url] of [
      ['POST', '/healthz'],
      ['GET', '/api/demo/lanes'],
      ['GET', '/debug'],
    ] as const) {
      const response = await app.fastify.inject({ method, url });
      expect(response.statusCode).toBe(404);
      expect(response.body).toBe('{"error":"Not Found"}');
    }
  });
});

describe('[T15] health check exposes nothing else', () => {
  it('[T15] with secrets configured the body is still exactly {"ok":true} and no header carries a value', async () => {
    const source = secretSource();
    const app = await start(source);
    const { origin } = await app.listen({ port: 0 });
    const response = await fetch(`${origin}/healthz`);
    const body = await response.text();
    expect(body).toBe('{"ok":true}');

    const headerNames = [...response.headers.keys()];
    for (const name of headerNames) expect(ALLOWED_HEADERS.has(name), name).toBe(true);
    expect(response.headers.get('set-cookie')).toBeNull();

    const everything = body + JSON.stringify([...response.headers.entries()]);
    for (const value of Object.values(source)) expect(everything).not.toContain(value);
    for (const word of ['secret', 'session', 'version', 'mode', 'probe', 'event', 'time']) {
      expect(body).not.toContain(word);
    }
  });
});
