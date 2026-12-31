import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { PREPARE_AGAIN_AFTER_MS, PREPARE_PAUSE_AFTER_FAILURE_MS } from '@hear-my-cart/server/ai';
import { startServer, type StartedServer } from '@hear-my-cart/server/app';
import { createLineCapture, type LineCapture } from '@hear-my-cart/server/logging';
import {
  probeConsentReadback,
  probeGreeting,
  probeUnderstood,
} from '@hear-my-cart/server/voice/templates';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { createTestApp, closeAllTestApps } from '../../support/harness.js';
import { isLoopbackHost } from '../../support/network.js';
import type { RelayCall } from '../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  linesOf,
  localVoiceEnv,
  watchLog,
} from './voice-call.js';

/*
 * The preparation of the language model through the real start sequence and real calls. The global
 * `fetch` is replaced before a server is built: a request to this machine goes through, and every
 * other one is recorded and answered here, so nothing reaches a network.
 */

const PRODUCTION = {
  accountSid: PRODUCTION_VALUES.accountSid,
  signingSecret: PRODUCTION_VALUES.authToken,
} as const;

const PREPARATION_LINE = 'model preparation';

type Behaviour = 'answer' | 'hang' | 'fail';

interface ModelRequest {
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal | null;
}

let requests: ModelRequest[] = [];
let behaviour: Behaviour = 'answer';
const started: StartedServer[] = [];

/** The model's answer to every request here: one question, about the total. */
const TOTAL_ASKED = {
  intent: {
    kind: 'asks',
    questions: [{ ask: 'total', of: 'all', items: [], number: 0 }],
    requests: [],
  },
};

const answer = (): Response =>
  new Response(
    JSON.stringify({
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model: PRODUCTION_VALUES.model,
      content: [{ type: 'text', text: JSON.stringify(TOTAL_ASKED) }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

beforeEach(() => {
  requests = [];
  behaviour = 'answer';
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (isLoopbackHost(new URL(url).hostname)) return real(input, init);
    const signal = init?.signal ?? null;
    requests.push({
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
      signal,
    });
    if (behaviour === 'answer') return Promise.resolve(answer());
    if (behaviour === 'fail') return Promise.reject(new TypeError('MARKER of a failed request'));
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  });
});

afterEach(async () => {
  closeCallers();
  await Promise.all(started.splice(0).map((server) => server.stop()));
  await closeAllTestApps();
  vi.unstubAllGlobals();
  checkWatchedLogs();
});

interface Server {
  readonly server: StartedServer;
  readonly origin: string;
  readonly capture: LineCapture;
  readonly scheduler: FakeScheduler;
}

async function start(
  env: Record<string, string>,
  options: { readonly prepareModel?: boolean },
): Promise<Server> {
  const capture = createLineCapture();
  const scheduler = createFakeScheduler(1_767_225_600_000);
  const server = await startServer({
    env,
    stderr: { write: () => true },
    destination: capture.destination,
    listen: { host: '127.0.0.1', port: 0 },
    webRoot: null,
    services: { clock: scheduler, scheduler, random: createSeededRandom(5) },
    ...options,
  });
  started.push(server);
  watchLog(capture);
  expect(server.exitCode).toBe(0);
  return { server, origin: `http://127.0.0.1:${String(server.port)}`, capture, scheduler };
}

const production = (): Record<string, string> => ({ ...productionSource(), VOICE_FLOW: 'probe' });

/** Dials and connects a call of its own, by the last letter of its identifier. */
async function connected({ origin, scheduler }: Server, letter = 'f'): Promise<RelayCall> {
  const callSid = `${DIGIT_CALL_SID.slice(0, -1)}${letter}`;
  const caller = callerFor(origin, PRODUCTION, { callSid });
  await caller.dial();
  const call = await caller.connect();
  await flush(call, scheduler);
  expect(call.utterances()).toEqual([probeGreeting()]);
  return call;
}

/** Waits until this many requests have been sent to the provider. */
async function requested(count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(requests).toHaveLength(count);
  });
}

/** Waits until this many preparations have ended, and gives their lines. */
async function preparations(capture: LineCapture, count: number): Promise<unknown[]> {
  await vi.waitFor(() => {
    expect(linesOf(capture, PREPARATION_LINE)).toHaveLength(count);
  });
  return linesOf(capture, PREPARATION_LINE);
}

/** The question the call asks, answered through the stub. */
async function ask(call: RelayCall, scheduler: FakeScheduler): Promise<void> {
  call.say('what is the total for the marmalade');
  await flush(call, scheduler);
  await call.waitForUtterance(probeConsentReadback());
}

