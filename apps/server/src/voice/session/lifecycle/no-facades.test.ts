import { connect } from 'node:net';

import type { EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createMockRelayCaller,
  type MockRelayCaller,
  type RelayCall,
} from '../../../../../../tests/support/mock-relay-caller/index.js';
import { registerWebSocketServer, requestIdFor } from '../../../app.js';
import { formatConfigIssues, loadConfig, type AppConfig } from '../../../config/index.js';
import {
  clientErrorHandlerWith,
  installRequestHandling,
  securityHeadersFor,
} from '../../../http/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import type { PluginContext } from '../../../plugins.js';
import { composeApp } from '../../../wiring/index.js';
import { VOICE_WIRING, voicePlugin, type VoiceWiring } from '../../plugin.js';
import { fullFlowUnavailable } from '../../templates/index.js';

/*
 * A call that gets no facades, through the voice plugin. The plugin asks the voice wiring on the
 * app's root for the facades of each call that connects; a call gets none when the wiring gives
 * none, or when building them throws, which is logged (voice/plugin.ts). With the voice flow unset
 * the full conversation is configured, and a call with no facades gets the flow that says it is not
 * available, then ends the call (voice/dialog/probe; docs/EDGE_CASES.md, EC-SEC-23, for the voice
 * flow).
 *
 * Each app is the voice part of the real app (app.ts): the root request handling and WebSocket
 * registration, the voice wiring on the root, and the real voice plugin, with no register plugin.
 * The wiring is the composition root, on an app whose root holds no register services, or a wiring
 * whose facades cannot be built. Time comes only from a fake scheduler, the redacting logger writes
 * into a line capture, and the app listens on loopback only, called by the mock relay caller.
 */

const PUBLIC_BASE_URL = 'https://example.com';
const ACCOUNT_SID = 'AC' + 'd'.repeat(32);
const SIGNING_SECRET = 'w'.repeat(40);
const SESSION_SECRET = 's'.repeat(48);
const START_MS = 1_767_225_600_000;
const SEED = 20_260_101;

/** Local mode with the public origin, the account and the signing secret; no voice flow. */
const ENV: EnvSource = Object.freeze({
  PUBLIC_BASE_URL,
  TWILIO_ACCOUNT_SID: ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: SIGNING_SECRET,
});

/** The voice plugin's line for facades that could not be built. */
const FACADES_FAILED = 'the facades of a call could not be built';
/** The line of the flow for a call with no facades, as it starts. */
const NOT_AVAILABLE = 'the full conversation is not available';
/** A digit, a star or a hash, which no log line may hold outside the logger's own numbers. */
const KEYPAD_CHARACTER = /[\p{Nd}*#]/u;

interface VoiceApp {
  /** The address a client reaches, such as `http://127.0.0.1:<port>`. */
  readonly origin: string;
  readonly config: AppConfig;
  /** Every log line the app wrote. */
  readonly capture: LineCapture;
  /** The app's clock and scheduler; time moves only when a test advances it. */
  readonly scheduler: FakeScheduler;
}

/** Puts the voice wiring on the app's root, before the voice plugin is registered. */
type WireRoot = (fastify: FastifyInstance, context: PluginContext) => void;

const servers: FastifyInstance[] = [];
const callers: MockRelayCaller[] = [];

afterEach(async () => {
  for (const caller of callers.splice(0)) caller.close();
  for (const server of servers.splice(0)) await server.close();
});

/** The voice part of the real app on a loopback port, with `wire` run on its root. */
async function voiceApp(wire: WireRoot): Promise<VoiceApp> {
  const loaded = loadConfig(ENV, { generateSessionSecret: () => SESSION_SECRET });
  if (!loaded.ok) {
    throw new Error(
      `The test environment was refused:\n${formatConfigIssues(loaded.issues).join('\n')}`,
    );
  }
  const { config } = loaded;
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const scheduler = createFakeScheduler(START_MS);
  const context: PluginContext = Object.freeze({
    config,
    logger,
    clock: scheduler,
    scheduler,
    random: createSeededRandom(SEED),
    webRoot: null,
  });

  const loggerInstance: FastifyBaseLogger = logger;
  let requestCount = 0;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    // As in the real app, bytes that are no HTTP request are answered and leave no log line.
    clientErrorHandler: clientErrorHandlerWith(securityHeadersFor(config)),
    // The real app's request identifiers: letters only, so request lines never carry a digit.
    genReqId: () => {
      requestCount += 1;
      return requestIdFor(requestCount);
    },
  });
  servers.push(fastify);
  installRequestHandling(fastify, scheduler);
  await registerWebSocketServer(fastify);
  wire(fastify, context);
  await fastify.register(voicePlugin, { ...context });
  await fastify.listen({
    host: '127.0.0.1',
    port: 0,
    listenTextResolver: () => 'server listening',
  });
  const address = fastify.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The test app is not listening on a TCP port.');
  }
  return { origin: `http://127.0.0.1:${String(address.port)}`, config, capture, scheduler };
}

