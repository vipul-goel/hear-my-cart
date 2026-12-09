/*
 * Test helpers of the lane endpoint tests: the whole app on a fake clock and scheduler, and a
 * server that registers the lane endpoint as the register plugin does, with the register's real
 * services and session store, so that a test can reach the store as the register socket will.
 * Nothing here is used by production code.
 */
import {
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  type EnvSource,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type InjectOptions,
  type LightMyRequestResponse,
} from 'fastify';

import { buildApp, type App } from '../../app.js';
import type { AppConfig } from '../../config/index.js';
import { createFrameworkErrorHandler, installRequestHandling } from '../../http/index.js';
import { createSessionStore } from '../../http/session/index.js';
import { START_MS, configFrom, cookieHeaderOf } from '../../http/session/test-support.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import {
  createRegisterServices,
  type CashierSession,
  type RegisterServices,
  type SessionStore,
  type SessionStoreDeps,
} from '../../services/index.js';
import { registerServicesOf } from '../index.js';
import { registerLaneRoutes } from './index.js';

/** Client addresses from the documentation range, so no real host is named. */
export const ADDRESS_A = '2001:db8::a';
export const ADDRESS_B = '2001:db8::b';

/** The origin and host of a page the local server serves. */
export const LOCAL_ORIGIN = 'http://localhost:3000';
export const LOCAL_HOST = 'localhost:3000';
/** The public origin of the production configuration, and the host its proxy passes on. */
export const PUBLIC_ORIGIN = 'https://example.com';
export const PUBLIC_HOST = 'example.com';

/**
 * A seeded random source whose lane numbers a test can choose. A lane request draws its number with
 * `nextInt(9000)`; such a draw takes the next queued value, or the fixed one, before the seeded
 * source. Every other draw comes from the seeded source.
 */
export interface ScriptedRandom extends RandomSource {
  /** Queues values (0 to 8999) for the next lane number draws: `Lane 1000` plus the value. */
  queueLanes(...values: number[]): void;
  /** Makes every later lane number draw give this value; null stops it. */
  fixLane(value: number | null): void;
  /** How many lane numbers were drawn. */
  laneDraws(): number;
  /** How many values were drawn in all. */
  draws(): number;
}

const LANE_NUMBER_BOUND = 9000;

export function scriptedRandom(seed: number): ScriptedRandom {
  const inner = createSeededRandom(seed);
  const queued: number[] = [];
  let fixed: number | null = null;
  let laneDraws = 0;
  let draws = 0;
  return {
    nextUint32: () => {
      draws += 1;
      return inner.nextUint32();
    },
    nextInt: (maxExclusive) => {
      draws += 1;
      if (maxExclusive !== LANE_NUMBER_BOUND) return inner.nextInt(maxExclusive);
      laneDraws += 1;
      return queued.shift() ?? fixed ?? inner.nextInt(maxExclusive);
    },
    queueLanes: (...values) => {
      queued.push(...values);
    },
    fixLane: (value) => {
      fixed = value;
    },
    laneDraws: () => laneDraws,
    draws: () => draws,
  };
}

const open: { close(): Promise<unknown> }[] = [];

/** Closes every app and server a test started. A test file calls this in `afterEach`. */
export async function closeAll(): Promise<void> {
  await Promise.all(open.splice(0).map((instance) => instance.close()));
}

export interface StartOptions {
  /** The configuration source. Default: empty, which is local mode. */
  readonly env?: EnvSource;
  readonly random?: RandomSource;
}

export interface StartedApp {
  readonly app: App;
  readonly fastify: FastifyInstance;
  readonly config: AppConfig;
  readonly services: RegisterServices;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
}

/** The whole app, as the entry point builds it, on a fake clock and scheduler. */
export async function startApp(options: StartOptions = {}): Promise<StartedApp> {
  const config = configFrom(options.env ?? {});
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const app = await buildApp({
    config,
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock: scheduler,
    scheduler,
    random: options.random ?? createSeededRandom(7),
    webRoot: null,
  });
  open.push(app);
  const services = registerServicesOf(app.fastify);
  return { app, fastify: app.fastify, config, services, scheduler, capture };
}

export interface LaneServerOptions extends StartOptions {
  /** Builds the session store; the default is the real one. */
  readonly sessions?: (deps: SessionStoreDeps) => SessionStore;
  /** Runs on the root instance before the lane endpoint is registered. */
  readonly beforeRoutes?: (fastify: FastifyInstance) => void;
}

