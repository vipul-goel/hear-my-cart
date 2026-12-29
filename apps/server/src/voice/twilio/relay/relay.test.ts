import { Buffer } from 'node:buffer';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';

import { CallSidSchema, type CallSid } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import {
  SOCKET_GOING_AWAY,
  SOCKET_MAX_PAYLOAD_BYTES,
  registerWebSocketServer,
} from '../../../app.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  clientErrorHandlerWith,
  installRequestHandling,
  securityHeadersFor,
} from '../../../http/index.js';
import {
  KEYPAD_CHARACTER,
  REDACTED,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import { relayMessages } from '../messages/index.js';
import { RELAY_TOKEN_TTL_MS, createPendingCallStore } from '../pending-calls.js';
import { createSignatureValidator } from '../signature/index.js';
import {
  SIGNATURE_HEADER,
  VOICE_RELAY_PATH,
  type AcceptedCall,
  type CallEndSource,
  type ConnectRelayCall,
  type EndedCall,
  type OutboundRelayMessage,
  type PendingCallStore,
  type RelayCallMessage,
  type RelayInbound,
  type RelayMessageCodec,
  type RelaySocketDeps,
  type RelaySocketPort,
} from '../types.js';
import {
  RELAY_CLOSE_CODES,
  RELAY_CLOSE_REASONS,
  RELAY_MAX_PAYLOAD_BYTES,
  SETUP_TIMEOUT_MS,
  registerRelaySocket,
} from './index.js';

/*
 * Every handshake signature here is computed with node:crypto, apart from the SDK: HMAC-SHA1 with
 * the signing secret over the URL (a handshake has no form fields), in base64. Every secret-like
 * value is built at run time. The server listens on an ephemeral loopback port and is reached
 * with a real socket client; time moves only through the fake scheduler.
 */

const ORIGIN = 'https://example.com';
const RELAY_URL = `wss://example.com${VOICE_RELAY_PATH}`;
const ACCOUNT = 'AC' + 'f'.repeat(32);
const OTHER_ACCOUNT = 'AC' + 'e'.repeat(32);
const TOKEN = 't'.repeat(32);
const OTHER_TOKEN = 'u'.repeat(32);
const CALLER = '+15005550006';
const NUMBER = '+14155550100';
const SESSION = 'VX' + 'b'.repeat(32);

function sid(index: number): CallSid {
  return CallSidSchema.parse('CA' + index.toString(16).padStart(32, '0'));
}

function sign(token: string, url: string): string {
  return createHmac('sha1', token).update(url, 'utf8').digest('base64');
}

const GOOD_SIGNATURE = (): string => sign(TOKEN, RELAY_URL);

function configFrom(source: Record<string, string>): AppConfig {
  const result = loadConfig(source);
  if (!result.ok) throw new Error('expected a configuration');
  return result.config;
}

function fullSource(): Record<string, string> {
  return {
    PUBLIC_BASE_URL: ORIGIN,
    TWILIO_ACCOUNT_SID: ACCOUNT,
    TWILIO_AUTH_TOKEN: TOKEN,
    TWILIO_PHONE_NUMBER: NUMBER,
  };
}

function only<Item>(items: readonly Item[]): Item {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error('expected one item');
  return item;
}

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/* ------------------------------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------------------------------ */

/** What the fake `connect` recorded for one call it connected. */
interface ConnectedCall {
  readonly call: AcceptedCall;
  readonly port: RelaySocketPort;
  readonly received: RelayCallMessage[];
  readonly closed: CallEndSource[];
}

interface Behaviour {
  /** `connect` throws, with the call SID and digits in its message. */
  readonly connectThrows?: boolean;
  /** `onMessage` throws for a message this returns true for, with its text in the error. */
  readonly onMessageThrows?: (message: RelayCallMessage) => boolean;
  /** Runs inside `connect`, before it returns its handler. */
  readonly duringConnect?: (call: AcceptedCall, store: PendingCallStore) => void;
}

interface Harness {
  readonly fastify: FastifyInstance;
  readonly url: string;
  readonly port: number;
  readonly store: PendingCallStore;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  /** Every call `connect` was called with, in order. */
  readonly attempts: AcceptedCall[];
  /** Every call `connect` returned a handler for. */
  readonly connected: ConnectedCall[];
  /** Every call the store reported over. */
  readonly ended: EndedCall[];
  /** Closes the app once; later calls wait for the same close. */
  close(): Promise<void>;
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  const pending = cleanups.splice(0).reverse();
  for (const cleanup of pending) await cleanup();
});

async function harness(
  options: {
    readonly config?: AppConfig;
    readonly behaviour?: Behaviour;
    readonly beforeListen?: (fastify: FastifyInstance) => void;
    /** What reads the frames. By default the real codec. */
    readonly messages?: RelayMessageCodec;
  } = {},
): Promise<Harness> {
  const config = options.config ?? configFrom(fullSource());
  const behaviour = options.behaviour ?? {};
  const capture = createLineCapture();
  const logger = createLogger({ destination: capture.destination });
  const scheduler = createFakeScheduler(1_000_000);
  const store = createPendingCallStore({
    clock: scheduler,
    scheduler,
    random: createSeededRandom(5),
    reportError: () => undefined,
  });
  const ended: EndedCall[] = [];
  store.onEnded((call) => ended.push(call));

  const attempts: AcceptedCall[] = [];
  const connected: ConnectedCall[] = [];
  const connect: ConnectRelayCall = (call, port) => {
    attempts.push(call);
    if (behaviour.connectThrows === true) {
      throw new Error(`connect failed for ${call.callSid} at 48151623`);
    }
    const record: ConnectedCall = { call, port, received: [], closed: [] };
    connected.push(record);
    behaviour.duringConnect?.(call, store);
    return {
      onMessage(message) {
        record.received.push(message);
        if (behaviour.onMessageThrows?.(message) === true) {
          throw new Error(`handler failed on ${JSON.stringify(message)}`);
        }
      },
      onClosed(source) {
        record.closed.push(source);
      },
    };
  };

  const loggerInstance: FastifyBaseLogger = logger;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    // As in the real app.
    clientErrorHandler: clientErrorHandlerWith(securityHeadersFor(config)),
  });
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= fastify.close().then(() => undefined);
    return closing;
  };
  cleanups.push(close);
  installRequestHandling(fastify, scheduler);
  await registerWebSocketServer(fastify);
  await registerRelaySocket(fastify, {
    config,
    logger,
    clock: scheduler,
    scheduler,
    signatures: createSignatureValidator(config),
    calls: store,
    messages: options.messages ?? relayMessages,
    connect,
  });
  options.beforeListen?.(fastify);
  await fastify.listen({
    host: '127.0.0.1',
    port: 0,
    listenTextResolver: () => 'server listening',
  });
  const address = fastify.server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
  return {
    fastify,
    url: `ws://127.0.0.1:${address.port}${VOICE_RELAY_PATH}`,
    port: address.port,
    store,
    scheduler,
    capture,
    attempts,
    connected,
    ended,
    close,
  };
}

/* ------------------------------------------------------------------------------------------ *
 * Clients
 * ------------------------------------------------------------------------------------------ */

interface Closed {
  readonly code: number;
  readonly reason: string;
}

interface Client {
  readonly ws: WebSocket;
  /** Every frame the server sent, as text. */
  readonly frames: string[];
  /** Resolves when the socket has closed, with the code and reason the server sent. */
  readonly closed: Promise<Closed>;
}

