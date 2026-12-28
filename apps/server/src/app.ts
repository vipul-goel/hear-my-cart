import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import websocket from '@fastify/websocket';
import type { EnvSource } from '@hear-my-cart/contracts';
import {
  assertValidDelayMs,
  uniformIntBelow,
  type Clock,
  type RandomSource,
  type Scheduler,
  type TimerHandle,
} from '@hear-my-cart/domain/kernel';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type onRequestHookHandler,
} from 'fastify';
import WebSocket from 'ws';

import { describeStartup, formatConfigIssues, loadConfig, type AppConfig } from './config/index.js';
import {
  NOT_FOUND_BODY,
  createFrameworkErrorHandler,
  installRequestHandling,
  locateWebRoot,
} from './http/index.js';
import {
  clientErrorHandlerWith,
  responseClassWith,
  securityHeadersFor,
  type SecurityHeaders,
} from './http/security/index.js';
import { createLogger, type AppLogger, type CreateLoggerOptions } from './logging/index.js';
import { selectPlugins, type PluginContext, type PluginName } from './plugins.js';
import { composeApp } from './wiring/compose.js';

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
  /**
   * Prepares the language model as the server starts, and as a call connects after a long pause:
   * one small request with fixed words each time (`ai/keep-ready.ts`). Default: false, so that an
   * app sends the provider nothing before a caller asks something, whatever its configuration.
   * Only main.ts turns it on.
   */
  readonly prepareModel?: boolean;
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

/* ------------------------------------------------------------------------------------------ *
 * The app's one WebSocket registration
 * ------------------------------------------------------------------------------------------ */

/**
 * The largest WebSocket frame, in bytes, that the app accepts. The socket plugin takes one limit
 * per registration and the app registers it once, so this is the limit of every socket route: a
 * longer frame closes its socket with close code 1009. It is the relay socket's limit
 * (RELAY_MAX_PAYLOAD_BYTES), and the relay refuses to register under any other.
 */
export const SOCKET_MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * What a socket that is still open when the app closes is sent once every socket route's own
 * shutdown has run: close code 1001 (going away) and fixed words that name no value.
 */
export const SOCKET_GOING_AWAY = Object.freeze({ code: 1001, reason: 'server shutting down' });

/** What a socket route's own error handling receives for one error on one of its sockets. */
export interface SocketFailure {
  /**
   * The error's `code` when it is `WS_ERR_` followed by 1 to 60 capital letters or underscores,
   * such as the socket library's `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`, otherwise `unknown`: a code
   * with a digit, such as `WS_ERR_INVALID_UTF8`, is `unknown` (socketErrorTypeOf). The only part
   * of the error that may be logged; the error itself is not passed on.
   */
  readonly errorType: string;
  /** The socket. It is terminated as soon as the handling returns. */
  readonly socket: WebSocket;
  /** The upgrade request that opened the socket. */
  readonly request: FastifyRequest;
}

/** A socket route's own handling of an error on one of its sockets (see registerWebSocketServer). */
export type SocketErrorHandler = (failure: SocketFailure) => void;

/**
 * What the app's WebSocket registration offers its socket routes. Every instance of the app
 * reaches it as `fastify.socketRoutes` (see registerWebSocketServer).
 */
export interface SocketRoutes {
  /** The frame limit of every socket route, in bytes: SOCKET_MAX_PAYLOAD_BYTES. */
  readonly maxPayloadBytes: number;
  /**
   * Adds the shutdown of a socket route. When the app closes it runs once, after the shutdowns
   * added before it and before any other socket is closed. It runs synchronously and closes every
   * socket of its route; a throw is logged with a fixed line and the next shutdown still runs.
   */
  onShutdown(shutdown: () => void): void;
}

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * The app's WebSocket registration, on every instance of an app whose root ran
     * registerWebSocketServer; undefined on any other instance.
     */
    readonly socketRoutes?: SocketRoutes;
  }

  interface FastifyContextConfig {
    /**
     * A socket route's own handling of an error on one of its sockets, given in the route's
     * `config` (see registerWebSocketServer).
     */
    readonly onSocketError?: SocketErrorHandler;
  }
}

/**
 * The error's `code` when it is `WS_ERR_` followed by 1 to 60 capital letters or underscores, else
 * `unknown`. A code with a digit, such as the socket library's `WS_ERR_UNEXPECTED_RSV_1`,
 * `WS_ERR_UNEXPECTED_RSV_2_3` and `WS_ERR_INVALID_UTF8`, is therefore logged as `unknown`.
 */
