import {
  AI_PROVIDERS,
  APP_MODES,
  ENV_KEYS,
  type AppMode,
  type EnvKey,
} from '@hear-my-cart/contracts';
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
  // The security headers every answer carries (docs/TRD.md section 14).
  'content-security-policy',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
]);

/** The keys two servers of one mode and one public origin have in common. */
const SAME_KEYS: readonly EnvKey[] = ['APP_MODE', 'PUBLIC_BASE_URL'];

/**
 * Two configurations of one mode with the same public origin and another value for every other key,
 * built at run time. Production takes the live provider only, so there the provider is the same.
 */
function twoSources(mode: AppMode): Record<string, string>[] {
  const live = AI_PROVIDERS.find((name) => name !== 'fake');
  if (live === undefined) throw new Error('the contract lists no live provider');
  const pairs: Record<Exclude<EnvKey, 'APP_MODE' | 'PUBLIC_BASE_URL'>, [string, string]> = {
    PORT: ['3101', '3202'],
    TWILIO_ACCOUNT_SID: ['AC' + 'e'.repeat(32), 'AC' + 'f'.repeat(32)],
    TWILIO_AUTH_TOKEN: ['t'.repeat(40), 'u'.repeat(40)],
    TWILIO_PHONE_NUMBER: ['+15005550006', '+14155550101'],
    AI_PROVIDER: [mode === 'production' ? live : 'fake', live],
    AI_MODEL: ['test-model', 'other-model'],
    AI_API_KEY: ['k'.repeat(40), 'm'.repeat(40)],
    SESSION_SECRET: ['s'.repeat(48), 'r'.repeat(48)],
    PLAYBACK_TRACKER: ['fail-closed', 'event'],
    VOICE_FLOW: ['full', 'probe'],
    MODEL_TIMEOUT_MS: ['3001', '3002'],
    CONSENT_GUARD_MS: ['301', '302'],
    PAIR_ACCEPT_MS: ['30001', '30002'],
    WELCOME_REPEAT_MS: ['8001', '8002'],
    CODE_ENTRY_IDLE_MS: ['10001', '10002'],
    ALERT_QUIET_MS: ['1501', '1502'],
    COALESCE_MS: ['751', '752'],
    BILL_TOTAL_PAUSE_MS: ['2001', '2002'],
    HEARTBEAT_MS: ['5001', '5002'],
    STALE_AFTER_MS: ['15001', '15002'],
    SESSION_IDLE_MS: ['1800001', '1800002'],
    SESSION_WARN_MS: ['120001', '120002'],
    SOLO_END_QUIET_MS: ['10003', '10004'],
    RATE_WINDOW_MS: ['600001', '600002'],
    PAIR_ATTEMPTS_PER_WINDOW: ['6', '7'],
    LANES_PER_IP_PER_WINDOW: ['11', '12'],
    TRUSTED_PROXY_COUNT: ['0', '1'],
  };
  return [0, 1].map((which) => ({
    APP_MODE: mode,
    PUBLIC_BASE_URL: 'https://example.com',
    ...Object.fromEntries(Object.entries(pairs).map(([key, pair]) => [key, pair[which] ?? ''])),
  }));
}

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

  it.each(APP_MODES)(
    '[T15] in %s mode two servers with another value for every secret and setting but the public URL answer with the same headers, name and value',
    async (mode) => {
      const sources = twoSources(mode);
      const [one = {}, two = {}] = sources;
      // The control: the two differ in every key that can, so an equal answer says something.
      const same: string[] = ENV_KEYS.filter((key) => one[key] === two[key]);
      expect(same).toEqual(
        ENV_KEYS.filter(
          (key) => SAME_KEYS.includes(key) || (mode === 'production' && key === 'AI_PROVIDER'),
        ),
      );

      const answers: { body: string; headers: [string, string][] }[] = [];
      for (const source of sources) {
        const app = await start(source);
        const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
        const response = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
        expect(response.status).toBe(200);
        const headers = [...response.headers.entries()].filter(([name]) => name !== 'date');
        answers.push({ body: await response.text(), headers });
      }
      expect(answers[0]?.headers.map(([name]) => name)).toContain('content-security-policy');
      expect(answers[1]).toEqual(answers[0]);
    },
  );
});
