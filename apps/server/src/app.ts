import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type { EnvSource } from '@hear-my-cart/contracts';
import {
  assertValidDelayMs,
  uniformIntBelow,
  type Clock,
  type RandomSource,
  type Scheduler,
  type TimerHandle,
} from '@hear-my-cart/domain/kernel';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';

import { describeStartup, formatConfigIssues, loadConfig, type AppConfig } from './config/index.js';
import {
  createFrameworkErrorHandler,
  installRequestHandling,
  locateWebRoot,
} from './http/index.js';
import { createLogger, type AppLogger, type CreateLoggerOptions } from './logging/index.js';
import { selectPlugins, type PluginContext, type PluginName } from './plugins.js';

export interface AppDeps {
  readonly config: AppConfig;
  /** From `createLogger`; every line it writes is redacted. */
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  /**
   * Absolute directory of the built web app. Default: `apps/web/dist` next to this server. Null
   * serves no static files. A missing directory or `index.html` is not an error.
   */
  readonly webRoot?: string | null;
}

export interface ListenOptions {
  /** Default: the configured port. Zero picks a free port. */
  readonly port?: number;
  /** Default: the configured host. */
  readonly host?: string;
}

export interface ListenResult {
  readonly port: number;
  /** An origin a client on this machine can reach, such as `http://127.0.0.1:<port>`. */
  readonly origin: string;
}

export interface App {
  /** The Fastify instance, ready; use `inject` for requests without a socket. */
  readonly fastify: FastifyInstance;
  /** What every plugin received. Its scheduler is the app's own. */
  readonly context: PluginContext;
  /** The plugins registered, in order. */
  readonly plugins: readonly PluginName[];
  /** True when the built web app is served. */
  readonly webServed: boolean;
  listen(options?: ListenOptions): Promise<ListenResult>;
  /** Closes the server and cancels every pending timer of the app. Idempotent. */
  close(): Promise<void>;
}