function socketErrorTypeOf(error: unknown): string {
  const code: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && /^WS_ERR_[A-Z_]{1,60}$/.test(code) ? code : 'unknown';
}

/**
 * The first request hook of every route that serves no socket. An upgrade request is answered with
 * the plain not-found reply before anything is upgraded, and the socket plugin's response hook then
 * destroys its connection. Any other request goes on.
 */
const refuseUpgrade: onRequestHookHandler = (request, reply, done) => {
  if (!request.ws) {
    done();
    return;
  }
  void reply.code(404).send(NOT_FOUND_BODY);
};

/**
 * Registers the WebSocket plugin for the whole app. Call it once, on the root instance, after
 * `installRequestHandling` and before any plugin. The plugin adds one `upgrade` listener to the
 * server and routes every upgrade request through the app; its hooks, and the ones added here,
 * reach every route registered after this call. A second call, or a second registration of the
 * plugin anywhere in the app, is refused, so no upgrade is ever routed twice.
 *
 * What every socket route gets:
 * - Frame limit: a frame longer than SOCKET_MAX_PAYLOAD_BYTES closes its socket with 1009.
 * - Errors: a socket error, or a throw or rejection of the route's socket handler, goes to the
 *   route's own `config.onSocketError` when it has one, with the error's fixed type only
 *   (SocketFailure). A route without one, or whose handling throws, gets one warning line instead,
 *   `socket error` with `{ outcome: 'failed', errorType }` and nothing else. Either way the socket
 *   is then terminated.
 * - Shutdown: when the app closes, every shutdown added with `fastify.socketRoutes.onShutdown` runs
 *   first, in the order added; then every socket still open is closed with SOCKET_GOING_AWAY; then
 *   the WebSocket server is closed. The plugin removes its `upgrade` listener just before. This
 *   runs in a close hook of the root, and a root close hook runs before the close hooks of every
 *   plugin, so a socket route closes its sockets through `onShutdown`, never in a close hook of its
 *   own.
 *
 * An upgrade request that no socket route takes ends with an HTTP answer and a closed connection:
 * a path with no route gets the plain not-found reply, and so does a route that serves no socket,
 * before anything is upgraded. A socket route's own request hook may refuse first, as the relay's
 * signature check does. An upgrade whose URL fails before routing is answered, and its connection
 * closed, by the app's framework-error handler (buildApp).
 *
 * A socket route checks for this registration when it registers, and throws without it. The
 * relay socket (voice/twilio/relay) is one. In outline, with placeholder names:
 *
 *     const sockets = fastify.socketRoutes;
 *     if (sockets === undefined) throw new Error('This socket needs the app socket registration.');
 *     sockets.onShutdown(() => {
 *       for (const connection of [...connections]) connection.shutdown();
 *     });
 *     fastify.get(PATH, {
 *       websocket: true,
 *       onRequest: checkRequest, // may answer with an HTTP refusal before the upgrade
 *       config: {
 *         onSocketError: ({ errorType }) => {
 *           logger.warn({ outcome: 'failed', errorType }, 'example socket error');
 *         },
 *       },
 *     }, (socket, request) => { ... });
 */
export async function registerWebSocketServer(fastify: FastifyInstance): Promise<void> {
  // The plugin's first act is to add the `ws` request decoration, so a second registration in this
  // instance or any instance under it throws there, before it adds a listener.
  if (fastify.socketRoutes !== undefined || fastify.hasRequestDecorator('ws')) {
    throw new Error('The WebSocket plugin is registered once per app, on its root instance.');
  }
  const log = fastify.log;
  const shutdowns: (() => void)[] = [];

  /** Gives the failure to the route's own handling; false when it has none or that throws. */
  const handledByRoute = (failure: SocketFailure): boolean => {
    const own = failure.request.routeOptions.config.onSocketError;
    if (own === undefined) return false;
    try {
      own(failure);
      return true;
    } catch {
      return false;
    }
  };

  await fastify.register(websocket, {
    options: { maxPayload: SOCKET_MAX_PAYLOAD_BYTES },
    errorHandler: (error, socket, request) => {
      const failure: SocketFailure = { errorType: socketErrorTypeOf(error), socket, request };
      if (!handledByRoute(failure)) {
        log.warn({ outcome: 'failed', errorType: failure.errorType }, 'socket error');
      }
      socket.terminate();
    },
    preClose(done) {
      for (const shutdown of shutdowns) {
        try {
          shutdown();
        } catch (error) {
          log.error(
            { outcome: 'failed', errorType: socketErrorTypeOf(error) },
            'socket shutdown failed',
          );
        }
      }
      for (const client of this.websocketServer.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.close(SOCKET_GOING_AWAY.code, SOCKET_GOING_AWAY.reason);
        }
      }
      this.websocketServer.close();
      done();
    },
  });

  // A route that serves no socket refuses an upgrade request first, before its own request hooks.
  fastify.addHook('onRoute', (routeOptions) => {
    if (routeOptions.websocket === true || routeOptions.wsHandler !== undefined) return;
    const own = routeOptions.onRequest;
    const hooks = own === undefined ? [] : Array.isArray(own) ? own : [own];
    routeOptions.onRequest = [refuseUpgrade, ...hooks];
  });

  const routes: SocketRoutes = {
    maxPayloadBytes: SOCKET_MAX_PAYLOAD_BYTES,
    onShutdown(shutdown) {
      shutdowns.push(shutdown);
    },
  };
  fastify.decorate('socketRoutes', Object.freeze(routes));
}

