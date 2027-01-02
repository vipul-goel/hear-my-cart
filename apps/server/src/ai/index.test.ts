import type { ClientOptions } from '@anthropic-ai/sdk';
import type { IntentProposal } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { Secret, loadConfig, type AppConfig } from '../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../logging/index.js';
import {
  FAKE_PROVIDER_REFUSED_MESSAGE,
  buildIntentContext,
  createFakeIntentProvider,
  createIntentProvider,
  createLiveIntentProvider,
  type FakeIntentStep,
  type IntentContext,
  type IntentProvider,
} from './index.js';
import { LIVE_PROVIDER_MESSAGES } from './live/index.js';

/*
 * The entry point, and every failure class through both providers: the fake with scripted steps
 * and the live provider against a stubbed transport. Values that look like keys are built at run
 * time.
 */

type Fetch = NonNullable<ClientOptions['fetch']>;

const TIMEOUT_MS = 3000;
const KEY = 'q'.repeat(40);

function localConfig(): AppConfig {
  const loaded = loadConfig({});
  if (!loaded.ok) throw new Error('the local configuration did not load');
  return loaded.config;
}

function deps(config: AppConfig, scheduler: FakeScheduler = createFakeScheduler()) {
  return {
    config,
    clock: scheduler,
    scheduler,
    logger: createLogger({ destination: createLineCapture().destination }),
  };
}

describe('createIntentProvider', () => {
  it('[F04] builds the fake in local mode, and the fake answers from its built-in rules', async () => {
    const provider = createIntentProvider(deps(localConfig()));
    expect(provider.provider).toBe('fake');
    const { context } = buildIntentContext({
      utterance: 'what is the total',
      candidates: [],
      recentTurns: [],
      pendingClarification: null,
    });
    await expect(provider.propose(context, new AbortController().signal)).resolves.toEqual({
      ok: true,
      intent: { kind: 'query', field: 'total' },
    });
  });

  it('[F04] refuses the fake in production', () => {
    const config: AppConfig = { ...localConfig(), mode: 'production' };
    expect(() => createIntentProvider(deps(config))).toThrow(FAKE_PROVIDER_REFUSED_MESSAGE);
  });

  it('[F04] builds the live provider when a model and a key are configured, sending nothing', () => {
    const config: AppConfig = {
      ...localConfig(),
      ai: { provider: 'anthropic', model: 'test-model', apiKey: new Secret(KEY) },
    };
    expect(createIntentProvider(deps(config)).provider).toBe('anthropic');
  });

  it('[F04] refuses the live provider without a key, and the message carries no value', () => {
    const config: AppConfig = {
      ...localConfig(),
      ai: { provider: 'anthropic', model: 'test-model', apiKey: null },
    };
    expect(() => createIntentProvider(deps(config))).toThrow(LIVE_PROVIDER_MESSAGES.missingKey);
    expect(LIVE_PROVIDER_MESSAGES.missingKey).not.toContain('test-model');
  });

  it('[F04] refuses the live provider without a model', () => {
    const config: AppConfig = {
      ...localConfig(),
      ai: { provider: 'anthropic', model: null, apiKey: new Secret(KEY) },
    };
    let message = '';
    try {
      createIntentProvider(deps(config));
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toBe(LIVE_PROVIDER_MESSAGES.missingModel);
    expect(message).not.toContain(KEY);
  });
});

/*
 * Every failure class, through both providers. Each behaviour is set up as a scripted step for
 * the fake and as a stubbed response for the live provider. A reply is written twice: as the intent
 * that the fake is scripted with (`value`), and as the live model fills in the reply form (`form`).
 */

type Behaviour =
  | { readonly kind: 'reply'; readonly value: unknown; readonly form: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'stop';
      readonly stopReason: 'refusal' | 'max_tokens';
      readonly value: unknown;
    }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'connection' }
  | { readonly kind: 'hang' };

interface Subject {
  readonly provider: IntentProvider;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
}

const UTTERANCE = 'remove the instant coffee';

/** A removal of the item under `ref`, with whatever else is given, in both forms. */
const removal = (ref: string, more: Record<string, unknown> = {}): Behaviour => ({
  kind: 'reply',
  value: { kind: 'removeDraft', ref, ...more },
  form: {
    kind: 'asks',
    questions: [],
    requests: [{ do: 'remove', topic: 'none', items: [ref], number: 0, ...more }],
  },
});

function built(): { context: IntentContext } {
  return buildIntentContext({
    utterance: UTTERANCE,
    candidates: [
      { key: 'line-instant', label: 'Instant coffee 200 g' },
      { key: 'line-filter', label: 'Filter coffee 500 g' },
    ],
    recentTurns: [{ speaker: 'service', text: 'Which coffee?' }],
    pendingClarification: null,
  });
}

function fakeStep(behaviour: Behaviour): FakeIntentStep {
  switch (behaviour.kind) {
    case 'reply':
      return { kind: 'raw', value: behaviour.value };
    case 'text':
      return { kind: 'raw', value: behaviour.text };
    case 'stop':
      return { kind: 'failure', failure: 'refused' };
    case 'status':
    case 'connection':
      return { kind: 'failure', failure: 'unavailable' };
    case 'hang':
      return { kind: 'intent', intent: { kind: 'help' }, delayMs: TIMEOUT_MS * 10 };
  }
}

/** A fake that answers the utterance with each behaviour in turn. */
function fakeSubject(...behaviours: Behaviour[]): Subject {
  const scheduler = createFakeScheduler(1_000);
  const capture = createLineCapture();
  const provider = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger: createLogger({ destination: capture.destination }),
    timeoutMs: TIMEOUT_MS,
  });
  provider.script(UTTERANCE, ...behaviours.map(fakeStep));
  return { provider, scheduler, capture };
}

