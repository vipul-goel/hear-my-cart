import { join, sep } from 'node:path';

import { AI_PROVIDERS, type EnvSource } from '@hear-my-cart/contracts';
import {
  MAX_RANDOM_BOUND,
  createSeededRandom,
  type Clock,
  type RandomSource,
  type Scheduler,
} from '@hear-my-cart/domain/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildApp,
  createCryptoRandom,
  createSystemClock,
  createSystemScheduler,
  createSystemServices,
  defaultWebRoot,
  requestIdFor,
  startServer,
  type App,
  type StartedServer,
} from './app.js';
import { loadConfig, type AppConfig } from './config/index.js';
import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from './logging/index.js';

const openApps: App[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

function configFrom(source: EnvSource): AppConfig {
  const result = loadConfig(source);
  if (!result.ok) throw new Error('expected a configuration');
  return result.config;
}

/** A complete production environment, built at run time; the live provider comes from the contract. */
function productionSource(): Record<string, string> {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: provider,
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  };
}

/** A clock that moves `step` milliseconds each time it is read, so durations are exact. */
function steppedClock(step: number): Clock {
  let current = 2 ** 40;
  return {
    now: () => {
      const value = current;
      current += step;
      return value;
    },
  };
}

/** A random source that counts how often it is used. */
function countingRandom(seed: number): { random: RandomSource; calls: () => number } {
  const inner = createSeededRandom(seed);
  let calls = 0;
  return {
    calls: () => calls,
    random: {
      nextUint32: () => {
        calls += 1;
        return inner.nextUint32();
      },
      nextInt: (maxExclusive) => {
        calls += 1;
        return inner.nextInt(maxExclusive);
      },
    },
  };
}

async function start(
  options: { config?: AppConfig; scheduler?: Scheduler; capture?: LineCapture } = {},
): Promise<{ app: App; capture: LineCapture }> {
  const capture = options.capture ?? createLineCapture();
  const app = await buildApp({
    config: options.config ?? configFrom({}),
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock: steppedClock(4),
    scheduler: options.scheduler ?? createSystemScheduler(),
    random: createSeededRandom(7),
    webRoot: null,
  });
  openApps.push(app);
  return { app, capture };
}

/** A scheduler the test drives by hand. */
function manualScheduler(): {
  scheduler: Scheduler;
  timers: { delayMs: number; run: () => void; cancelled: boolean }[];
} {
  const timers: { delayMs: number; run: () => void; cancelled: boolean }[] = [];
  return {
    timers,
    scheduler: {
      schedule(delayMs, run) {
        const timer = { delayMs, run, cancelled: false };
        timers.push(timer);
        return {
          cancel() {
            timer.cancelled = true;
          },
        };
      },
    },
  };
}