/**
 * The app's handler for errors the framework raises before routing (createFrameworkErrorHandler).
 * No hook runs for such a request, so the security headers are added here. The WebSocket plugin
 * hands an upgrade request on before it reaches any route, so none of its hooks runs either; for
 * an upgrade request the connection is therefore destroyed here once the answer is written. Node
 * marks a request it hands to the `upgrade` listener with `upgrade: true`.
 */
function frameworkErrorHandlerFor(
  clock: Clock,
  headers: SecurityHeaders,
): (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => void {
  const answer = createFrameworkErrorHandler(clock);
  return (error, request, reply) => {
    reply.headers(headers);
    if (Reflect.get(request.raw, 'upgrade') === true) {
      const { socket } = request.raw;
      reply.raw.once('finish', () => {
        socket.destroy();
      });
    }
    answer(error, request, reply);
  };
}

/**
 * Which peers of a request are trusted to have written its X-Forwarded-For entry: the `count`
 * nearest ones, the connection itself first. For a request that came through all of them,
 * `request.ip` is then the address the farthest one saw, and whatever a client wrote in front of
 * it is not read. The peers are counted and not recognised: a client that reaches the server's
 * port without the proxies is taken for one, and the address it writes itself is `request.ip`. So
 * with a count above 0 the port must be reachable through the proxies alone. The framework is
 * given a function because it reads a plain number as trusting nobody.
 */
function trustNearestProxies(count: number): false | ((address: string, hop: number) => boolean) {
  return count === 0 ? false : (_address, hop) => hop < count;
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
  const headers = securityHeadersFor(config);
  let requestCount = 0;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    // The framework's request lines carry the raw URL, host and remote address; the app writes
    // its own request line instead (installRequestHandling).
    logController: new LogController({ disableRequestLogging: true }),
    // Errors raised before routing (a malformed URL) would otherwise be answered with a body that
    // echoes the URL, and without a request line; an upgrade request's connection would stay open.
    frameworkErrors: frameworkErrorHandlerFor(clock, headers),
    // The answers no hook of the security plugin reaches carry its headers too (http/security).
    http: { ServerResponse: responseClassWith(headers) },
    clientErrorHandler: clientErrorHandlerWith(headers),
    // Decides `request.ip`, which the lane limit counts by. It also makes the framework read
    // `request.host` and `request.protocol` from forwarded headers, so a check never uses those:
    // the origin rule reads the Host header itself, the signature check the public URL.
    trustProxy: trustNearestProxies(config.trustedProxyCount),
    genReqId: () => {
      requestCount += 1;
      return requestIdFor(requestCount);
    },
  });
  fastify.addHook('onClose', (_instance, done) => {
    scheduler.cancelAll();
    done();
  });
  // What every route shares is installed on the root instance, before the plugin list: a plugin is
  // encapsulated, so what it installs does not reach its siblings. The one exception is the
  // security plugin, first of the list: it runs in the root scope, so its hook reaches them all.
  installRequestHandling(fastify, clock);

  const context: PluginContext = Object.freeze({
    config,
    logger,
    clock,
    scheduler,
    random,
    webRoot,
    prepareModel: deps.prepareModel === true,
  });
  const entries = selectPlugins(config);
  try {
    // The app's one WebSocket registration, on the root before the plugin list, so that its hooks
    // reach every route and every socket route shares it.
    await registerWebSocketServer(fastify);
    // The composition root runs before the plugin list: it gives the voice plugin its wiring.
    composeApp(fastify, context);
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
  /** Prepares the language model before the first question (`AppDeps`). Default: false. */
  readonly prepareModel?: boolean;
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
      prepareModel: options.prepareModel,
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
