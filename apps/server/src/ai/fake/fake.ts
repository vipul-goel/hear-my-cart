import type { Intent, IntentFailure, IntentProposal } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../logging/index.js';
import { runProposal, validateIntent } from '../proposal/index.js';
import type { IntentContext, IntentProvider } from '../types.js';
import { defaultFakeIntent } from './rules.js';

/*
 * The scriptable fake provider, for local mode and tests. It contacts nothing. Each answer goes
 * through the same frame (timeout, abort, log line) and the same validation as a live reply, so a
 * scripted malformed value fails exactly as a malformed model reply does.
 */

/** One scripted answer. `delayMs` waits on the injected scheduler before answering. */
export type FakeIntentStep =
  | { readonly kind: 'intent'; readonly intent: Intent; readonly delayMs?: number }
  /** Any value at all, validated like a model reply. */
  | { readonly kind: 'raw'; readonly value: unknown; readonly delayMs?: number }
  | { readonly kind: 'failure'; readonly failure: IntentFailure; readonly delayMs?: number };

export interface FakeIntentProviderOptions {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
  /** The model timeout. A step whose delay reaches it gives `timeout`. */
  readonly timeoutMs: number;
  /**
   * The answer to an utterance with no scripted step left. Default: the built-in keyword rules.
   */
  readonly fallback?: (context: IntentContext) => FakeIntentStep;
}

export interface FakeIntentProvider extends IntentProvider {
  readonly provider: 'fake';
  /**
   * Queues answers for an utterance. Each proposal whose redacted utterance matches (ignoring
   * case and spacing) takes the next queued step; with none left, the fallback answers.
   */
  script(utterance: string, ...steps: FakeIntentStep[]): void;
  /** Forgets every queued step. */
  clearScript(): void;
  /** How many queued steps have not been used yet. */
  pendingSteps(): number;
  /** How many times `propose` has been called, whatever the outcome. */
  readonly calls: number;
}

/** The built-in answer: the keyword rules, with no delay. */
export function defaultFakeStep(context: IntentContext): FakeIntentStep {
  return { kind: 'intent', intent: defaultFakeIntent(context) };
}

function scriptKey(utterance: string): string {
  return utterance.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Waits `delayMs` on the scheduler, or stops early when `signal` is aborted. A delay the
 * scheduler refuses (negative, fractional) rejects.
 */
function wait(scheduler: Scheduler, delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = scheduler.schedule(delayMs, () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
    function onAbort(): void {
      timer.cancel();
      reject(new Error('The fake answer was abandoned.'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function answer(step: FakeIntentStep, context: IntentContext): IntentProposal {
  switch (step.kind) {
    case 'intent':
      return validateIntent(step.intent, context);
    case 'raw':
      return validateIntent(step.value, context);
    case 'failure':
      return { ok: false, failure: step.failure };
  }
}

export function createFakeIntentProvider(options: FakeIntentProviderOptions): FakeIntentProvider {
  const queues = new Map<string, FakeIntentStep[]>();
  const fallback = options.fallback ?? defaultFakeStep;
  let calls = 0;

  const nextStep = (context: IntentContext): FakeIntentStep => {
    const key = scriptKey(context.utterance);
    const queue = queues.get(key);
    const step = queue?.shift();
    if (queue !== undefined && queue.length === 0) queues.delete(key);
    return step ?? fallback(context);
  };

  return {
    provider: 'fake',
    get calls() {
      return calls;
    },
    script(utterance, ...steps) {
      if (steps.length === 0) return;
      const key = scriptKey(utterance);
      const queue = queues.get(key) ?? [];
      queue.push(...steps);
      queues.set(key, queue);
    },
    clearScript() {
      queues.clear();
    },
    pendingSteps() {
      let count = 0;
      for (const queue of queues.values()) count += queue.length;
      return count;
    },
    propose(context, signal) {
      calls += 1;
      return runProposal(options, signal, async (attemptSignal) => {
        const step = nextStep(context);
        await wait(options.scheduler, step.delayMs ?? 0, attemptSignal);
        return answer(step, context);
      });
    },
  };
}
