import type { EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { buildApp, type App } from '@hear-my-cart/server/app';
import { formatConfigIssues, loadConfig, type AppConfig } from '@hear-my-cart/server/config';
import { createLineCapture, createLogger, type LineCapture } from '@hear-my-cart/server/logging';

/*
 * The test harness: the real server app on an ephemeral loopback port, with injected fakes. It is
 * framework neutral on purpose: it imports neither Vitest nor Playwright, because both runners
 * load it. It never reads the process environment; the environment is an explicit argument.
 */

export interface TestAppOptions {
  /** The configuration source. Default: empty, which is local mode with the fake provider. */
  readonly env?: EnvSource;
  /** Absolute directory of the built web app, or null for no static files (the default). */
  readonly webRoot?: string | null;
  /** Seed of the random source. Default: a fixed value. */
  readonly seed?: number;
  /** Start of the fake clock in epoch milliseconds. Default: a fixed value. */
  readonly startMs?: number;
}

export interface TestApp {
  readonly app: App;
  /** The address a client reaches, such as `http://127.0.0.1:<port>`. */
  readonly origin: string;
  readonly port: number;
  readonly config: AppConfig;
  /** Every log line the app wrote. */
  readonly capture: LineCapture;
  /** The app's clock and scheduler; time moves only when a test advances it. */
  readonly scheduler: FakeScheduler;
  readonly random: RandomSource;
  /** Closes the app. Safe to call more than once. */
  close(): Promise<void>;
}

/** The default seed of the random source. */
export const DEFAULT_SEED = 20_260_101;
/** The default start of the fake clock: 1 January 2026, 00:00 UTC. */
export const DEFAULT_START_MS = 1_767_225_600_000;

/** A fixed local session secret, so a harness app never draws from the system. */
const LOCAL_SESSION_SECRET = 's'.repeat(48);

const open = new Set<TestApp>();

/**
 * Builds the real app and listens on port 0 on 127.0.0.1. The configuration is read from
 * `options.env` only. A refused source rejects with an Error that lists the keys at fault and the
 * authored messages, never a supplied value.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const loaded = loadConfig(options.env ?? {}, {
    generateSessionSecret: () => LOCAL_SESSION_SECRET,
  });
  if (!loaded.ok) {
    throw new Error(
      `The test environment was refused:\n${formatConfigIssues(loaded.issues)
        .map((line) => `  ${line}`)
        .join('\n')}`,
    );
  }
  const { config } = loaded;

  const capture = createLineCapture();
  const scheduler = createFakeScheduler(options.startMs ?? DEFAULT_START_MS);
  const random = createSeededRandom(options.seed ?? DEFAULT_SEED);
  const app = await buildApp({
    config,
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock: scheduler,
    scheduler,
    random,
    webRoot: options.webRoot === undefined ? null : options.webRoot,
  });

  let listening: { port: number; origin: string };
  try {
    listening = await app.listen({ host: '127.0.0.1', port: 0 });
  } catch (error) {
    await app.close();
    throw error;
  }

  let closing: Promise<void> | null = null;
  const testApp: TestApp = {
    app,
    origin: listening.origin,
    port: listening.port,
    config,
    capture,
    scheduler,
    random,
    close() {
      closing ??= app.close().finally(() => {
        open.delete(testApp);
      });
      return closing;
    },
  };
  open.add(testApp);
  return testApp;
}

/** Closes every harness app that is still open. A test file calls this in `afterEach`. */
export async function closeAllTestApps(): Promise<void> {
  await Promise.all([...open].map((testApp) => testApp.close()));
}
