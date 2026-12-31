import type { ClientOptions } from '@anthropic-ai/sdk';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it, vi } from 'vitest';

import { loadConfig, type AppConfig } from '../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import { createFakeIntentProvider } from '../fake/index.js';
import type { IntentContext, IntentProvider, PreparationOutcome, RedactedText } from '../types.js';
import {
  PREPARATION_CONTEXT,
  PREPARATION_TIMEOUT_MS,
  buildRequest,
  createLiveIntentProvider,
} from './index.js';

/*
 * The request that prepares the live provider, against a stubbed transport. The key is built at run
 * time, and nothing leaves the machine.
 */

type Fetch = NonNullable<ClientOptions['fetch']>;

const MODEL = 'test-model';
const QUESTION_TIMEOUT_MS = 2500;
const KEY = ['k', 'e', 'y'].join('').repeat(14);

const text = (value: string): RedactedText => value as RedactedText;

/** What a caller might ask: none of it may show up in a preparation. */
const QUESTION: IntentContext = {
  utterance: text('how much is the marmalade'),
  candidates: [{ ref: 'r1', label: text('Pineapple marmalade') }],
  recentTurns: [{ speaker: 'caller', text: text('hello there') }],
  pendingClarification: { kind: 'whichItem', refs: ['r1'] },
};

function config(): AppConfig {
  const loaded = loadConfig({
    AI_PROVIDER: 'anthropic',
    AI_MODEL: MODEL,
    AI_API_KEY: KEY,
    MODEL_TIMEOUT_MS: String(QUESTION_TIMEOUT_MS),
  });
  if (!loaded.ok) throw new Error('the test configuration did not load');
  return loaded.config;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const reply = (value: unknown, stopReason = 'end_turn'): Response =>
  json(200, {
    id: 'msg_stub',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: JSON.stringify(value) }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 12 },
  });

const answered = (): Response =>
  reply({
    intent: {
      kind: 'asks',
      questions: [{ ask: 'total', of: 'all', items: [], number: 0 }],
      requests: [],
    },
  });

interface Harness {
  readonly provider: IntentProvider;
  readonly bodies: unknown[];
  readonly signals: (AbortSignal | null)[];
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly prepare: (signal?: AbortSignal) => Promise<PreparationOutcome>;
}

function harness(respond: () => Response | 'hang' | Error): Harness {
  const bodies: unknown[] = [];
  const signals: (AbortSignal | null)[] = [];
  const fetch: Fetch = (_input, init) => {
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
    const signal = init?.signal ?? null;
    signals.push(signal);
    const answer = respond();
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer !== 'hang') return Promise.resolve(answer);
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new DOMException('The request was aborted.', 'AbortError'));
      });
    });
  };
  const scheduler = createFakeScheduler(5_000_000);
  const capture = createLineCapture();
  const provider = createLiveIntentProvider(
    {
      config: config(),
      clock: scheduler,
      scheduler,
      logger: createLogger({ level: 'trace', destination: capture.destination }),
    },
    { fetch },
  );
  return {
    provider,
    bodies,
    signals,
    scheduler,
    capture,
    prepare: (signal = new AbortController().signal) => {
      if (provider.prepare === undefined) throw new Error('the live provider can be prepared');
      return provider.prepare(signal);
    },
  };
}

/** The fields of the one log line, without the logger's own. */
function onlyLine(capture: LineCapture): Record<string, unknown> {
  const records = capture.records();
  expect(records).toHaveLength(1);
  const { level, time, ...fields } = records[0] ?? {};
  expect(level).toBe(30);
  expect(typeof time).toBe('number');
  return fields;
}