/** The built web app's directory, resolved from this module's own location. */
export function defaultWebRoot(): string {
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

/** Text of the framework's own "listening" line: no address and no port. */
const LISTENING_TEXT = 'server listening';

const REQUEST_ID_LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * The identifier of the `sequence`-th request of an app (from 1): `req` and the number written in
 * letters (`reqa`, `reqb`, … `reqz`, `reqaa`, …). Letters only, so request lines never carry a
 * digit, and drawn from no random source, so the number of requests never shifts a seeded
 * sequence.
 */
export function requestIdFor(sequence: number): string {
  let rest = Math.max(1, Math.floor(sequence));
  let letters = '';
  while (rest > 0) {
    rest -= 1;
    letters = REQUEST_ID_LETTERS.charAt(rest % 26) + letters;
    rest = Math.floor(rest / 26);
  }
  return `req${letters}`;
}

function originFor(host: string, port: number): string {
  const reachable = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return reachable.includes(':') ? `http://[${reachable}]:${port}` : `http://${reachable}:${port}`;
}

interface TrackedScheduler extends Scheduler {
  /** Cancels every pending timer and refuses new ones. */
  cancelAll(): void;
}

/**
 * Wraps a scheduler so that the app can cancel every timer it still holds when it closes. After
 * that, `schedule` still checks the delay but returns a handle whose timer never runs.
 */
function trackScheduler(inner: Scheduler): TrackedScheduler {
  const pending = new Set<TimerHandle>();
  let closed = false;
  return {
    schedule(delayMs, callback) {
      assertValidDelayMs(delayMs);
      if (closed) {
        return {
          cancel() {
            // The app is closed: nothing was scheduled.
          },
        };
      }
      // The handle is pending before the inner timer exists, so a callback can never be lost.
      const slot: { inner: TimerHandle | null } = { inner: null };
      const handle: TimerHandle = {
        cancel() {
          if (pending.delete(handle)) slot.inner?.cancel();
        },
      };
      pending.add(handle);
      slot.inner = inner.schedule(delayMs, () => {
        if (pending.delete(handle)) callback();
      });
      return handle;
    },
    cancelAll() {
      closed = true;
      for (const handle of [...pending]) handle.cancel();
    },
  };
}

/**
 * Builds one isolated app. All of its state lives in the returned object: two apps built in one
 * process share nothing. Time, timers and randomness come only from `deps`; the environment is
 * never read here. The app is ready when the promise resolves; it is not yet listening.
 */
export async function buildApp(deps: AppDeps): Promise<App> {
  const { config, logger, clock, random } = deps;
  const scheduler = trackScheduler(deps.scheduler);
  const requestedRoot = deps.webRoot === undefined ? defaultWebRoot() : deps.webRoot;
  const webRoot = await locateWebRoot(requestedRoot);
  if (requestedRoot !== null && webRoot === null) {
    logger.info({ webBuild: 'not served' }, 'web build not found; serving no static files');
  }

  const loggerInstance: FastifyBaseLogger = logger;
  let requestCount = 0;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    // The framework's request lines carry the raw URL, host and remote address; the app writes
    // its own request line instead (installRequestHandling).
    logController: new LogController({ disableRequestLogging: true }),
    // Errors raised before routing (a malformed URL) would otherwise be answered with a body that
    // echoes the URL, and without a request line.
    frameworkErrors: createFrameworkErrorHandler(clock),
    genReqId: () => {
      requestCount += 1;
      return requestIdFor(requestCount);
    },
  });
  fastify.addHook('onClose', (_instance, done) => {
    scheduler.cancelAll();
    done();
  });
  // Everything every route shares is installed on the root instance, before the plugin list:
  // plugins are encapsulated, so nothing a plugin installs reaches its siblings.
  installRequestHandling(fastify, clock);

  const context: PluginContext = Object.freeze({
    config,
    logger,
    clock,
    scheduler,
    random,
    webRoot,
  });
  const entries = selectPlugins(config);
  try {
    for (const entry of entries) await fastify.register(entry.plugin, { ...context });
    await fastify.ready();
  } catch (error) {
    await fastify.close();
    throw error;
  }

  let closing: Promise<void> | null = null;
  return {
    fastify,
    context,
    plugins: entries.map((entry) => entry.name),
    webServed: webRoot !== null,
    async listen(options = {}) {
      const host = options.host ?? config.host;
      await fastify.listen({
        host,
        port: options.port ?? config.port,
        listenTextResolver: () => LISTENING_TEXT,
      });
      const address = fastify.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('The server is not listening on a TCP port.');
      }
      return { port: address.port, origin: originFor(host, address.port) };
    },
    close() {
      closing ??= fastify.close().then(() => undefined);
      return closing;
    },
  };
}

/* The real clock, scheduler and random source. Only main.ts and tests that need real time use
 * these; everything else receives them through `AppDeps`. */

/** The system clock: epoch milliseconds. */
export function createSystemClock(): Clock {
  return { now: () => Date.now() };
}

/** The longest single delay a Node timer accepts; longer delays are chained. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * A scheduler on Node timers. Refuses invalid delays with a RangeError, never runs a callback
 * synchronously (a zero delay runs on a later turn), and `cancel` is idempotent.
 */
export function createSystemScheduler(): Scheduler {
  return {
    schedule(delayMs, callback) {
      assertValidDelayMs(delayMs);
      let timer: ReturnType<typeof setTimeout> | null = null;
      let remaining = delayMs;
      const arm = (): void => {
        const step = Math.min(remaining, MAX_TIMER_DELAY_MS);
        remaining -= step;
        timer = setTimeout(() => {
          if (remaining > 0) {
            arm();
            return;
          }
          timer = null;
          callback();
        }, step);
      };
      arm();
      return {
        cancel() {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        },
      };
    },
  };
}