describe('[F08] the model is prepared before the first question', () => {
  it('[F08] a start sends one request with fixed words, and the first question uses the same reply format', async () => {
    const app = await start(production(), { prepareModel: true });
    expect(await preparations(app.capture, 1)).toEqual([{ durationMs: 0, outcome: 'ok' }]);
    expect(requests).toHaveLength(1);

    const call = await connected(app);
    expect(requests).toHaveLength(1);
    await ask(call, app.scheduler);
    expect(call.heard(probeUnderstood('query'))).toBe(1);
    expect(requests).toHaveLength(2);
    const [preparation, question] = requests;
    expect({ ...preparation?.body, messages: null }).toEqual({ ...question?.body, messages: null });
    expect(preparation?.body['output_config']).toMatchObject({ format: { type: 'json_schema' } });
    expect(JSON.stringify(question?.body['messages'])).toContain('marmalade');
    expect(JSON.stringify(preparation?.body['messages'])).toBe(
      JSON.stringify([
        {
          role: 'user',
          content:
            'Classify the utterance in this data.\n<data>\n{"candidates":[],"recentTurns":[],"pendingQuestion":null,"utterance":"what is the total"}\n</data>',
        },
      ]),
    );
    expectCleanLog(app.capture, ['marmalade', PRODUCTION_VALUES.apiKey, PRODUCTION.accountSid]);
  });

  it('[F08] a call that connects long after the last answer sends one more, and a second call soon after sends none', async () => {
    const app = await start(production(), { prepareModel: true });
    await preparations(app.capture, 1);
    await app.scheduler.advanceByAsync(PREPARE_AGAIN_AFTER_MS);
    const first = await connected(app);
    await preparations(app.capture, 2);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toEqual(requests[0]?.body);
    first.hangUp();
    await first.closed;
    await connected(app, 'e');
    expect(requests).toHaveLength(2);
  });

  it('[F08] a call that connects while the first preparation still runs hears its greeting at once and sends no second one', async () => {
    behaviour = 'hang';
    const app = await start(production(), { prepareModel: true });
    await requested(1);
    const call = await connected(app);
    expect(requests).toHaveLength(1);
    // A question does not wait for the preparation either.
    behaviour = 'answer';
    await ask(call, app.scheduler);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.signal?.aborted).toBe(false);
    expect(linesOf(app.capture, PREPARATION_LINE)).toEqual([]);
  });

  it.each([
    ['fails', 'fail', 'unavailable'],
    ['times out', 'hang', 'timeout'],
  ] as const)(
    '[F08] a preparation that %s is one line with a class and changes nothing in the call',
    async (_name, how, outcome) => {
      behaviour = how;
      const app = await start(production(), { prepareModel: true });
      if (how === 'hang') await app.scheduler.advanceByAsync(60_000);
      const lines = await preparations(app.capture, 1);
      expect(lines).toEqual([{ durationMs: expect.any(Number) as unknown, outcome }]);
      expect(app.capture.lines.join('')).not.toContain('MARKER');
      behaviour = 'answer';
      // A call that connects within the minute after the failure sends no other preparation: the
      // question it asks is the only request.
      const call = await connected(app);
      expect(requests).toHaveLength(1);
      await ask(call, app.scheduler);
      expect(call.heard(probeUnderstood('query'))).toBe(1);
      expect(requests).toHaveLength(2);
    },
  );

  it('[F08] after a preparation that failed, the first call that connects a minute later sends one more', async () => {
    behaviour = 'fail';
    const app = await start(production(), { prepareModel: true });
    await preparations(app.capture, 1);
    const first = await connected(app);
    expect(requests).toHaveLength(1);
    first.hangUp();
    await first.closed;
    await app.scheduler.advanceByAsync(PREPARE_PAUSE_AFTER_FAILURE_MS);
    behaviour = 'answer';
    await connected(app, 'e');
    expect(await preparations(app.capture, 2)).toHaveLength(2);
    expect(requests).toHaveLength(2);
  });

  it('[F08] closing the server ends a preparation in flight, and the start-up line stays as it was', async () => {
    behaviour = 'hang';
    const app = await start(production(), { prepareModel: true });
    expect(linesOf(app.capture, 'server started')).toHaveLength(1);
    await requested(1);
    expect(requests[0]?.signal?.aborted).toBe(false);
    await app.server.stop();
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(app.scheduler.pendingCount()).toBe(0);
    expect(linesOf(app.capture, 'server stopped')).toHaveLength(1);
  });
});

describe('[T15] without the option nothing is sent to the provider unasked', () => {
  it.each([
    ['left out', {}],
    ['off', { prepareModel: false }],
  ])(
    '[T15] a production server with a key and the option %s sends nothing as it starts and as calls connect',
    async (_name, options) => {
      const app = await start(production(), options);
      const first = await connected(app);
      first.hangUp();
      await first.closed;
      await app.scheduler.advanceByAsync(PREPARE_AGAIN_AFTER_MS * 30);
      await connected(app, 'e');
      expect(requests).toEqual([]);
      expect(linesOf(app.capture, PREPARATION_LINE)).toEqual([]);
    },
  );

  it('[T15] the app a test builds sends nothing either', async () => {
    const testApp = await createTestApp({ env: production() });
    await testApp.scheduler.advanceByAsync(PREPARE_AGAIN_AFTER_MS);
    expect(testApp.app.context.prepareModel).toBe(false);
    expect(requests).toEqual([]);
  });

  it('[T15] local mode without a key sends and logs nothing, with the option on', async () => {
    const app = await start(localVoiceEnv(), { prepareModel: true });
    const caller = callerFor(app.origin, {
      accountSid: localVoiceEnv().TWILIO_ACCOUNT_SID ?? '',
      signingSecret: localVoiceEnv().TWILIO_AUTH_TOKEN ?? '',
    });
    await caller.dial();
    const call = await caller.connect();
    await flush(call, app.scheduler);
    expect(call.utterances()).toEqual([probeGreeting()]);
    expect(requests).toEqual([]);
    expect(linesOf(app.capture, PREPARATION_LINE)).toEqual([]);
  });
});
