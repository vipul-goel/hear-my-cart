/*
 * Helpers of the register socket tests: the whole app, as the entry point builds it, on a fake
 * clock and scheduler and listening on an ephemeral loopback port; lanes opened through the lane
 * endpoint; cards and faults set through the test seam; and socket clients that keep every frame
 * they receive, parsed with the protocol's schema. Every value no log line may hold (cookies,
 * session IDs, lane labels, origins, hosts, action IDs and pairing codes) is noted as it is made,
 * and `finish`, which a test file calls after each test, checks every captured line against them.
 * Nothing here is used by production code.
 */
import { Buffer } from 'node:buffer';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http';

import {
  ActionIdSchema,
  CallHandleSchema,
  GenerationSchema,
  REGISTER_EVENTS_PATH,
  RequestIdSchema,
  RequestStatusSchema,
  ServerEventSchema,
  VersionSchema,
  type ActionId,
  type Basket,
  type CommandResult,
  type LaneLabel,
  type Line,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import { ok } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { expect, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { z } from 'zod';

import { registerWebSocketServer } from '../../app.js';
import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
  testSeamUrl,
} from '../../dev/inject/index.js';
import { installRequestHandling } from '../../http/index.js';
import { createSessionStore } from '../../http/session/index.js';
import {
  START_MS,
  configFrom,
  cookieHeaderOf,
  countingRandom,
  partsOf,
  type CountingRandom,
} from '../../http/session/test-support.js';
import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../logging/index.js';
import { createRegisterServices } from '../../services/index.js';
import {
  PUBLIC_ORIGIN,
  closeAll,
  laneOf,
  requestLane,
  requestPublicLane,
  setCookieOf,
  startApp,
  type StartOptions,
  type StartedApp,
} from '../http/test-support.js';
import type { RegisterRouteOptions } from '../types.js';

/** How long a test waits for one condition on the real sockets before it fails. */
export const WAIT_MS = 3_000;

/** The request ID a `sync` receipt names. No lane ever has a request with this ID. */
export const SYNC_REQUEST_ID = 'sync-receipt';

/** Waits until `check` stops throwing, and returns what it returned. Never sleeps for a fixed time. */
export function until<T>(check: () => T): Promise<T> {
  return vi.waitFor(check, { timeout: WAIT_MS, interval: 2 });
}

/*
 * What `finish` checks
 */

/** Values no log line may hold, noted as the tests make them. */
const secrets = new Set<string>();
/** Every log capture of an app or server started in this test. */
const captures: LineCapture[] = [];
/** Every client opened in this test. */
const clients: SocketClient[] = [];
/** Bare servers started in this test. */
const bareServers: FastifyInstance[] = [];
/** Frames that did not parse as server events, as received. */
const unparsed: string[] = [];

/** Notes a value no log line may hold. */
export function noteSecret(value: string): void {
  secrets.add(value);
}

/**
 * Checks the frames one socket received: on each socket, every `Delta` starts at the revision of
 * the basket frame before it, a `Snapshot` or a `Delta` of the same basket generation.
 */
export function expectRevisionChain(frames: readonly ServerEvent[]): void {
  let shown: { basketId: string; generation: number; revision: number } | null = null;
  for (const frame of frames) {
    if (frame.type === 'Snapshot') {
      const { id, generation, revision } = frame.basket;
      shown = { basketId: id, generation, revision };
    } else if (frame.type === 'Delta') {
      expect(shown).not.toBeNull();
      expect({
        basketId: frame.basketId,
        generation: frame.generation,
        fromRevision: frame.fromRevision,
      }).toEqual({
        basketId: shown?.basketId,
        generation: shown?.generation,
        fromRevision: shown?.revision,
      });
      shown = { basketId: frame.basketId, generation: frame.generation, revision: frame.revision };
    }
  }
}

/**
 * Fails when a captured line holds a noted value or, by the digits oracle of the app's other log
 * tests, a run of four digits. A noted value of digits alone (a pairing code) is searched only
 * outside the logger's own time, whose milliseconds can hold any digits by chance; every other value
 * is searched in the raw lines. Each line must come back the same after parsing and writing again,
 * so that no value is lost before the search.
 */
export function expectQuietLines(capture: LineCapture, noted: readonly string[]): void {
  const text = capture.lines.join('');
  capture.lines.forEach((line, index) => {
    const unchanged = JSON.stringify(JSON.parse(line)) === line.replace(/\r?\n$/, '');
    expect(unchanged, `log line ${index} is not the same after parsing and writing again`).toBe(
      true,
    );
  });
  const withoutTime = capture.textWithoutTime();
  const leaked = noted.filter((secret) =>
    (/^\d+$/.test(secret) ? withoutTime : text).includes(secret),
  );
  expect(leaked).toEqual([]);
  expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
}

/**
 * Closes every app, server and client the test started, then checks: every frame any client
 * received parsed as a server event, every socket's deltas follow on from the frame before, and no
 * captured line holds a noted value or a run of four digits (a pairing code included). A test file
 * calls this after each test.
 */
export async function finish(): Promise<void> {
  const opened = clients.splice(0);
  const noted = [...secrets];
  secrets.clear();
  try {
    await closeAll();
    await Promise.all(bareServers.splice(0).map((fastify) => fastify.close()));
  } finally {
    for (const client of opened) client.ws.terminate();
  }
  for (const capture of captures.splice(0)) expectQuietLines(capture, noted);
  expect(unparsed.splice(0)).toEqual([]);
  for (const client of opened) expectRevisionChain(client.frames);
}

/*
 * The app
 */

export interface RegisterWorld extends StartedApp {
  readonly port: number;
  /** The origin of a page this app serves, as a browser sends it. */
  readonly origin: string;
  /** The `Host` header a socket client sends: the loopback address and the port. */
  readonly host: string;
}

/**
 * The whole app, as the entry point builds it, on a fake clock and scheduler (`startApp` of the
 * lane endpoint tests), listening on an ephemeral loopback port. A local app's page origin is the
 * loopback origin of that port; a production app's is its public origin.
 */
export async function startWorld(options: StartOptions = {}): Promise<RegisterWorld> {
  const started = await startApp(options);
  captures.push(started.capture);
  const { port } = await started.app.listen({ host: '127.0.0.1', port: 0 });
  const host = `127.0.0.1:${String(port)}`;
  const origin = started.config.mode === 'production' ? PUBLIC_ORIGIN : `http://${host}`;
  noteSecret(origin);
  noteSecret(host);
  return { ...started, port, origin, host };
}

/** Lets pending promise callbacks run, then moves the app's fake clock on by `ms`. */
export function advance(world: RegisterWorld, ms: number): Promise<void> {
  return world.scheduler.advanceByAsync(ms);
}

export interface OpenedLane {
  readonly lane: LaneLabel;
  /** The `Cookie` header that carries the lane's session. */
  readonly cookie: string;
}

/** Opens a lane through the lane endpoint, from the app's page origin. */
export async function openLane(world: RegisterWorld): Promise<OpenedLane> {
  const response =
    world.config.mode === 'production'
      ? await requestPublicLane(world.fastify)
      : await requestLane(world.fastify);
  const lane = laneOf(response);
  const setCookie = setCookieOf(response);
  const cookie = cookieHeaderOf(setCookie);
  const { id, mac } = partsOf(setCookie);
  for (const secret of [lane, cookie, id, mac]) noteSecret(secret);
  return { lane, cookie };
}

/** The lane's current basket, as the store holds it. */
export function basketOf(world: RegisterWorld, lane: LaneLabel): Basket {
  const current = world.services.store.current(lane);
  if (current === null) throw new Error('expected an open lane');
  return current.basket;
}

/** The active line of an item on the lane's current basket. */
export function lineOf(world: RegisterWorld, lane: LaneLabel, sku: string): Line {
  const line = basketOf(world, lane).lines.find((each) => each.sku === sku && each.quantity > 0);
  if (line === undefined) throw new Error(`expected an active ${sku} line`);
  return line;
}

/*
 * The test seam and the voice side
 */

const CreatedSchema = z.strictObject({
  requestId: RequestIdSchema,
  generation: GenerationSchema,
  requestVersion: VersionSchema,
  status: RequestStatusSchema,
});
export type Created = z.infer<typeof CreatedSchema>;

/** Creates a confirmed request, and so a card, on the lane's current basket through the test seam. */
export async function seamRequest(
  world: RegisterWorld,
  lane: LaneLabel,
  body: object,
): Promise<Created> {
  const response = await world.fastify.inject({
    method: 'POST',
    url: testSeamUrl(TEST_SEAM_REQUESTS_PATH, lane),
    payload: body,
  });
  if (response.statusCode !== 201) {
    throw new Error(`the seam refused the request with ${String(response.statusCode)}`);
  }
  return CreatedSchema.parse(response.json());
}

/** Sets one of the lane's faults through the test seam. */
export async function seamFault(
  world: RegisterWorld,
  kind: 'commit' | 'receipt',
  lane: LaneLabel,
  fault: object,
): Promise<void> {
  const path = kind === 'commit' ? TEST_SEAM_COMMIT_FAULT_PATH : TEST_SEAM_RECEIPT_FAULT_PATH;
  const response = await world.fastify.inject({
    method: 'PUT',
    url: testSeamUrl(path, lane),
    payload: fault,
  });
  if (response.statusCode !== 204) {
    throw new Error(`the seam refused the fault with ${String(response.statusCode)}`);
  }
}

/** A caller enters the lane's code and confirms the store and lane, as the voice side does. */
export function confirmCaller(world: RegisterWorld, code: string): void {
  const call = CallHandleSchema.parse('call-one');
  expect(world.services.pairing.enterCode(call, code, null)).toEqual(ok(null));
  expect(world.services.pairing.shopperConfirm(call)).toEqual(ok(null));
}

/*
 * Socket clients
 */

export interface Closed {
  readonly code: number;
  readonly reason: string;
}

/** A command as a test writes it: its type and fields, without the action ID the client adds. */
export type Draft = { readonly type: string } & Readonly<Record<string, unknown>>;

export interface SocketClient {
  readonly ws: WebSocket;
  /** Every frame received, parsed, in order. */
  readonly frames: readonly ServerEvent[];
  /** Every frame received, as its text, in order. */
  readonly texts: readonly string[];
  /** The close the socket got; null while it is open. */
  closed(): Closed | null;
  /** Sends a command with a new action ID, and returns the ID. */
  send(draft: Draft): ActionId;
  /** Sends a command with the action ID given. */
  sendAs(actionId: ActionId, draft: Draft): void;
  /** Sends a text frame as given. */
  sendText(text: string): void;
  /** Sends a binary frame. */
  sendBinary(data: Buffer): void;
  /** The result of every Ack for the action ID, in order. */
  acksFor(actionId: ActionId): CommandResult[];
  /** Waits for the first Ack of the action ID, and returns its result. */
  ack(actionId: ActionId): Promise<CommandResult>;
  /** Sends a command with a new action ID and waits for its Ack. */
  run(draft: Draft): Promise<CommandResult>;
  /**
   * Waits until every frame the server sent before this call has arrived: sends a receipt for a
   * request no lane has, which changes nothing and restarts no idle period, and waits for its Ack.
   * The receipt has a new action ID unless one is given.
   */
  sync(actionId?: ActionId): Promise<void>;
  /** The frames of one type, in order. */
  ofType<T extends ServerEvent['type']>(type: T): Extract<ServerEvent, { readonly type: T }>[];
  /** Waits until the socket has closed, and returns its close. */
  closing(): Promise<Closed>;
}

/** A new action ID, noted as a value no log line may hold. */
export function newActionId(): ActionId {
  const actionId = ActionIdSchema.parse(`a${randomUUID().replaceAll('-', '')}`);
  noteSecret(actionId);
  return actionId;
}

function textOfData(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** Keeps every frame a socket receives, parsed, and its close. */
function watch(ws: WebSocket): SocketClient {
  const frames: ServerEvent[] = [];
  const texts: string[] = [];
  let closed: Closed | null = null;

  ws.on('message', (data: RawData, isBinary: boolean) => {
    const text = textOfData(data);
    texts.push(text);
    if (isBinary) {
      unparsed.push(`binary: ${text}`);
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      unparsed.push(text);
      return;
    }
    const parsed = ServerEventSchema.safeParse(value);
    if (parsed.success) frames.push(parsed.data);
    else unparsed.push(text);
  });
  ws.on('close', (code: number, reason: Buffer) => {
    closed = { code, reason: reason.toString('utf8') };
  });
  // A socket the server terminates may report an error before it closes.
  ws.on('error', () => undefined);

  const acksFor = (actionId: ActionId): CommandResult[] =>
    frames.flatMap((frame) =>
      frame.type === 'Ack' && frame.actionId === actionId ? [frame.result] : [],
    );
  const sendAs = (actionId: ActionId, draft: Draft): void => {
    ws.send(JSON.stringify({ ...draft, actionId }));
  };
  const send = (draft: Draft): ActionId => {
    const actionId = newActionId();
    sendAs(actionId, draft);
    return actionId;
  };
  const ack = (actionId: ActionId): Promise<CommandResult> =>
    until(() => {
      const [first] = acksFor(actionId);
      if (first === undefined) throw new Error('no Ack yet');
      return first;
    });

  return {
    ws,
    frames,
    texts,
    closed: () => closed,
    send,
    sendAs,
    sendText: (text) => {
      ws.send(text);
    },
    sendBinary: (data) => {
      ws.send(data, { binary: true });
    },
    acksFor,
    ack,
    run: (draft) => ack(send(draft)),
    async sync(actionId = newActionId()) {
      sendAs(actionId, {
        type: 'CardRendered',
        generation: 1,
        requestId: SYNC_REQUEST_ID,
        requestVersion: 1,
      });
      await ack(actionId);
    },
    ofType: <T extends ServerEvent['type']>(type: T) =>
      frames.filter(
        (frame): frame is Extract<ServerEvent, { readonly type: T }> => frame.type === type,
      ),
    closing: () =>
      until(() => {
        if (closed === null) throw new Error('not closed yet');
        return closed;
      }),
  };
}

export interface ConnectOptions {
  /** The `Cookie` header; null sends none. */
  readonly cookie: string | null;
  /** The `Origin` header. Default: the app's page origin. */
  readonly origin?: string;
  /** More request headers, such as `host`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The path, with any query. Default: the register socket's path. */
  readonly path?: string;
}

/** Opens a register socket to the app, and resolves once the upgrade has been accepted. */
export async function connect(
  world: RegisterWorld,
  options: ConnectOptions,
): Promise<SocketClient> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== null) headers['cookie'] = options.cookie;
  const ws = new WebSocket(`ws://${world.host}${options.path ?? REGISTER_EVENTS_PATH}`, {
    origin: options.origin ?? world.origin,
    headers,
  });
  const upgrade: { failure: Error | null } = { failure: null };
  ws.once('error', (error: Error) => {
    upgrade.failure = error;
  });
  const client = watch(ws);
  clients.push(client);
  await until(() => {
    if (upgrade.failure === null && ws.readyState === WebSocket.CONNECTING) {
      throw new Error('the upgrade has not been answered');
    }
  });
  if (upgrade.failure !== null) throw upgrade.failure;
  return client;
}