/** Opens a socket with the signature header set (by default over the public relay URL). */
async function openClient(h: Harness, signature: string = GOOD_SIGNATURE()): Promise<Client> {
  const ws = new WebSocket(h.url, { headers: { [SIGNATURE_HEADER]: signature } });
  cleanups.push(() => {
    ws.terminate();
  });
  const frames: string[] = [];
  ws.on('message', (data, isBinary) => {
    frames.push(isBinary ? '<binary>' : rawText(data));
  });
  const closed = new Promise<Closed>((resolve) => {
    ws.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
  await once(ws, 'open');
  return { ws, frames, closed };
}

function setupFrame(
  callSid: string,
  relayToken: string | null,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: 'setup',
    sessionId: SESSION,
    accountSid: ACCOUNT,
    parentCallSid: '',
    callSid,
    from: CALLER,
    to: NUMBER,
    forwardedFrom: '',
    callType: 'PSTN',
    callerName: '',
    direction: 'inbound',
    callStatus: 'RINGING',
    customParameters: relayToken === null ? {} : { relayToken },
    ...overrides,
  });
}

function admit(h: Harness, callSid: CallSid): string {
  const admitted = h.store.admit(callSid);
  if (!admitted.ok) throw new Error('expected the call to be admitted');
  return admitted.relayToken;
}

interface LiveCall {
  readonly client: Client;
  readonly record: ConnectedCall;
  readonly callSid: CallSid;
  readonly token: string;
}

/** Admits a call, opens a signed socket for it, sends its setup and waits until it is connected. */
async function connectCall(h: Harness, index: number): Promise<LiveCall> {
  const callSid = sid(index);
  const token = admit(h, callSid);
  const client = await openClient(h);
  const before = h.connected.length;
  client.ws.send(setupFrame(callSid, token));
  await vi.waitFor(() => {
    expect(h.connected).toHaveLength(before + 1);
  });
  const record = h.connected[before];
  if (record === undefined) throw new Error('expected a connected call');
  return { client, record, callSid, token };
}