/** A cryptographic random source from `node:crypto`, unbiased through `uniformIntBelow`. */
export function createCryptoRandom(): RandomSource {
  const nextUint32 = (): number => randomBytes(4).readUInt32BE(0);
  return {
    nextUint32,
    nextInt: (maxExclusive) => uniformIntBelow(nextUint32, maxExclusive),
  };
}

/** The real clock, scheduler and random source together, as `main.ts` uses them. */
export function createSystemServices(): Pick<AppDeps, 'clock' | 'scheduler' | 'random'> {
  return {
    clock: createSystemClock(),
    scheduler: createSystemScheduler(),
    random: createCryptoRandom(),
  };
}

/* The start sequence of the entry point, kept here so it can be tested in process. */

export interface StartServerOptions {
  /** The environment the configuration is read from. */
  readonly env: EnvSource;
  /** Where configuration issues go, one authored `KEY: message` line each and never a value. */
  readonly stderr: { write(text: string): unknown };
  /** Where log lines go. Default: standard output. */
  readonly destination?: CreateLoggerOptions['destination'];
  /** Overrides the configured port or host. */
  readonly listen?: ListenOptions;
  /** Default: the built web app next to the server. */
  readonly webRoot?: string | null;
  /** Default: the real clock, scheduler and random source. */
  readonly services?: Pick<AppDeps, 'clock' | 'scheduler' | 'random'>;
}

/** The fixed messages of the two process-level failures. */
export type FatalKind = 'uncaught exception' | 'unhandled rejection';

export interface StartedServer {
  /** 0 when the server is listening; 1 when the start was refused or failed. */
  readonly exitCode: number;
  /** The listening app, or null when the start was refused or failed. */
  readonly app: App | null;
  readonly port: number | null;
  /**
   * Closes the app and logs `server stopped`, once: later calls return the same promise. Never
   * rejects; a failure to close is logged.
   */
  stop(): Promise<void>;
  /**
   * Logs a process-level failure with its fixed message and the scrubbed error, then stops.
   * Never rejects.
   */
  fail(kind: FatalKind, error: unknown): Promise<void>;
}

function notRunning(logger: AppLogger | null): StartedServer {
  return {
    exitCode: 1,
    app: null,
    port: null,
    stop: () => Promise.resolve(),
    fail: (kind, error) => {
      logger?.fatal({ err: error }, kind);
      return Promise.resolve();
    },
  };
}

/**
 * Loads the configuration from `env`, builds the app and listens. A refused configuration writes
 * one `KEY: message` line per issue to `stderr`; every other failure is logged through the
 * redacting logger with a fixed message. Never rejects.
 */
export async function startServer(options: StartServerOptions): Promise<StartedServer> {
  const loaded = loadConfig(options.env);
  if (!loaded.ok) {
    for (const line of formatConfigIssues(loaded.issues)) options.stderr.write(`${line}\n`);
    return notRunning(null);
  }
  const { config } = loaded;
  const logger = createLogger({ destination: options.destination });

  let app: App;
  try {
    app = await buildApp({
      config,
      logger,
      ...(options.services ?? createSystemServices()),
      webRoot: options.webRoot,
    });
  } catch (error) {
    logger.fatal({ err: error }, 'server failed to start');
    return notRunning(logger);
  }

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= app.close().then(
      () => {
        logger.info('server stopped');
      },
      (error: unknown) => {
        logger.error({ err: error }, 'server failed to stop');
      },
    );
    return stopping;
  };

  try {
    const { port } = await app.listen(options.listen);
    logger.info(describeStartup(config, { port, webServed: app.webServed }), 'server started');
    return {
      exitCode: 0,
      app,
      port,
      stop,
      fail: (kind, error) => {
        logger.fatal({ err: error }, kind);
        return stop();
      },
    };
  } catch (error) {
    logger.fatal({ err: error }, 'server failed to start');
    await stop();
    return notRunning(logger);
  }
}