/** Opens a register socket with a session's cookie, and waits for its first two frames. */
export async function connectLane(world: RegisterWorld, lane: OpenedLane): Promise<SocketClient> {
  const client = await connect(world, { cookie: lane.cookie });
  await until(() => {
    expect(client.frames.length).toBeGreaterThanOrEqual(2);
  });
  return client;
}

/** What came back for an upgrade request sent without a socket library. */
export interface UpgradeAttempt {
  readonly upgraded: boolean;
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/**
 * Sends one WebSocket upgrade request with the headers given (and a `Host` header for the app's
 * loopback address unless they name one), and resolves with the answer. An accepted upgrade's
 * socket is destroyed at once.
 */
export function attemptUpgrade(
  world: RegisterWorld,
  headers: OutgoingHttpHeaders,
  path: string = REGISTER_EVENTS_PATH,
): Promise<UpgradeAttempt> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port: world.port,
      path,
      method: 'GET',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({
        upgraded: true,
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: '',
      });
    });
    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      response.on('end', () => {
        resolve({
          upgraded: false,
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/*
 * A bare server, for the registration alone
 */

export interface BareServer {
  readonly fastify: FastifyInstance;
  /** What the register plugin passes the socket: real services and a real session store. */
  readonly options: RegisterRouteOptions;
  readonly random: CountingRandom;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
}

/**
 * A server with the app's request handling and, when asked, the app's one WebSocket registration
 * on its root, with the register's services and session store built as the register plugin builds
 * them. Nothing is registered for the register socket yet.
 */
export async function startBareServer(withSocketRoutes: boolean): Promise<BareServer> {
  const config = configFrom({});
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  captures.push(capture);
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const random = countingRandom(7);
  const shared = { config, logger, clock: scheduler, scheduler, random };

  // As the app does: the framework sees the app logger as its base logger type.
  const loggerInstance: FastifyBaseLogger = logger;
  const fastify = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
  });
  bareServers.push(fastify);
  installRequestHandling(fastify, scheduler);
  if (withSocketRoutes) await registerWebSocketServer(fastify);

  const services = createRegisterServices({ ...shared, faults: null });
  const sessions = createSessionStore({
    ...shared,
    bus: services.bus,
    closeLane: services.closeLane,
  });
  return {
    fastify,
    options: { ...shared, webRoot: null, services, sessions },
    random,
    scheduler,
    capture,
  };
}