function respond(behaviour: Behaviour, signal: AbortSignal | null | undefined): Promise<Response> {
  const message = (stopReason: string, text: string): Response =>
    new Response(
      JSON.stringify({
        id: 'msg_stub',
        type: 'message',
        role: 'assistant',
        model: 'test-model',
        content: [{ type: 'text', text }],
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  switch (behaviour.kind) {
    case 'reply':
      return Promise.resolve(message('end_turn', JSON.stringify({ intent: behaviour.form })));
    case 'text':
      return Promise.resolve(message('end_turn', behaviour.text));
    case 'stop':
      return Promise.resolve(
        message(behaviour.stopReason, JSON.stringify({ intent: behaviour.value })),
      );
    case 'status':
      return Promise.resolve(
        new Response(
          JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'stub' } }),
          {
            status: behaviour.status,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
    case 'connection':
      return Promise.reject(new TypeError('fetch failed'));
    case 'hang':
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
  }
}

/** A live provider whose stubbed transport answers each request with the next behaviour. */
function liveSubject(...behaviours: Behaviour[]): Subject {
  const scheduler = createFakeScheduler(1_000);
  const capture = createLineCapture();
  const fetch: Fetch = (_input, init) => {
    const behaviour = behaviours.shift();
    if (behaviour === undefined) return Promise.reject(new Error('no response was prepared'));
    return respond(behaviour, init?.signal);
  };
  const config: AppConfig = {
    ...localConfig(),
    ai: { provider: 'anthropic', model: 'test-model', apiKey: new Secret(KEY) },
    timing: { ...localConfig().timing, modelTimeoutMs: TIMEOUT_MS },
  };
  const provider = createLiveIntentProvider(
    {
      config,
      clock: scheduler,
      scheduler,
      logger: createLogger({ destination: capture.destination }),
    },
    { fetch },
  );
  return { provider, scheduler, capture };
}

async function propose(subject: Subject): Promise<IntentProposal> {
  const result = subject.provider.propose(built().context, new AbortController().signal);
  await subject.scheduler.advanceByAsync(TIMEOUT_MS);
  return result;
}

const subjects = [
  ['fake', fakeSubject],
  ['live', liveSubject],
] as const;

describe.each(subjects)('failure classes through the %s provider', (_name, subject) => {
  it('[T12] timeout: no answer within the model timeout gives timeout', async () => {
    await expect(propose(subject({ kind: 'hang' }))).resolves.toEqual({
      ok: false,
      failure: 'timeout',
    });
  });

  it('[T12] malformed output: a reply that is not an intent gives invalid', async () => {
    await expect(propose(subject({ kind: 'text', text: 'remove it please' }))).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[T12] malformed output: a quantity out of range gives invalid', async () => {
    const asked = { ask: 'totalIfQuantity', of: 'named', number: 250 };
    const behaviour: Behaviour = {
      kind: 'reply',
      value: { kind: 'questions', questions: [{ ...asked, refs: ['r1'] }] },
      form: { kind: 'asks', questions: [{ ...asked, items: ['r1'] }], requests: [] },
    };
    await expect(propose(subject(behaviour))).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[T15] extra properties: an unknown property gives invalid', async () => {
    await expect(propose(subject(removal('r1', { sendToCashier: true })))).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[F04] invented reference: a reference that was not sent gives invalid', async () => {
    await expect(propose(subject(removal('r5')))).resolves.toEqual({
      ok: false,
      failure: 'invalid',
    });
  });

  it('[T12] refusal: a declined reply gives refused', async () => {
    const behaviour: Behaviour = { kind: 'stop', stopReason: 'refusal', value: { kind: 'help' } };
    await expect(propose(subject(behaviour))).resolves.toEqual({ ok: false, failure: 'refused' });
  });

  it('[T12] refusal: a reply cut short gives refused', async () => {
    const behaviour: Behaviour = {
      kind: 'stop',
      stopReason: 'max_tokens',
      value: { kind: 'help' },
    };
    await expect(propose(subject(behaviour))).resolves.toEqual({ ok: false, failure: 'refused' });
  });

  it('[F08] outage: a server error gives unavailable', async () => {
    await expect(propose(subject({ kind: 'status', status: 503 }))).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
  });

  it('[F08] outage: a connection error gives unavailable', async () => {
    await expect(propose(subject({ kind: 'connection' }))).resolves.toEqual({
      ok: false,
      failure: 'unavailable',
    });
  });

  it('[T12] after a timeout and malformed output the same provider answers the next question', async () => {
    const target = subject({ kind: 'hang' }, { kind: 'text', text: '{"intent":' }, removal('r1'));
    await expect(propose(target)).resolves.toEqual({ ok: false, failure: 'timeout' });
    await expect(propose(target)).resolves.toEqual({ ok: false, failure: 'invalid' });
    await expect(propose(target)).resolves.toEqual({
      ok: true,
      intent: { kind: 'removeDraft', ref: 'r1' },
    });
    expect(target.scheduler.pendingCount()).toBe(0);
  });

  it('[T15] logs no utterance, label, turn or reply text for any outcome', async () => {
    const behaviours: Behaviour[] = [
      removal('r1'),
      { kind: 'text', text: 'REPLY-MARKER' },
      { kind: 'hang' },
      { kind: 'status', status: 500 },
    ];
    for (const behaviour of behaviours) {
      const target = subject(behaviour);
      await propose(target);
      const written = target.capture.lines.join('');
      expect(target.capture.records()).toHaveLength(1);
      for (const secret of [
        UTTERANCE,
        'Instant coffee',
        'Filter coffee',
        'Which coffee',
        'REPLY-MARKER',
        KEY,
        'line-',
      ]) {
        expect(written).not.toContain(secret);
      }
    }
  });
});