describe('[F10] the app factory', () => {
  it('[F10] with an empty environment the app listens on a free port and answers the health check', async () => {
    const { app } = await start();
    const { port, origin } = await app.listen({ port: 0 });
    expect(port).toBeGreaterThan(0);
    expect(origin).toBe(`http://127.0.0.1:${port}`);
    const response = await fetch(`${origin}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
  });

  it('[F10] two apps in one process are independent', async () => {
    const first = await start();
    const second = await start();
    expect(first.app.fastify).not.toBe(second.app.fastify);
    expect(first.app.context).not.toBe(second.app.context);
    expect(first.app.context.scheduler).not.toBe(second.app.context.scheduler);

    const a = await first.app.listen({ port: 0 });
    const b = await second.app.listen({ port: 0 });
    expect(a.port).not.toBe(b.port);

    first.capture.clear();
    second.capture.clear();
    await fetch(`${a.origin}/healthz`);
    const lines = first.capture.records().filter((record) => record.msg === 'request completed');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ route: '/healthz', statusCode: 200, durationMs: 4 });
    expect(second.capture.lines).toHaveLength(0);

    await first.app.close();
    const stillUp = await fetch(`${b.origin}/healthz`);
    expect(await stillUp.text()).toBe('{"ok":true}');
    await second.app.close();
  });

  it('[F10] close is idempotent and frees the port', async () => {
    const { app } = await start();
    const { origin } = await app.listen({ port: 0 });
    const firstClose = app.close();
    const secondClose = app.close();
    expect(secondClose).toBe(firstClose);
    await Promise.all([firstClose, secondClose]);
    await app.close();
    expect(app.fastify.server.listening).toBe(false);
    await expect(fetch(`${origin}/healthz`)).rejects.toThrow();
  });

  it('[F10] an app that never listened closes cleanly', async () => {
    const { app } = await start();
    await app.close();
    await app.close();
  });

  it('[F10] close cancels every timer the app still holds and refuses new ones', async () => {
    const manual = manualScheduler();
    const { app } = await start({ scheduler: manual.scheduler });
    let ran = 0;
    const handle = app.context.scheduler.schedule(1000, () => {
      ran += 1;
    });
    app.context.scheduler.schedule(5, () => {
      ran += 1;
    });
    expect(manual.timers).toHaveLength(2);
    handle.cancel();
    handle.cancel();
    expect(manual.timers[0]?.cancelled).toBe(true);

    await app.close();
    expect(manual.timers.every((timer) => timer.cancelled)).toBe(true);
    for (const timer of manual.timers) timer.run();
    expect(ran).toBe(0);

    app.context.scheduler.schedule(0, () => {
      ran += 1;
    });
    expect(manual.timers).toHaveLength(2);
    expect(() => app.context.scheduler.schedule(-1, () => undefined)).toThrow(RangeError);
  });

  it('[F10] a timer of the app runs once when it fires', async () => {
    const manual = manualScheduler();
    const { app } = await start({ scheduler: manual.scheduler });
    let ran = 0;
    const handle = app.context.scheduler.schedule(10, () => {
      ran += 1;
    });
    manual.timers[0]?.run();
    manual.timers[0]?.run();
    handle.cancel();
    expect(ran).toBe(1);
  });

  it('[F10] request identifiers count requests per app in letters and use no random value', async () => {
    const counting = countingRandom(7);
    const capture = createLineCapture();
    const app = await buildApp({
      config: configFrom({}),
      logger: createLogger({ destination: capture.destination }),
      clock: steppedClock(2),
      scheduler: createSystemScheduler(),
      random: counting.random,
      webRoot: null,
    });
    openApps.push(app);
    const other = await start();
    for (let i = 0; i < 3; i += 1) await app.fastify.inject({ method: 'GET', url: '/healthz' });
    await other.app.fastify.inject({ method: 'GET', url: '/healthz' });
    const lines = capture.records().filter((record) => record.msg === 'request completed');
    expect(lines.map((record) => record.reqId)).toEqual(['reqa', 'reqb', 'reqc']);
    expect(lines.map((record) => record.durationMs)).toEqual([2, 2, 2]);
    const otherLine = other.capture.records().find((record) => record.msg === 'request completed');
    expect(otherLine?.reqId).toBe('reqa');
    expect(counting.calls()).toBe(0);
  });

  it('[F10] a request number is written in letters only', () => {
    expect(requestIdFor(1)).toBe('reqa');
    expect(requestIdFor(26)).toBe('reqz');
    expect(requestIdFor(27)).toBe('reqaa');
    expect(requestIdFor(702)).toBe('reqzz');
    expect(requestIdFor(703)).toBe('reqaaa');
    expect(requestIdFor(Number.MAX_SAFE_INTEGER)).toMatch(/^req[a-z]+$/);
  });

  it('[F10] the plugin context carries the injected services', async () => {
    const config = configFrom({});
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const clock = createSystemClock();
    const random = createSeededRandom(3);
    const app = await buildApp({
      config,
      logger,
      clock,
      scheduler: createSystemScheduler(),
      random,
      webRoot: null,
    });
    openApps.push(app);
    expect(app.context.config).toBe(config);
    expect(app.context.logger).toBe(logger);
    expect(app.context.clock).toBe(clock);
    expect(app.context.random).toBe(random);
    expect(app.context.webRoot).toBeNull();
    expect(Object.isFrozen(app.context)).toBe(true);
  });

  it('[F10] the default web root is the web app build next to the server', () => {
    expect(defaultWebRoot().endsWith(join('apps', 'web', 'dist'))).toBe(true);
    expect(defaultWebRoot().startsWith(sep)).toBe(true);
  });

  it('[F10] a relative web root is refused', async () => {
    const capture = createLineCapture();
    await expect(
      buildApp({
        config: configFrom({}),
        logger: createLogger({ destination: capture.destination }),
        ...createSystemServices(),
        webRoot: join('apps', 'web', 'dist'),
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe('[T15] production apps', () => {
  it('[T15] a production app registers no dev plugin and still answers the health check', async () => {
    const { app } = await start({ config: configFrom(productionSource()) });
    expect(app.plugins).toEqual(['http', 'register', 'voice']);
    const response = await app.fastify.inject({ method: 'GET', url: '/healthz' });
    expect(response.body).toBe('{"ok":true}');
  });

  it('[F10] a local app registers every plugin, dev last', async () => {
    const { app } = await start();
    expect(app.plugins).toEqual(['http', 'register', 'voice', 'dev']);
  });
});

describe('[F10] the start sequence', () => {
  const started: StartedServer[] = [];

  afterEach(async () => {
    await Promise.all(started.splice(0).map((server) => server.stop()));
  });

  function streams(): { stderr: { write(text: string): void }; errors: string[] } {
    const errors: string[] = [];
    return {
      errors,
      stderr: {
        write(text: string): void {
          errors.push(text);
        },
      },
    };
  }

  async function startIn(
    env: EnvSource,
    options: { port?: number; webRoot?: string | null } = {},
  ): Promise<{ server: StartedServer; capture: LineCapture; errors: string[] }> {
    const capture = createLineCapture();
    const { stderr, errors } = streams();
    const server = await startServer({
      env,
      stderr,
      destination: capture.destination,
      listen: { port: options.port ?? 0, host: '127.0.0.1' },
      webRoot: options.webRoot === undefined ? null : options.webRoot,
      services: {
        clock: steppedClock(1),
        scheduler: createSystemScheduler(),
        random: createSeededRandom(11),
      },
    });
    started.push(server);
    return { server, capture, errors };
  }

  /** No secret of the production source, and no run of four or more digits outside port and time. */
  function expectNothingSecret(capture: LineCapture, errors: readonly string[]): void {
    const text = capture.lines.join('') + errors.join('');
    for (const secret of [
      's'.repeat(48),
      't'.repeat(40),
      'k'.repeat(40),
      'f'.repeat(32),
      '15005550006',
      'test-model',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
  }

  it('[T15] a successful start logs one start-up line with the summary and nothing secret', async () => {
    const { server, capture, errors } = await startIn(productionSource());
    expect(server.exitCode).toBe(0);
    expect(server.port).toBeGreaterThan(0);
    const response = await fetch(`http://127.0.0.1:${String(server.port)}/healthz`);
    expect(await response.text()).toBe('{"ok":true}');

    const startup = capture.records().filter((record) => record.msg === 'server started');
    expect(startup).toHaveLength(1);
    expect(startup[0]).toMatchObject({
      mode: 'production',
      port: server.port,
      voiceFlow: expect.any(String) as unknown,
      playbackTracker: expect.any(String) as unknown,
      aiProvider: productionSource().AI_PROVIDER,
      webBuild: 'not served',
    });
    expect(errors).toEqual([]);
    expectNothingSecret(capture, errors);
  });

  it('[F10] a refused configuration writes KEY: message lines to standard error only', async () => {
    const env = { ...productionSource(), TWILIO_AUTH_TOKEN: '' };
    const { server, capture, errors } = await startIn(env);
    expect(server.exitCode).toBe(1);
    expect(server.app).toBeNull();
    expect(capture.lines).toHaveLength(0);
    expect(errors.length).toBeGreaterThan(0);
    for (const line of errors) expect(line).toMatch(/^[A-Z_]+: [^\n]+\n$/);
    expect(errors.join('')).toContain('TWILIO_AUTH_TOKEN: ');
    expectNothingSecret(capture, errors);
    await server.stop();
  });

  it('[F10] a port held by another app fails the start through the logger', async () => {
    const holder = await start();
    const { port } = await holder.app.listen({ port: 0 });
    const { server, capture, errors } = await startIn(productionSource(), { port });
    expect(server.exitCode).toBe(1);
    expect(server.app).toBeNull();
    expect(errors).toEqual([]);
    const failure = capture.records().find((record) => record.msg === 'server failed to start');
    expect(failure?.level).toBe(60);
    expect(failure?.err).toMatchObject({ kind: 'EADDRINUSE' });
    expect(capture.records().some((record) => record.msg === 'server started')).toBe(false);
    expect(capture.records().filter((record) => record.msg === 'server stopped')).toHaveLength(1);
    expectNothingSecret(capture, errors);
    const stillUp = await holder.app.fastify.inject({ method: 'GET', url: '/healthz' });
    expect(stillUp.statusCode).toBe(200);
  });

  it('[F10] a web root error fails the start through the logger', async () => {
    const { server, capture, errors } = await startIn(productionSource(), {
      webRoot: join('apps', 'web', 'dist'),
    });
    expect(server.exitCode).toBe(1);
    expect(errors).toEqual([]);
    const failure = capture.records().find((record) => record.msg === 'server failed to start');
    expect(failure?.err).toMatchObject({ type: 'TypeError' });
    expectNothingSecret(capture, errors);
    await server.stop();
  });

  it('[F10] stop is idempotent, never rejects and logs once', async () => {
    const { server, capture } = await startIn({});
    const first = server.stop();
    const second = server.stop();
    expect(second).toBe(first);
    await Promise.all([first, second, server.stop()]);
    expect(capture.records().filter((record) => record.msg === 'server stopped')).toHaveLength(1);
    expect(server.app?.fastify.server.listening).toBe(false);
  });

  it('[F10] a failure to close is logged and stop still resolves', async () => {
    const { server, capture } = await startIn({});
    const app = server.app;
    if (app === null) throw new Error('expected a running app');
    const realClose = app.close.bind(app);
    app.close = () => Promise.reject(new Error('close failed for ' + '48' + '15'));
    await expect(server.stop()).resolves.toBeUndefined();
    await realClose();
    const failure = capture.records().find((record) => record.msg === 'server failed to stop');
    expect(failure?.err).toMatchObject({ type: 'Error' });
    expect(capture.textWithoutTime()).not.toContain('4815');
  });

  it('[T15] a process-level failure is logged with a fixed message and the scrubbed error', async () => {
    const { server, capture } = await startIn({});
    const code = '48' + '15' + '23';
    await server.fail('uncaught exception', new Error(`boom at /x?token=quietmarker ${code}`));
    await server.fail('unhandled rejection', `rejected ${code}`);
    const fatal = capture.records().filter((record) => record.level === 60);
    expect(fatal.map((record) => record.msg)).toEqual([
      'uncaught exception',
      'unhandled rejection',
    ]);
    expect(capture.records().filter((record) => record.msg === 'server stopped')).toHaveLength(1);
    expect(capture.textWithoutTime()).not.toContain(code);
    expect(capture.textWithoutTime()).not.toContain('quietmarker');
  });
});

describe('[F10] system services', () => {
  it('[F10] the system clock gives integer epoch milliseconds', () => {
    const before = Date.now();
    const now = createSystemClock().now();
    expect(Number.isInteger(now)).toBe(true);
    expect(now).toBeGreaterThanOrEqual(before);
  });

  it('[F10] the system scheduler refuses invalid delays with a RangeError', () => {
    const scheduler = createSystemScheduler();
    for (const delay of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => scheduler.schedule(delay, () => undefined)).toThrow(RangeError);
    }
  });

  it('[F10] a zero delay never runs synchronously', async () => {
    const scheduler = createSystemScheduler();
    let ran = false;
    const done = new Promise<void>((resolve) => {
      scheduler.schedule(0, () => {
        ran = true;
        resolve();
      });
    });
    expect(ran).toBe(false);
    await done;
    expect(ran).toBe(true);
  });

  it('[F10] a cancelled timer never runs and cancel is idempotent', async () => {
    const scheduler = createSystemScheduler();
    let cancelledRan = false;
    const handle = scheduler.schedule(0, () => {
      cancelledRan = true;
    });
    handle.cancel();
    handle.cancel();
    // Timers with the same delay fire in the order they were set, so once this one has run the
    // cancelled one would have run before it.
    await new Promise<void>((resolve) => {
      scheduler.schedule(0, resolve);
    });
    expect(cancelledRan).toBe(false);
  });

  it('[F10] cancel after a timer has run does nothing', async () => {
    const scheduler = createSystemScheduler();
    let count = 0;
    let handle: { cancel(): void } | undefined;
    await new Promise<void>((resolve) => {
      handle = scheduler.schedule(0, () => {
        count += 1;
        resolve();
      });
    });
    handle?.cancel();
    handle?.cancel();
    expect(count).toBe(1);
  });

  it('[F10] a delay longer than one Node timer is accepted and can be cancelled', () => {
    const scheduler = createSystemScheduler();
    const handle = scheduler.schedule(Number.MAX_SAFE_INTEGER, () => undefined);
    handle.cancel();
    handle.cancel();
  });

  it('[F10] the crypto random source stays in range', () => {
    const random = createCryptoRandom();
    for (const bound of [1, 2, 6, 10, 1_000_000, MAX_RANDOM_BOUND]) {
      for (let i = 0; i < 200; i += 1) {
        const value = random.nextInt(bound);
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(bound);
      }
    }
    for (let i = 0; i < 200; i += 1) {
      const value = random.nextUint32();
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(MAX_RANDOM_BOUND);
    }
  });

  it('[F10] the crypto random source covers every value of a small range', () => {
    const random = createCryptoRandom();
    const seen = new Set<number>();
    for (let i = 0; i < 500 && seen.size < 6; i += 1) seen.add(random.nextInt(6));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('[F10] the crypto random source refuses invalid bounds', () => {
    const random = createCryptoRandom();
    for (const bound of [0, -1, 1.5, MAX_RANDOM_BOUND + 1, Number.NaN]) {
      expect(() => random.nextInt(bound)).toThrow(RangeError);
    }
  });
});