describe('live intent provider: the preparation', () => {
  it('[F04] sends one request that differs from a question in its fixed words only', async () => {
    const { provider, bodies, prepare } = harness(answered);
    await expect(prepare()).resolves.toBe('ok');
    expect(bodies).toHaveLength(1);
    await provider.propose(QUESTION, new AbortController().signal);
    const [preparation, question] = bodies as Record<string, unknown>[];
    expect(preparation).toEqual(
      JSON.parse(JSON.stringify(buildRequest(MODEL, PREPARATION_CONTEXT))),
    );
    // The same model, output limit, system prompt, effort and reply format, down to the last key.
    expect({ ...preparation, messages: null }).toEqual({ ...question, messages: null });
    expect(preparation?.['output_config']).toEqual(question?.['output_config']);
  });

  it('[T15] sends the same fixed words every time, and nothing of an earlier question', async () => {
    const { provider, bodies, prepare } = harness(answered);
    await prepare();
    await provider.propose(QUESTION, new AbortController().signal);
    await prepare();
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toEqual(bodies[0]);
    const sent = JSON.stringify(bodies[2]);
    for (const word of ['marmalade', 'Pineapple', 'hello there']) {
      expect(JSON.stringify(bodies[1])).toContain(word);
      expect(sent).not.toContain(word);
    }
    expect(PREPARATION_CONTEXT).toEqual({
      utterance: 'what is the total',
      candidates: [],
      recentTurns: [],
      pendingClarification: null,
    });
    expect(Object.isFrozen(PREPARATION_CONTEXT)).toBe(true);
  });

  it('[T15] writes one line with a duration and an outcome class, and nothing it sent or received', async () => {
    const { capture, prepare } = harness(answered);
    await prepare();
    expect(onlyLine(capture)).toEqual({ msg: 'model preparation', durationMs: 0, outcome: 'ok' });
  });

  it('[F08] waits longer than a question may, then gives timeout, ends the request and leaves no timer', async () => {
    const { scheduler, signals, capture, prepare } = harness(() => 'hang');
    const outcome = prepare();
    await scheduler.advanceByAsync(QUESTION_TIMEOUT_MS * 2);
    expect(signals[0]?.aborted).toBe(false);
    await scheduler.advanceByAsync(PREPARATION_TIMEOUT_MS - QUESTION_TIMEOUT_MS * 2 - 1);
    expect(signals[0]?.aborted).toBe(false);
    expect(capture.records()).toEqual([]);
    await scheduler.advanceByAsync(1);
    await expect(outcome).resolves.toBe('timeout');
    expect(signals[0]?.aborted).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
    expect(onlyLine(capture)).toEqual({
      msg: 'model preparation',
      durationMs: PREPARATION_TIMEOUT_MS,
      outcome: 'timeout',
    });
  });

  it('[F08] the client’s own limit on the request is the preparation’s too, not a question’s', async () => {
    // The app's clock stands still here, so only the limit that the client itself was given, which
    // runs on the machine's timers, can end the request.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { provider, signals, scheduler, prepare } = harness(() => 'hang');
      const outcome = prepare();
      await vi.advanceTimersByTimeAsync(PREPARATION_TIMEOUT_MS - 1);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[0]?.aborted).toBe(true);
      await expect(outcome).resolves.toBe('timeout');

      const question = provider.propose(QUESTION, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(QUESTION_TIMEOUT_MS - 1);
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[1]?.aborted).toBe(true);
      await expect(question).resolves.toEqual({ ok: false, failure: 'timeout' });
      expect(scheduler.now()).toBe(5_000_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<readonly [string, () => Response | Error, PreparationOutcome]>([
    ['a connection error', () => new TypeError('MARKER failed'), 'unavailable'],
    [
      'a refused key',
      () =>
        json(401, { type: 'error', error: { type: 'authentication_error', message: 'MARKER' } }),
      'unavailable',
    ],
    ['a reply that is no intent', () => reply({ note: 'MARKER' }), 'invalid'],
    ['a declined reply', () => reply({ intent: { kind: 'help' } }, 'refusal'), 'refused'],
  ])(
    '[F08] %s gives a class after one attempt, and the line holds no text of it',
    async (_name, respond, expected) => {
      const { bodies, capture, scheduler, prepare } = harness(respond);
      await expect(prepare()).resolves.toBe(expected);
      expect(bodies).toHaveLength(1);
      expect(onlyLine(capture)).toEqual({
        msg: 'model preparation',
        durationMs: 0,
        outcome: expected,
      });
      expect(capture.lines.join('')).not.toContain('MARKER');
      expect(scheduler.pendingCount()).toBe(0);
    },
  );

  it('[F08] an aborted signal ends it at once, and one aborted before sends nothing', async () => {
    const { bodies, signals, scheduler, prepare } = harness(() => 'hang');
    const controller = new AbortController();
    const outcome = prepare(controller.signal);
    await scheduler.advanceByAsync(100);
    expect(bodies).toHaveLength(1);
    controller.abort();
    await expect(outcome).resolves.toBe('unavailable');
    expect(signals[0]?.aborted).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
    await expect(prepare(controller.signal)).resolves.toBe('unavailable');
    expect(bodies).toHaveLength(1);
  });

  it('[F04] the fake provider has nothing to prepare', () => {
    const scheduler = createFakeScheduler();
    const fake: IntentProvider = createFakeIntentProvider({
      clock: scheduler,
      scheduler,
      logger: createLogger({ destination: createLineCapture().destination }),
      timeoutMs: QUESTION_TIMEOUT_MS,
    });
    expect('prepare' in fake).toBe(false);
  });
});