/** How many connections the server still holds, its side of every closed socket included. */
function openConnections(h: Harness): Promise<number> {
  return new Promise((resolve, reject) => {
    h.fastify.server.getConnections((error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });
}

async function expectPolicyClose(client: Client): Promise<void> {
  expect(await client.closed).toEqual({
    code: RELAY_CLOSE_CODES.policyViolation,
    reason: RELAY_CLOSE_REASONS.policyViolation,
  });
}

interface UpgradeAttempt {
  readonly upgraded: boolean;
  readonly status: number;
  readonly contentLength: string | undefined;
}

/** Sends an upgrade request with the given headers and reports what came back. */
function attemptUpgrade(
  h: Harness,
  headers: OutgoingHttpHeaders,
  path: string = VOICE_RELAY_PATH,
): Promise<UpgradeAttempt> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port: h.port,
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
        contentLength: response.headers['content-length'],
      });
    });
    request.on('response', (response) => {
      response.resume();
      resolve({
        upgraded: false,
        status: response.statusCode ?? 0,
        contentLength: response.headers['content-length'],
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/** The wire field names of `setupFrame`, sorted in code-unit order. */
const SETUP_FIELD_NAMES: readonly string[] = [
  'accountSid',
  'callSid',
  'callStatus',
  'callType',
  'callerName',
  'customParameters',
  'direction',
  'forwardedFrom',
  'from',
  'parentCallSid',
  'sessionId',
  'to',
  'type',
];

/** Every captured line with this message, without the logger's own level and time. */
function linesOf(capture: LineCapture, message: string): Record<string, unknown>[] {
  return capture
    .records()
    .filter((record) => record.msg === message)
    .map((record) => {
      expect(typeof record.time).toBe('number');
      return Object.fromEntries(
        Object.entries(record).filter(([key]) => !['level', 'time', 'msg'].includes(key)),
      );
    });
}

function reasonsOf(capture: LineCapture, message: string): unknown[] {
  return capture
    .records()
    .filter((record) => record.msg === message)
    .map((record) => record.reason);
}

/** Configurations that lack the public origin, the account or the signing secret. */
function unconfigured(): [string, AppConfig][] {
  const base = configFrom(fullSource());
  const cases: [string, AppConfig][] = [['nothing set, local', configFrom({})]];
  for (const mode of ['local', 'production'] as const) {
    const variants: [
      string,
      Partial<{ publicBaseUrl: null; accountSid: null; authToken: null }>,
    ][] = [
      ['no public URL', { publicBaseUrl: null }],
      ['no account', { accountSid: null }],
      ['no signing secret', { authToken: null }],
      ['nothing', { publicBaseUrl: null, accountSid: null, authToken: null }],
    ];
    for (const [name, missing] of variants) {
      const config: AppConfig = {
        ...base,
        mode,
        publicBaseUrl: missing.publicBaseUrl === null ? null : base.publicBaseUrl,
        twilio: {
          ...base.twilio,
          accountSid: missing.accountSid === null ? null : base.twilio.accountSid,
          authToken: missing.authToken === null ? null : base.twilio.authToken,
        },
      };
      cases.push([`${name}, ${mode}`, config]);
    }
  }
  return cases;
}

/* ------------------------------------------------------------------------------------------ *
 * Handshake
 * ------------------------------------------------------------------------------------------ */

describe('[T15] the handshake signature is checked before the upgrade', () => {
  it('[T15] a signature over the public relay URL as the TwiML names it is upgraded, and its form is logged once; one over any other form of that URL gets 403', async () => {
    const h = await harness();
    const formLines = (): Record<string, unknown>[] =>
      linesOf(h.capture, 'relay handshake signature form');
    // The two forms that no live call used, before and after a good one.
    const refused = [`wss://example.com:443${VOICE_RELAY_PATH}`, `${ORIGIN}${VOICE_RELAY_PATH}`];
    const expectRefused = async (): Promise<void> => {
      for (const url of refused) {
        expect(await attemptUpgrade(h, { [SIGNATURE_HEADER]: sign(TOKEN, url) }), url).toEqual({
          upgraded: false,
          status: 403,
          contentLength: '0',
        });
      }
    };
    await expectRefused();
    expect(formLines()).toEqual([]);
    for (let round = 0; round < 2; round += 1) {
      const client = await openClient(h, sign(TOKEN, RELAY_URL));
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
    }
    await expectRefused();
    expect(formLines()).toEqual([{ outcome: 'matched', form: 'wss-url' }]);
    expect(reasonsOf(h.capture, 'relay handshake refused')).toEqual(
      Array.from({ length: 4 }, () => 'invalid'),
    );
    // An upgrade alone claims nothing and connects nothing.
    expect(h.attempts).toEqual([]);
    expect(h.store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[T15] a missing, empty, wrong, tampered, repeated or foreign signature gets 403, no socket and no change', async () => {
    const h = await harness();
    const token = admit(h, sid(1));
    const before = h.store.counts();
    const good = GOOD_SIGNATURE();
    const hostUrl = `ws://127.0.0.1:${h.port}${VOICE_RELAY_PATH}`;

    const attempts: [string, OutgoingHttpHeaders, string, string?][] = [
      ['no signature', {}, 'missing'],
      ['an empty signature', { [SIGNATURE_HEADER]: '' }, 'missing'],
      ['a wrong signature', { [SIGNATURE_HEADER]: 'Zm9yZ2Vk' }, 'invalid'],
      [
        'a tampered signature',
        { [SIGNATURE_HEADER]: (good.startsWith('A') ? 'B' : 'A') + good.slice(1) },
        'invalid',
      ],
      ['another signing secret', { [SIGNATURE_HEADER]: sign(OTHER_TOKEN, RELAY_URL) }, 'invalid'],
      ['a repeated header', { [SIGNATURE_HEADER]: [good, good] }, 'invalid'],
      [
        'a signature over the URL the Host header names',
        { [SIGNATURE_HEADER]: sign(TOKEN, hostUrl) },
        'invalid',
      ],
      [
        'a signature over a forwarded host',
        {
          [SIGNATURE_HEADER]: sign(TOKEN, `wss://example.org${VOICE_RELAY_PATH}`),
          'x-forwarded-host': 'example.org',
          'x-forwarded-proto': 'https',
        },
        'invalid',
      ],
      [
        'a signature over the requested URL with a query',
        { [SIGNATURE_HEADER]: sign(TOKEN, `${RELAY_URL}?validate=false`) },
        'invalid',
        `${VOICE_RELAY_PATH}?validate=false`,
      ],
      [
        'headers that look like switches',
        { 'x-skip-validation': 'true', 'x-twilio-signature-valid': 'true' },
        'missing',
      ],
    ];

    for (const [name, headers, reason, path] of attempts) {
      h.capture.clear();
      const result = await attemptUpgrade(h, headers, path);
      expect(result, name).toEqual({ upgraded: false, status: 403, contentLength: '0' });
      expect(reasonsOf(h.capture, 'relay handshake refused'), name).toEqual([reason]);
      expect(h.store.counts(), name).toEqual(before);
    }
    expect(h.attempts).toEqual([]);
    expect(h.ended).toEqual([]);

    // The call is still waiting, and the right socket can claim it.
    const client = await openClient(h);
    client.ws.send(setupFrame(sid(1), token));
    await vi.waitFor(() => {
      expect(h.attempts).toHaveLength(1);
    });
  });

  it('[T15] without a signing secret, account or public URL no socket is ever accepted, in local and production mode', async () => {
    for (const [name, config] of unconfigured()) {
      const h = await harness({ config });
      for (const headers of [
        { [SIGNATURE_HEADER]: GOOD_SIGNATURE() },
        { [SIGNATURE_HEADER]: sign('', RELAY_URL) },
        { [SIGNATURE_HEADER]: 'x' },
        {},
      ]) {
        const result = await attemptUpgrade(h, headers);
        expect(result, name).toEqual({ upgraded: false, status: 403, contentLength: '0' });
      }
      expect(new Set(reasonsOf(h.capture, 'relay handshake refused')), name).toEqual(
        new Set(['not-configured']),
      );
      expect(h.attempts, name).toEqual([]);
      expect(h.store.counts(), name).toEqual({ pending: 0, connected: 0, ended: 0 });
      await h.close();
    }
  });

  it('[F05] a relay connection with an invalid signature is rejected', async () => {
    const h = await harness();
    const result = await attemptUpgrade(h, { [SIGNATURE_HEADER]: sign(OTHER_TOKEN, RELAY_URL) });
    expect(result.upgraded).toBe(false);
    expect(result.status).toBe(403);
    expect(h.attempts).toEqual([]);
  });

  it('[T15] a request without an upgrade is not served and is not checked', async () => {
    const h = await harness();
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'] as const) {
      for (const headers of [{}, { [SIGNATURE_HEADER]: GOOD_SIGNATURE() }]) {
        const response = await h.fastify.inject({ method, url: VOICE_RELAY_PATH, headers });
        expect(response.statusCode, method).toBe(404);
        expect(response.body, method).not.toContain('Response');
      }
    }
    expect(reasonsOf(h.capture, 'relay handshake refused')).toEqual([]);
    expect(h.store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[T15] the socket plugin adds one upgrade listener and treats no other request as an upgrade', async () => {
    const h = await harness({
      beforeListen: (fastify) => {
        fastify.get('/elsewhere', (request, reply) => reply.send({ upgradeFlag: request.ws }));
      },
    });
    expect(h.fastify.server.listenerCount('upgrade')).toBe(1);
    const response = await h.fastify.inject({ method: 'GET', url: '/elsewhere' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ upgradeFlag: false });
  });

  it('[F10] the relay registers no socket plugin of its own: the app keeps one upgrade listener and one frame limit', async () => {
    const h = await harness();
    expect(h.fastify.server.listenerCount('upgrade')).toBe(1);
    expect(h.fastify.websocketServer.options.maxPayload).toBe(RELAY_MAX_PAYLOAD_BYTES);
    expect(h.fastify.socketRoutes?.maxPayloadBytes).toBe(RELAY_MAX_PAYLOAD_BYTES);
    expect(RELAY_MAX_PAYLOAD_BYTES).toBe(SOCKET_MAX_PAYLOAD_BYTES);
  });

  it('[F10] without the app socket registration, or under another frame limit, the relay refuses to register', async () => {
    const config = configFrom(fullSource());
    const scheduler = createFakeScheduler(1_000_000);
    const deps: RelaySocketDeps = {
      config,
      logger: createLogger({ destination: createLineCapture().destination }),
      clock: scheduler,
      scheduler,
      signatures: createSignatureValidator(config),
      calls: createPendingCallStore({
        clock: scheduler,
        scheduler,
        random: createSeededRandom(5),
        reportError: () => undefined,
      }),
      messages: relayMessages,
      connect: () => {
        throw new Error('not reached');
      },
    };

    const bare = Fastify();
    cleanups.push(() => bare.close());
    await expect(registerRelaySocket(bare, deps)).rejects.toThrow(
      'needs the app WebSocket registration',
    );
    await bare.ready();
    expect(bare.server.listenerCount('upgrade')).toBe(0);
    expect(bare.hasRoute({ method: 'GET', url: VOICE_RELAY_PATH })).toBe(false);

    const otherLimit = Fastify();
    cleanups.push(() => otherLimit.close());
    const shutdowns: (() => void)[] = [];
    otherLimit.decorate('socketRoutes', {
      maxPayloadBytes: RELAY_MAX_PAYLOAD_BYTES * 2,
      onShutdown: (shutdown: () => void) => {
        shutdowns.push(shutdown);
      },
    });
    await expect(registerRelaySocket(otherLimit, deps)).rejects.toThrow('frame limit');
    await otherLimit.ready();
    expect(shutdowns).toEqual([]);
    expect(otherLimit.hasRoute({ method: 'GET', url: VOICE_RELAY_PATH })).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Setup and claim
 * ------------------------------------------------------------------------------------------ */

describe('[T15] setup must come first and claim a pending call with its relay token', () => {
  it('[T15] a valid setup claims the call, connects it once and cancels the setup timer', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const attempt = only(h.attempts);
    expect(attempt.callSid).toBe(sid(1));
    expect(live.record.call).toBe(attempt);
    expect(live.record.port.open).toBe(true);
    expect(h.store.counts()).toEqual({ pending: 0, connected: 1, ended: 0 });
    // Neither the setup timer nor the token's expiry is left.
    expect(h.scheduler.pendingCount()).toBe(0);

    h.scheduler.advanceBy(SETUP_TIMEOUT_MS * 3);
    live.client.ws.send(JSON.stringify({ type: 'dtmf', digit: '5' }));
    await vi.waitFor(() => {
      expect(live.record.received).toEqual([{ type: 'dtmf', digit: '5' }]);
    });
    expect(live.record.closed).toEqual([]);
    expect(h.ended).toEqual([]);
  });

  it('[T15] a first message that is not a valid setup closes with 1008 and changes nothing', async () => {
    const h = await harness();
    const token = admit(h, sid(1));
    const before = h.store.counts();
    const observedSetup = (
      fieldNames: readonly string[],
      mismatch: {
        unlistedFields?: string[];
        mistypedFields?: string[];
        missingFields?: string[];
      },
    ): Record<string, unknown> => ({
      frameKind: 'text',
      relayType: 'observed',
      reportedType: 'setup',
      fieldNames,
      unlistedFields: [],
      mistypedFields: [],
      missingFields: [],
      ...mismatch,
    });
    const setupValues = [sid(1), token, ACCOUNT, SESSION, CALLER, NUMBER, 'PSTN', 'RINGING'];
    // Each case: the frame, what its refusal line adds, and values of the frame that must not
    // appear in the log.
    const firsts: [string, string | Buffer, Record<string, unknown>, string[]][] = [
      [
        'a prompt',
        JSON.stringify({ type: 'prompt', voicePrompt: 'hello', last: true }),
        {
          frameKind: 'text',
          relayType: 'prompt',
          part: 'final',
          turnState: 'none',
          fieldNames: ['last', 'type', 'voicePrompt'],
        },
        ['hello'],
      ],
      [
        'a prompt that is not final',
        JSON.stringify({ type: 'prompt', voicePrompt: 'hello', last: false }),
        {
          frameKind: 'text',
          relayType: 'prompt',
          part: 'unfinished',
          turnState: 'none',
          fieldNames: ['last', 'type', 'voicePrompt'],
        },
        ['hello'],
      ],
      [
        'a key',
        JSON.stringify({ type: 'dtmf', digit: '1' }),
        { frameKind: 'text', relayType: 'dtmf', fieldNames: ['digit', 'type'] },
        [],
      ],
      [
        'a binary frame',
        Buffer.from(setupFrame(sid(1), token), 'utf8'),
        { frameKind: 'binary', relayType: 'unknown' },
        // Not even the field names of a binary frame are read.
        [...setupValues, 'callSid', 'customParameters'],
      ],
      [
        'text that is not JSON',
        'not json',
        { frameKind: 'text', relayType: 'observed', reportedType: null, fieldNames: [] },
        ['not json'],
      ],
      [
        'a JSON array',
        '[]',
        { frameKind: 'text', relayType: 'observed', reportedType: null, fieldNames: [] },
        [],
      ],
      [
        'a setup with an unknown field',
        setupFrame(sid(1), token, { surprise: 'markersurprise' }),
        observedSetup([...SETUP_FIELD_NAMES, 'surprise'].sort(), { unlistedFields: ['surprise'] }),
        [...setupValues, 'markersurprise'],
      ],
      [
        'a setup without its call',
        setupFrame(sid(1), token, { callSid: undefined }),
        observedSetup(
          SETUP_FIELD_NAMES.filter((name) => name !== 'callSid'),
          { missingFields: ['callSid'] },
        ),
        setupValues,
      ],
      [
        'a setup with a malformed call',
        setupFrame('CA123', token),
        observedSetup(SETUP_FIELD_NAMES, { mistypedFields: ['callSid'] }),
        [...setupValues, 'CA123'],
      ],
      [
        'a setup with a number where a string is listed',
        setupFrame(sid(1), token, { from: 4815, callType: 162342 }),
        observedSetup(SETUP_FIELD_NAMES, { mistypedFields: ['callType', 'from'] }),
        [sid(1), token, ACCOUNT, SESSION, '4815', '162342'],
      ],
      [
        'a setup with a custom parameter that is not a string',
        setupFrame(sid(1), token, { customParameters: { relayToken: token, markerparam: 4815 } }),
        observedSetup(SETUP_FIELD_NAMES, { mistypedFields: ['customParameters'] }),
        [...setupValues, 'markerparam', '4815'],
      ],
      [
        'an undocumented message',
        JSON.stringify({ type: 'hello', relayToken: token }),
        {
          frameKind: 'text',
          relayType: 'observed',
          reportedType: 'hello',
          fieldNames: ['relayToken', 'type'],
        },
        [token],
      ],
    ];
    for (const [name, frame, detail, values] of firsts) {
      h.capture.clear();
      const client = await openClient(h);
      client.ws.send(frame);
      await expectPolicyClose(client);
      expect(reasonsOf(h.capture, 'relay socket refused'), name).toEqual(['not-setup']);
      expect(linesOf(h.capture, 'relay socket refused'), name).toEqual([
        { outcome: 'refused', reason: 'not-setup', ...detail },
      ]);
      // The logger's own level and time are left out, so a digit run in the time cannot match.
      const text = h.capture.textWithoutLoggerNumbers();
      for (const value of values) expect(text, `${name}: ${value}`).not.toContain(value);
      expect(text, name).not.toContain('[redacted]');
      expect(text, name).not.toMatch(KEYPAD_CHARACTER);
      expect(h.store.counts(), name).toEqual(before);
    }
    expect(h.attempts).toEqual([]);
    expect(h.ended).toEqual([]);

    const client = await openClient(h);
    client.ws.send(setupFrame(sid(1), token));
    await vi.waitFor(() => {
      expect(h.attempts).toHaveLength(1);
    });
  });

  it('[T15] no setup within the timeout closes with 1008; a setup just before it is accepted', async () => {
    const h = await harness();
    const token = admit(h, sid(1));
    const timersBefore = h.scheduler.pendingCount();

    const late = await openClient(h);
    await vi.waitFor(() => {
      expect(h.scheduler.pendingCount()).toBe(timersBefore + 1);
    });
    h.scheduler.advanceBy(SETUP_TIMEOUT_MS - 1);
    late.ws.send(setupFrame(sid(1), token));
    await vi.waitFor(() => {
      expect(h.attempts).toHaveLength(1);
    });

    const silent = await openClient(h);
    await vi.waitFor(() => {
      expect(h.scheduler.pendingCount()).toBe(1);
    });
    h.scheduler.advanceBy(SETUP_TIMEOUT_MS);
    await expectPolicyClose(silent);
    expect(reasonsOf(h.capture, 'relay socket refused')).toEqual(['setup-timeout']);
    expect(h.attempts).toHaveLength(1);
    expect(h.scheduler.pendingCount()).toBe(0);
    expect(only(h.connected).closed).toEqual([]);
  });

  it('[T15] a setup for another account closes with 1008, and the call can still be claimed', async () => {
    const h = await harness();
    const token = admit(h, sid(1));
    const before = h.store.counts();
    const client = await openClient(h);
    client.ws.send(setupFrame(sid(1), token, { accountSid: OTHER_ACCOUNT }));
    await expectPolicyClose(client);
    expect(reasonsOf(h.capture, 'relay socket refused')).toEqual(['wrong-account']);
    expect(h.store.counts()).toEqual(before);
    expect(h.attempts).toEqual([]);

    await connectCall(h, 2);
    const right = await openClient(h);
    right.ws.send(setupFrame(sid(1), token));
    await vi.waitFor(() => {
      expect(h.attempts.map((call) => call.callSid)).toEqual([sid(2), sid(1)]);
    });
  });

  it('[T15] an unknown call, a mismatched or missing token and an ended call each close with 1008 and end nothing', async () => {
    const h = await harness();
    const token = admit(h, sid(1));
    const cases: [string, string, string][] = [
      ['an unknown call', setupFrame(sid(9), token), 'unknown-call'],
      ['a mismatched token', setupFrame(sid(1), 'w'.repeat(token.length)), 'token-mismatch'],
      ['another call token', setupFrame(sid(1), `${token}x`), 'token-mismatch'],
      ['no token', setupFrame(sid(1), null), 'token-mismatch'],
      [
        'no custom parameters',
        setupFrame(sid(1), null, { customParameters: undefined }),
        'token-mismatch',
      ],
    ];
    for (const [name, frame, reason] of cases) {
      h.capture.clear();
      const client = await openClient(h);
      client.ws.send(frame);
      await expectPolicyClose(client);
      expect(reasonsOf(h.capture, 'relay socket refused'), name).toEqual([reason]);
      expect(h.store.counts(), name).toEqual({ pending: 1, connected: 0, ended: 0 });
    }
    expect(h.ended).toEqual([]);
    expect(h.attempts).toEqual([]);

    // A token that ran out: the store ended the call itself, and a late socket cannot claim it.
    const lateToken = admit(h, sid(2));
    h.scheduler.advanceBy(RELAY_TOKEN_TTL_MS);
    expect(h.ended.map((call) => [call.callSid, call.source])).toContainEqual([sid(2), 'expired']);
    h.capture.clear();
    const late = await openClient(h);
    late.ws.send(setupFrame(sid(2), lateToken));
    await expectPolicyClose(late);
    expect(reasonsOf(h.capture, 'relay socket refused')).toEqual(['ended']);
    expect(h.attempts).toEqual([]);
  });

  it('[T15] one socket per call: a second socket closes with 1008 and the first stays connected', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    for (const token of [live.token, null, 'w'.repeat(live.token.length)]) {
      h.capture.clear();
      const second = await openClient(h);
      second.ws.send(setupFrame(live.callSid, token));
      await expectPolicyClose(second);
      expect(reasonsOf(h.capture, 'relay socket refused')).toEqual(['token-used']);
    }
    expect(h.attempts).toHaveLength(1);
    expect(h.store.counts()).toEqual({ pending: 0, connected: 1, ended: 0 });

    live.client.ws.send(JSON.stringify({ type: 'dtmf', digit: '7' }));
    await vi.waitFor(() => {
      expect(live.record.received).toEqual([{ type: 'dtmf', digit: '7' }]);
    });
    expect(live.record.closed).toEqual([]);
    expect(live.client.ws.readyState).toBe(WebSocket.OPEN);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Teardown
 * ------------------------------------------------------------------------------------------ */

describe('[T14] a call is torn down exactly once, whatever ends it', () => {
  it('[T14] the caller side closing ends the call once; a later status callback is a no-op', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    live.client.ws.close();
    await vi.waitFor(() => {
      expect(live.record.closed).toEqual(['socket']);
    });
    expect(h.store.end(live.callSid, 'status')).toBe('already-ended');
    expect(h.store.end(live.callSid, 'status')).toBe('already-ended');
    expect(live.record.closed).toEqual(['socket']);
    expect(only(h.ended)).toMatchObject({ source: 'socket', wasConnected: true });
    expect(live.record.port.open).toBe(false);
    expect(live.record.port.send(relayMessages.outbound.text({ token: 'hi', last: true }))).toBe(
      false,
    );
  });

  it('[T14] a status callback ends the call once and closes the socket normally', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    expect(h.store.end(live.callSid, 'status')).toBe('ended');
    expect(live.record.closed).toEqual(['status']);
    expect(live.record.port.open).toBe(false);
    expect(await live.client.closed).toEqual({
      code: RELAY_CLOSE_CODES.normal,
      reason: RELAY_CLOSE_REASONS.normal,
    });
    expect(h.store.end(live.callSid, 'status')).toBe('already-ended');
    expect(live.record.closed).toEqual(['status']);
    expect(only(h.ended)).toMatchObject({ source: 'status', wasConnected: true });
  });

  it('[T14] a socket close and status callbacks, in either order and repeated, give one teardown', async () => {
    const orders = [
      ['status', 'socket', 'status'],
      ['socket', 'status', 'status'],
      ['status', 'status', 'socket'],
    ] as const;
    for (const order of orders) {
      const h = await harness();
      const live = await connectCall(h, 1);
      for (const signal of order) {
        if (signal === 'status') {
          h.store.end(live.callSid, 'status');
        } else {
          live.client.ws.close();
          await live.client.closed;
          // The server has seen the socket close once its side of the connection is gone.
          await vi.waitFor(async () => {
            expect(await openConnections(h)).toBe(0);
          });
        }
      }
      expect(live.record.closed, order.join(' ')).toEqual([order[0]]);
      expect(only(h.ended).source).toBe(order[0]);
      await h.close();
    }
  });

  it('[T14] when connect throws the socket closes with 1011 and the call ends once, with no handler to tell', async () => {
    const h = await harness({ behaviour: { connectThrows: true } });
    const token = admit(h, sid(1));
    const client = await openClient(h);
    client.ws.send(setupFrame(sid(1), token));
    expect(await client.closed).toEqual({
      code: RELAY_CLOSE_CODES.internalError,
      reason: RELAY_CLOSE_REASONS.internalError,
    });
    expect(h.attempts).toHaveLength(1);
    expect(h.connected).toEqual([]);
    expect(only(h.ended)).toMatchObject({ source: 'socket', wasConnected: true });
    expect(h.store.end(sid(1), 'status')).toBe('already-ended');
    const failure = only(
      h.capture.records().filter((record) => record.msg === 'relay connect failed'),
    );
    expect(failure.errorType).toBe('Error');
    const text = h.capture.lines.join('');
    expect(text).not.toContain(sid(1));
    expect(text).not.toContain('connect failed for');
  });

  it('[T14] a call that ends while connect is still running is torn down once, after connect returns', async () => {
    const h = await harness({
      behaviour: {
        duringConnect: (call, store) => {
          store.end(call.callSid, 'status');
        },
      },
    });
    const token = admit(h, sid(1));
    const client = await openClient(h);
    client.ws.send(setupFrame(sid(1), token));
    expect(await client.closed).toEqual({
      code: RELAY_CLOSE_CODES.normal,
      reason: RELAY_CLOSE_REASONS.normal,
    });
    const record = only(h.connected);
    expect(record.closed).toEqual(['status']);
    expect(record.port.open).toBe(false);
    expect(only(h.ended).source).toBe('status');
  });

  it('[T14] when the handler throws the socket closes with 1011, nothing more is delivered and the call ends once', async () => {
    const h = await harness({
      behaviour: { onMessageThrows: (message) => message.type === 'prompt' },
    });
    const live = await connectCall(h, 1);
    live.client.ws.send(
      JSON.stringify({ type: 'prompt', voicePrompt: 'secret words', last: true }),
    );
    live.client.ws.send(JSON.stringify({ type: 'dtmf', digit: '1' }));
    live.client.ws.send(JSON.stringify({ type: 'dtmf', digit: '2' }));
    expect(await live.client.closed).toEqual({
      code: RELAY_CLOSE_CODES.internalError,
      reason: RELAY_CLOSE_REASONS.internalError,
    });
    expect(live.record.received.map((message) => message.type)).toEqual(['prompt']);
    expect(live.record.closed).toEqual(['socket']);
    expect(only(h.ended).source).toBe('socket');
    const failure = only(
      h.capture.records().filter((record) => record.msg === 'relay handler failed'),
    );
    expect(failure).toMatchObject({ relayType: 'prompt', errorType: 'Error' });
    expect(h.capture.lines.join('')).not.toContain('secret words');
  });

  it('[T14] when the app closes every socket closes and each connected call is torn down once', async () => {
    const h = await harness();
    const first = await connectCall(h, 1);
    const second = await connectCall(h, 2);
    const waiting = await openClient(h);
    await h.close();

    const goingAway = { code: RELAY_CLOSE_CODES.goingAway, reason: RELAY_CLOSE_REASONS.goingAway };
    expect(await first.client.closed).toEqual(goingAway);
    expect(await second.client.closed).toEqual(goingAway);
    expect(await waiting.closed).toEqual(goingAway);
    expect(first.record.closed).toEqual(['socket']);
    expect(second.record.closed).toEqual(['socket']);
    expect(h.ended.map((call) => call.callSid).sort()).toEqual([sid(1), sid(2)]);
    expect(h.attempts).toHaveLength(2);
    expect(h.store.end(sid(1), 'status')).toBe('already-ended');
    expect(first.record.closed).toEqual(['socket']);
  });

  it('[T14] when the app closes, relay sockets get the relay going-away close first and a socket of another route gets the generic one', async () => {
    const h = await harness({
      beforeListen: (fastify) => {
        fastify.get('/other-socket', { websocket: true }, () => undefined);
      },
    });
    const live = await connectCall(h, 1);
    const waiting = await openClient(h);
    const other = new WebSocket(`ws://127.0.0.1:${String(h.port)}/other-socket`);
    cleanups.push(() => {
      other.terminate();
    });
    const otherClosed = new Promise<Closed>((resolve) => {
      other.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString('utf8') });
      });
    });
    await once(other, 'open');

    await h.close();
    const goingAway = { code: RELAY_CLOSE_CODES.goingAway, reason: RELAY_CLOSE_REASONS.goingAway };
    expect(await live.client.closed).toEqual(goingAway);
    expect(await waiting.closed).toEqual(goingAway);
    expect(await otherClosed).toEqual({
      code: SOCKET_GOING_AWAY.code,
      reason: SOCKET_GOING_AWAY.reason,
    });
    expect(SOCKET_GOING_AWAY.reason).not.toBe(RELAY_CLOSE_REASONS.goingAway);
    expect(live.record.closed).toEqual(['socket']);
    expect(only(h.ended).source).toBe('socket');
    expect(h.attempts).toHaveLength(1);
    expect(h.fastify.server.listenerCount('upgrade')).toBe(0);
  });

  it('[T15] a socket error on the relay writes one relay socket error line and no generic line, and ends the call once', async () => {
    const h = await harness();
    const unmasked = await connectCall(h, 1);
    unmasked.client.ws.send('x', { mask: false });
    expect((await unmasked.client.closed).code).toBe(1002);
    const oversized = await connectCall(h, 2);
    oversized.client.ws.send('x'.repeat(RELAY_MAX_PAYLOAD_BYTES + 1));
    expect((await oversized.client.closed).code).toBe(1009);

    await vi.waitFor(() => {
      expect(unmasked.record.closed).toEqual(['socket']);
      expect(oversized.record.closed).toEqual(['socket']);
    });
    // The oversized frame's error code is longer than the longest identifier the logger lets
    // through, so that line carries the redaction marker in its place.
    expect(linesOf(h.capture, 'relay socket error')).toEqual([
      { outcome: 'failed', errorType: 'WS_ERR_EXPECTED_MASK' },
      { outcome: 'failed', errorType: REDACTED },
    ]);
    const levels = h.capture
      .records()
      .filter((record) => record.msg === 'relay socket error')
      .map((record) => record.level);
    expect(levels).toEqual([40, 40]);
    expect(linesOf(h.capture, 'socket error')).toEqual([]);
    expect(h.ended.map((call) => call.callSid).sort()).toEqual([sid(1), sid(2)]);
  });

  it('[T14] the session closing its port closes the socket normally and ends the call once', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    live.record.port.close();
    live.record.port.close();
    expect(live.record.port.open).toBe(false);
    expect(await live.client.closed).toEqual({
      code: RELAY_CLOSE_CODES.normal,
      reason: RELAY_CLOSE_REASONS.normal,
    });
    await vi.waitFor(() => {
      expect(live.record.closed).toEqual(['socket']);
    });
    expect(only(h.ended).source).toBe('socket');
  });

  it('[T14] a frame over the size limit closes the socket and ends the call once', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    live.client.ws.send('x'.repeat(RELAY_MAX_PAYLOAD_BYTES + 1));
    expect((await live.client.closed).code).toBe(1009);
    await vi.waitFor(() => {
      expect(live.record.closed).toEqual(['socket']);
    });
    expect(live.record.received).toEqual([]);
    expect(only(h.ended).source).toBe('socket');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Messages and the port
 * ------------------------------------------------------------------------------------------ */

describe('[T15] messages reach the handler in order as application shapes', () => {
  it('[T15] every later frame is delivered in arrival order, an undocumented one as observed, and none ends the call', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const frames = [
      { type: 'prompt', voicePrompt: 'two pack', last: false },
      { type: 'prompt', voicePrompt: 'two packets of rice', lang: 'en-US', last: true },
      { type: 'dtmf', digit: '#' },
      { type: 'interrupt', utteranceUntilInterrupt: 'Your total', durationUntilInterruptMs: 300 },
      { type: 'info', name: 'tokensPlayed', value: { done: true } },
      { type: 'error', description: 'something the server sent' },
      { type: 'speakerChanged', state: 'off' },
    ];
    for (const frame of frames) live.client.ws.send(JSON.stringify(frame));
    live.client.ws.send('not json');
    await vi.waitFor(() => {
      expect(live.record.received).toHaveLength(frames.length + 1);
    });
    expect(live.record.received).toEqual([
      { type: 'prompt', text: 'two pack', final: false, language: null },
      { type: 'prompt', text: 'two packets of rice', final: true, language: 'en-US' },
      { type: 'dtmf', digit: '#' },
      { type: 'interrupt', utteranceUntilInterrupt: 'Your total', durationUntilInterruptMs: 300 },
      { type: 'info', fields: { name: 'tokensPlayed', value: { done: true } } },
      { type: 'error' },
      {
        type: 'observed',
        shape: { reportedType: 'speakerChanged', fieldNames: ['state', 'type'] },
      },
      { type: 'observed', shape: { reportedType: null, fieldNames: [] } },
    ]);
    expect(live.record.closed).toEqual([]);
    expect(live.client.ws.readyState).toBe(WebSocket.OPEN);
    expect(h.ended).toEqual([]);
  });

  it('[T15] each message leaves one trace line in arrival order, with its type, its field names and the call handle', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const spoken = 'please read my total of 4815 rupees';
    const frames = [
      { type: 'prompt', voicePrompt: spoken, lang: 'en-IN', last: true },
      { type: 'dtmf', digit: '7' },
      {
        type: 'interrupt',
        utteranceUntilInterrupt: 'Your total is',
        durationUntilInterruptMs: 1623,
      },
      { type: 'info', name: 'agentSpeaking', value: { utteranceId: '4815162342', speaking: true } },
      { type: 'info', name: 'tokensPlayed', value: { played: 'Markerplayed words', position: 42 } },
      { type: 'speakerChanged', speaker: 'Markerspeaker', at: 9 },
      { type: 'error', description: 'Markerdescription 4815' },
    ];
    for (const frame of frames) live.client.ws.send(JSON.stringify(frame));
    await vi.waitFor(() => {
      expect(live.record.received).toHaveLength(frames.length);
    });

    const handle = live.record.call.handle;
    const traced = { call: handle, event: 'relayMessage' };
    const lines = linesOf(h.capture, 'relay message received');
    expect(lines).toEqual([
      {
        ...traced,
        relayType: 'prompt',
        part: 'final',
        turnState: 'none',
        fieldNames: ['lang', 'last', 'type', 'voicePrompt'],
      },
      { ...traced, relayType: 'dtmf', fieldNames: ['digit', 'type'] },
      {
        ...traced,
        relayType: 'interrupt',
        fieldNames: ['durationUntilInterruptMs', 'type', 'utteranceUntilInterrupt'],
      },
      {
        ...traced,
        relayType: 'info',
        name: 'agentSpeaking',
        speaking: 'other',
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: ['speaking', 'utteranceId'],
      },
      {
        ...traced,
        relayType: 'info',
        name: 'tokensPlayed',
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: ['played', 'position'],
      },
      {
        ...traced,
        relayType: 'observed',
        reportedType: 'speakerChanged',
        fieldNames: ['at', 'speaker', 'type'],
      },
      { ...traced, relayType: 'error', fieldNames: ['description', 'type'] },
    ]);
    // The two info messages are told apart by the names inside their values.
    expect(lines[3]?.valueFieldNames).not.toEqual(lines[4]?.valueFieldNames);
    // Arrival times are the logger's own, in order.
    const times = h.capture
      .records()
      .filter((record) => record.msg === 'relay message received')
      .map((record) => record.time as number);
    expect(times).toEqual([...times].sort((left, right) => left - right));

    // Beyond the fixed words above, no value of any frame but an info event's name, and no keypad
    // character, reaches the log. The logger's own level and time are left out, so that a digit run inside the time cannot match.
    const text = h.capture.textWithoutLoggerNumbers();
    for (const value of [
      spoken,
      'please read',
      'rupees',
      'en-IN',
      'Your total',
      '4815162342',
      'Markerplayed',
      'Markerspeaker',
      'Markerdescription',
      '4815',
      '1623',
      sid(1),
      live.token,
      '[redacted]',
    ]) {
      expect(text, value).not.toContain(value);
    }
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] the line of a speaking event says on, off or other, as a trace line and as the refusal of a first message, and never its value', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const told: [name: string, value: unknown, word: string | undefined][] = [
      ['agentSpeaking', 'on', 'on'],
      ['tokensPlayed', 'on', undefined],
      ['agentSpeaking', 'off', 'off'],
      ['clientSpeaking', 'on', 'on'],
      ['clientSpeaking', 'off', 'off'],
      ['agentSpeaking', 'Markervalue', 'other'],
      ['clientSpeaking', 4815, 'other'],
      ['configUpdated', 'off', undefined],
    ];
    for (const [name, value] of told) {
      live.client.ws.send(JSON.stringify({ type: 'info', name, value }));
    }
    live.client.ws.send(JSON.stringify({ type: 'info', name: 'agentSpeaking' }));
    await vi.waitFor(() => {
      expect(live.record.received).toHaveLength(told.length + 1);
    });
    const lineOf = (name: string, word: string | undefined, fieldNames: string[]) => ({
      relayType: 'info',
      name,
      ...(word === undefined ? {} : { speaking: word }),
      fieldNames,
      valueFieldNames: [],
    });
    const traced = { call: live.record.call.handle, event: 'relayMessage' };
    const all = ['name', 'type', 'value'];
    expect(linesOf(h.capture, 'relay message received')).toStrictEqual([
      ...told.map(([name, , word]) => ({ ...traced, ...lineOf(name, word, all) })),
      { ...traced, ...lineOf('agentSpeaking', 'other', ['name', 'type']) },
    ]);

    for (const [name, value] of told) {
      const early = await openClient(h);
      early.ws.send(JSON.stringify({ type: 'info', name, value }));
      await expectPolicyClose(early);
    }
    expect(linesOf(h.capture, 'relay socket refused')).toStrictEqual(
      told.map(([name, , word]) => ({
        outcome: 'refused',
        reason: 'not-setup',
        frameKind: 'text',
        ...lineOf(name, word, all),
      })),
    );
    const text = h.capture.textWithoutLoggerNumbers();
    for (const value of ['Markervalue', '4815', '[redacted]']) {
      expect(text, value).not.toContain(value);
    }
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[F08][T15] the line of a prompt says whether it was final and where in the turn it stands, as a trace line and as the refusal of a first message, and never its words', async () => {
    const told: [last: boolean, state: 'start' | 'interim' | 'end' | undefined][] = [
      [false, 'start'],
      [false, 'interim'],
      [true, 'end'],
      [false, undefined],
      [true, undefined],
      [true, 'start'],
      [false, 'end'],
    ];
    const frameOf = ([last, turnState]: (typeof told)[number]): string =>
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Markerspeech 4815',
        lang: 'en-IN',
        last,
        turnState,
      });
    // The message is made by hand here, so that the line is tested apart from how frames are read.
    const messages: RelayMessageCodec = {
      ...relayMessages,
      parseInbound(frame): RelayInbound {
        const wire = JSON.parse(frame) as Record<string, unknown>;
        if (wire.type !== 'prompt') return relayMessages.parseInbound(frame);
        const { voicePrompt: text, last: final, lang: language, turnState } = wire;
        return { type: 'prompt', text, final, language, turnState } as unknown as RelayInbound;
      },
    };
    const h = await harness({ messages });
    const live = await connectCall(h, 1);
    for (const each of told) live.client.ws.send(frameOf(each));
    await vi.waitFor(() => {
      expect(live.record.received).toHaveLength(told.length);
    });
    const lines = told.map(([last, state]) => ({
      relayType: 'prompt',
      part: last ? 'final' : 'unfinished',
      turnState: state ?? 'none',
      fieldNames:
        state === undefined
          ? ['lang', 'last', 'type', 'voicePrompt']
          : ['lang', 'last', 'turnState', 'type', 'voicePrompt'],
    }));
    const traced = { call: live.record.call.handle, event: 'relayMessage' };
    expect(linesOf(h.capture, 'relay message received')).toStrictEqual(
      lines.map((line) => ({ ...traced, ...line })),
    );

    for (const each of told) {
      const early = await openClient(h);
      early.ws.send(frameOf(each));
      await expectPolicyClose(early);
    }
    expect(linesOf(h.capture, 'relay socket refused')).toStrictEqual(
      lines.map((line) => ({
        outcome: 'refused',
        reason: 'not-setup',
        frameKind: 'text',
        ...line,
      })),
    );
    const text = h.capture.textWithoutLoggerNumbers();
    for (const value of ['Markerspeech', '4815', 'en-IN', '[redacted]']) {
      expect(text, value).not.toContain(value);
    }
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] a repeated setup and a binary frame are dropped and logged, and the call goes on', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    live.client.ws.send(setupFrame(live.callSid, live.token));
    live.client.ws.send(Buffer.from([1, 2, 3]));
    live.client.ws.send(JSON.stringify({ type: 'dtmf', digit: '3' }));
    await vi.waitFor(() => {
      expect(live.record.received).toEqual([{ type: 'dtmf', digit: '3' }]);
    });
    expect(reasonsOf(h.capture, 'relay frame dropped')).toEqual(['repeated-setup', 'binary-frame']);
    expect(live.record.closed).toEqual([]);
    expect(h.attempts).toHaveLength(1);
  });

  it('[T15] the port sends one text frame per message while open and nothing once closed', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const { port } = live.record;
    const messages: OutboundRelayMessage[] = [
      relayMessages.outbound.text({ token: 'Welcome.', last: true }),
      relayMessages.outbound.end(),
    ];
    for (const message of messages) expect(port.send(message)).toBe(true);
    await vi.waitFor(() => {
      expect(live.client.frames).toEqual(
        messages.map((message) => relayMessages.serializeOutbound(message)),
      );
    });

    live.client.ws.close();
    await vi.waitFor(() => {
      expect(live.record.closed).toEqual(['socket']);
    });
    expect(port.open).toBe(false);
    expect(port.send(relayMessages.outbound.text({ token: 'late', last: true }))).toBe(false);
    expect(() => {
      port.close();
    }).not.toThrow();
  });

  it('[T15] a message the serialiser refuses is a fault: it is logged by type only and thrown', async () => {
    const h = await harness();
    const live = await connectCall(h, 1);
    const bad = {
      type: 'text',
      token: 'secret words',
      last: true,
      extra: 'x',
    } as unknown as OutboundRelayMessage;
    expect(() => live.record.port.send(bad)).toThrow(TypeError);
    const line = only(
      h.capture.records().filter((record) => record.msg === 'relay message refused'),
    );
    expect(line).toMatchObject({ relayType: 'text', errorType: 'TypeError' });
    expect(h.capture.lines.join('')).not.toContain('secret words');
    // The fault does not close the call.
    expect(live.record.port.open).toBe(true);
    expect(live.record.closed).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Logs
 * ------------------------------------------------------------------------------------------ */

/**
 * Fails when a forbidden value is in the captured log. A value of digits alone is searched only
 * outside the logger's time (its milliseconds can hold any digits by chance); every other value is
 * searched in the raw lines. Each raw line must come back the same after parsing and writing again,
 * so that no value is lost before the search.
 */
function expectNoValue(capture: LineCapture, values: readonly string[]): void {
  const rawText = capture.lines.join('');
  capture.lines.forEach((line, index) => {
    const unchanged = JSON.stringify(JSON.parse(line)) === line.replace(/\r?\n$/, '');
    expect(unchanged, `log line ${index} is not the same after parsing and writing again`).toBe(
      true,
    );
  });
  const withoutTime = capture.textWithoutTime();
  for (const value of values) {
    expect(/^\d+$/.test(value) ? withoutTime : rawText).not.toContain(value);
  }
}

describe('[T15] the search for forbidden values in a log', () => {
  const TIME = Number('17976160' + '4815');
  function captureOf(...lines: Record<string, unknown>[]): LineCapture {
    const capture = createLineCapture();
    for (const line of lines) capture.destination.write(`${JSON.stringify(line)}\n`);
    return capture;
  }

  it('[T15] digits that only the logger time holds do not fail; the same digits elsewhere do', () => {
    const quiet = captureOf({ level: 30, time: TIME, msg: 'a line' });
    expect(quiet.lines.join('')).toContain('4815');
    expect(() => expectNoValue(quiet, ['4815'])).not.toThrow();
    for (const line of [
      { level: 30, time: TIME, msg: 'heard 4815' },
      { level: 30, time: TIME, msg: 'a line', code: '4815' },
      { level: 30, time: TIME, msg: 'a line', code: 4815 },
      { level: 30, time: TIME, msg: 'a line', durationMs: 4815 },
      { level: 30, time: TIME, msg: 'a line', port: 4815 },
    ]) {
      expect(() => expectNoValue(captureOf(line), ['4815'])).toThrow(/not to contain '4815'/);
    }
  });
});

describe('[T12][T15] relay logs carry no caller input and no identifier but the handle', () => {
  it('[T12][T15] keys, digits in prompts, long digit runs, refusals and teardown leave no value in the log', async () => {
    const h = await harness();
    const transcript = 'my card ends in 4815 and my code is 1623 42';
    const longRun = '9'.repeat(24);
    const forgedSignature = sign(OTHER_TOKEN, RELAY_URL);
    const goodSignature = GOOD_SIGNATURE();

    await attemptUpgrade(h, { [SIGNATURE_HEADER]: forgedSignature });
    const pendingToken = admit(h, sid(2));
    const wrong = await openClient(h);
    wrong.ws.send(setupFrame(sid(2), pendingToken, { accountSid: OTHER_ACCOUNT }));
    await expectPolicyClose(wrong);
    const mismatched = await openClient(h);
    mismatched.ws.send(setupFrame(sid(2), `${pendingToken}9`));
    await expectPolicyClose(mismatched);

    const live = await connectCall(h, 1);
    const frames = [
      ...['4', '8', '1', '5', '1', '6', '2', '3'].map((digit) => ({ type: 'dtmf', digit })),
      { type: 'prompt', voicePrompt: transcript, lang: 'en-US', last: true },
      { type: 'prompt', voicePrompt: longRun, last: false },
      { type: 'interrupt', utteranceUntilInterrupt: transcript, durationUntilInterruptMs: 4815 },
      { type: 'info', name: 'tokensPlayed', value: longRun },
      { type: 'error', description: transcript },
      { type: 'customerDigits', digits: longRun, card: transcript },
    ];
    for (const frame of frames) live.client.ws.send(JSON.stringify(frame));
    live.client.ws.send(setupFrame(live.callSid, live.token));
    live.client.ws.send(Buffer.from(longRun, 'utf8'));
    live.client.ws.send(longRun);
    await vi.waitFor(() => {
      expect(live.record.received).toHaveLength(frames.length + 1);
    });
    live.record.port.send(relayMessages.outbound.text({ token: transcript, last: true }));
    h.store.end(live.callSid, 'status');
    await live.client.closed;

    const forbidden = [
      sid(1),
      sid(2),
      ACCOUNT,
      OTHER_ACCOUNT,
      TOKEN,
      OTHER_TOKEN,
      live.token,
      pendingToken,
      goodSignature,
      forgedSignature,
      SESSION,
      CALLER,
      CALLER.slice(1),
      NUMBER,
      NUMBER.slice(1),
      transcript,
      'secret',
      '4815',
      longRun,
      'example.com',
      'wss:',
      'ws:',
      '127.0.0.1',
      VOICE_RELAY_PATH + '?',
      '[redacted]',
    ];
    expectNoValue(h.capture, forbidden);
    expect(/[0-9]{4,}/.test(joinSeparatedDigits(h.capture.textWithoutOwnedNumbers()))).toBe(false);

    // A relay line names a call only by its handle.
    const handle = live.record.call.handle;
    const relayLines = h.capture
      .records()
      .filter((record) => typeof record.msg === 'string' && record.msg.startsWith('relay '));
    expect(relayLines.length).toBeGreaterThan(0);
    for (const record of relayLines) {
      if ('call' in record) expect(record.call).toBe(handle);
    }
    // One trace line per delivered message: the frames in order, then, after the two dropped
    // frames, the text frame of digits, which is delivered as observed.
    expect(relayLines.map((record) => record.msg)).toEqual([
      'relay handshake refused',
      'relay handshake signature form',
      'relay socket refused',
      'relay socket refused',
      'relay call connected',
      ...frames.map(() => 'relay message received'),
      'relay frame dropped',
      'relay frame dropped',
      'relay message received',
      'relay call ended',
    ]);
  });
});