export interface LaneServer {
  readonly fastify: FastifyInstance;
  readonly config: AppConfig;
  readonly services: RegisterServices;
  readonly sessions: SessionStore;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
}

/**
 * A server with the app's request handling and the lane endpoint alone, registered in its own
 * scope with the register's real services and session store, as the register plugin registers it.
 */
export async function startLaneServer(options: LaneServerOptions = {}): Promise<LaneServer> {
  const config = configFrom(options.env ?? {});
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const random = options.random ?? createSeededRandom(7);
  const shared = { config, logger, clock: scheduler, scheduler, random };

  // As the app does: the framework sees the app logger as its base logger type.
  const loggerInstance: FastifyBaseLogger = logger;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    frameworkErrors: createFrameworkErrorHandler(scheduler),
  });
  open.push(fastify);
  installRequestHandling(fastify, scheduler);
  options.beforeRoutes?.(fastify);

  const services = createRegisterServices({ ...shared, faults: null });
  const sessionDeps: SessionStoreDeps = {
    ...shared,
    bus: services.bus,
    closeLane: services.closeLane,
  };
  const sessions = (options.sessions ?? createSessionStore)(sessionDeps);
  await fastify.register(registerLaneRoutes, { ...shared, webRoot: null, services, sessions });
  await fastify.ready();
  return { fastify, config, services, sessions, scheduler, capture };
}

export interface LaneRequest {
  /** The `Origin` header; null sends none. Default: the local origin. */
  readonly origin?: string | null;
  /** The `Host` header. Default: the local host. */
  readonly host?: string;
  /** The `Content-Type` header; null sends none. Default: `application/json`. */
  readonly contentType?: string | null;
  /** The body; null sends none. Default: `{}`. */
  readonly body?: string | null;
  /** The client address. Default: ADDRESS_A. */
  readonly remoteAddress?: string;
  readonly method?: InjectOptions['method'];
  readonly url?: string;
  readonly cookie?: string;
}

/** Sends a lane request; by default an allowed `POST` of `{}` from the local origin. */
export function requestLane(
  fastify: FastifyInstance,
  request: LaneRequest = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { host: request.host ?? LOCAL_HOST };
  const origin = request.origin === undefined ? LOCAL_ORIGIN : request.origin;
  if (origin !== null) headers['origin'] = origin;
  const contentType = request.contentType === undefined ? 'application/json' : request.contentType;
  if (contentType !== null) headers['content-type'] = contentType;
  if (request.cookie !== undefined) headers['cookie'] = request.cookie;
  const body = request.body === undefined ? '{}' : request.body;
  return fastify.inject({
    method: request.method ?? 'POST',
    url: request.url ?? DEMO_LANES_PATH,
    headers,
    remoteAddress: request.remoteAddress ?? ADDRESS_A,
    ...(body === null ? {} : { payload: body }),
  });
}

/** A lane request from the production configuration's public origin. */
export function requestPublicLane(
  fastify: FastifyInstance,
  request: LaneRequest = {},
): Promise<LightMyRequestResponse> {
  return requestLane(fastify, { origin: PUBLIC_ORIGIN, host: PUBLIC_HOST, ...request });
}

/** Every `Set-Cookie` header of a reply. */
export function setCookiesOf(response: LightMyRequestResponse): string[] {
  const header = response.headers['set-cookie'];
  if (header === undefined) return [];
  return Array.isArray(header) ? header : [header];
}

/** The one `Set-Cookie` header of a reply. */
export function setCookieOf(response: LightMyRequestResponse): string {
  const [first, ...rest] = setCookiesOf(response);
  if (first === undefined || rest.length > 0) throw new Error('expected exactly one cookie');
  return first;
}

/** The lane a 201 reply opened. */
export function laneOf(response: LightMyRequestResponse): LaneLabel {
  if (response.statusCode !== 201) throw new Error(`expected 201, got ${response.statusCode}`);
  return CreateLaneResponseSchema.parse(response.json()).lane;
}

/** The `Cookie` header that sends back a reply's session cookie. */
export function cookieOf(response: LightMyRequestResponse): string {
  return cookieHeaderOf(setCookieOf(response));
}

/** The live session a reply's cookie reaches. */
export function sessionOf(server: LaneServer, response: LightMyRequestResponse): CashierSession {
  const session = server.sessions.authenticate(cookieOf(response));
  if (session === null) throw new Error('expected a live session');
  return session;
}