/** A signed call to the app: the incoming-call webhook, then the relay socket its answer names. */
async function connectedCall(app: VoiceApp): Promise<RelayCall> {
  const caller = createMockRelayCaller({
    target: app.origin,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: ACCOUNT_SID,
    signingSecret: SIGNING_SECRET,
  });
  callers.push(caller);
  const answer = await caller.dial();
  expect(answer.status, 'the answer to the incoming call').toBe(200);
  return caller.connect();
}

/** Sends bytes that are no HTTP request to the app, and waits until that connection is over. */
function sendStrayBytes(origin: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = connect(Number(new URL(origin).port), '127.0.0.1', () => {
      socket.end('\x16\x03\x01', 'latin1');
    });
    socket.on('error', () => undefined);
    socket.on('data', () => undefined);
    socket.on('close', () => {
      resolve();
    });
  });
}

/** How many log lines have this message. */
function linesWith(capture: LineCapture, message: string): number {
  return capture.records().filter((record) => record.msg === message).length;
}

/**
 * What a call with no facades does: the app says that the full conversation is not available and
 * sends the end, nothing else; the caller hangs up on the end, and the app logs the end of the
 * call. The flow's own line is logged once.
 */
async function expectNotAvailableThenEnd(app: VoiceApp, call: RelayCall): Promise<void> {
  await call.sync();
  await app.scheduler.advanceByAsync(0);
  await call.sync();
  expect(call.messages(), 'every message the app sent').toEqual([
    { type: 'text', token: fullFlowUnavailable(), last: true },
    { type: 'end' },
  ]);
  expect(call.utterances()).toEqual([fullFlowUnavailable()]);
  expect(call.endReceived()).toBe(true);
  expect(await call.closed).toMatchObject({ code: 1000 });
  await vi.waitFor(() => {
    expect(linesWith(app.capture, 'relay call ended')).toBe(1);
  });
  expect(linesWith(app.capture, NOT_AVAILABLE)).toBe(1);
}

describe('[F10] a call that gets no facades, through the voice plugin', () => {
  it('[F10] the composition root, on an app with no register services, gives a call no facades: the caller hears that the full conversation is not available, and the call ends', async () => {
    const app = await voiceApp(composeApp);
    expect(app.config.voiceFlow).toBe('full');
    // Any other program can reach the port. What it sends is no part of this call or of its log.
    const lines = app.capture.lines.length;
    await sendStrayBytes(app.origin);
    expect(app.capture.lines.length, 'log lines for a stray connection').toBe(lines);
    const call = await connectedCall(app);
    await expectNotAvailableThenEnd(app, call);
    expect(linesWith(app.capture, FACADES_FAILED)).toBe(0);
    expect(app.capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[F10] a call whose facades cannot be built gets none: one error line is logged, the caller hears that the full conversation is not available, and the call ends', async () => {
    const reason = 'the facades of this call cannot be built in this test';
    const failure = new Error(reason);
    // A fixed stack: the runtime's own names files and line numbers, which no log line may hold.
    failure.stack = `Error: ${reason}\n    at facadesFor (wiring)`;
    let asked = 0;
    const wiring: VoiceWiring = {
      attach: () => undefined,
      facadesFor: () => {
        asked += 1;
        throw failure;
      },
    };
    const app = await voiceApp((fastify) => {
      fastify.decorate(VOICE_WIRING, wiring);
    });
    expect(app.config.voiceFlow).toBe('full');
    const call = await connectedCall(app);
    await expectNotAvailableThenEnd(app, call);
    expect(asked, 'the facades asked for').toBe(1);
    const connected = app.capture
      .records()
      .filter((record) => record.msg === 'relay call connected');
    expect(connected).toHaveLength(1);
    const handle = connected[0]?.call;
    expect(typeof handle).toBe('string');
    const failures = app.capture.records().filter((record) => record.msg === FACADES_FAILED);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      level: 50,
      call: handle,
      err: { type: 'Error', message: reason },
    });
    expect(app.capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });
});
