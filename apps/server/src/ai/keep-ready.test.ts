import type { IntentProposal } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  PREPARE_AGAIN_AFTER_MS,
  PREPARE_PAUSE_AFTER_FAILURE_MS,
  buildIntentContext,
  keepReady,
  type IntentProvider,
  type PreparationOutcome,
  type ReadyProvider,
} from './index.js';

/* When the provider is prepared: with a provider whose preparations a test ends itself. */

const HELP: IntentProposal = { ok: true, intent: { kind: 'help' } };
const TIMEOUT: IntentProposal = { ok: false, failure: 'timeout' };

const { context } = buildIntentContext({
  utterance: 'help',
  candidates: [],
  recentTurns: [],
  pendingClarification: null,
});

interface Preparation {
  readonly signal: AbortSignal;
  end(outcome: PreparationOutcome): Promise<void>;
  fail(): Promise<void>;
}

interface Harness {
  readonly ready: ReadyProvider;
  readonly clock: FakeScheduler;
  readonly preparations: Preparation[];
  /** The answer to the next questions. */
  answer: IntentProposal;
  ask(): Promise<IntentProposal>;
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

function harness(): Harness {
  const clock = createFakeScheduler(1_000);
  const preparations: Preparation[] = [];
  const provider: IntentProvider = {
    provider: 'fake',
    propose: () => Promise.resolve(subject.answer),
    prepare: (signal) =>
      new Promise((resolve, reject) => {
        preparations.push({
          signal,
          end(outcome) {
            resolve(outcome);
            return settle();
          },
          fail() {
            reject(new Error('broken'));
            return settle();
          },
        });
      }),
  };
  const ready = keepReady(provider, clock);
  const subject: Harness = {
    ready,
    clock,
    preparations,
    answer: HELP,
    ask: () => ready.intents.propose(context, new AbortController().signal),
  };
  return subject;
}

describe('keeping the provider ready', () => {
  it('[F08] nothing is sent before the first check, which sends one preparation and waits for nothing', () => {
    const { ready, preparations } = harness();
    expect(preparations).toHaveLength(0);
    expect(ready.check()).toBeUndefined();
    expect(preparations).toHaveLength(1);
  });

  it('[F08] at most one preparation runs at a time', async () => {
    const { ready, preparations, clock } = harness();
    ready.check();
    clock.advanceBy(PREPARE_AGAIN_AFTER_MS);
    ready.check();
    expect(preparations).toHaveLength(1);
    await preparations[0]?.end('timeout');
    clock.advanceBy(PREPARE_PAUSE_AFTER_FAILURE_MS);
    ready.check();
    expect(preparations).toHaveLength(2);
  });

  it('[F08] after a preparation that succeeded nothing is sent for an hour, then one again', async () => {
    const { ready, preparations, clock } = harness();
    ready.check();
    await preparations[0]?.end('ok');
    clock.advanceBy(PREPARE_AGAIN_AFTER_MS - 1);
    ready.check();
    expect(preparations).toHaveLength(1);
    clock.advanceBy(1);
    ready.check();
    expect(preparations).toHaveLength(2);
  });

  it('[F08] an answer to a question counts as a use, and a question that failed does not', async () => {
    const subject = harness();
    const { ready, preparations, clock } = subject;
    ready.check();
    await preparations[0]?.end('ok');
    clock.advanceBy(PREPARE_AGAIN_AFTER_MS - 1);
    await expect(subject.ask()).resolves.toBe(HELP);
    clock.advanceBy(PREPARE_AGAIN_AFTER_MS - 1);
    ready.check();
    expect(preparations).toHaveLength(1);
    subject.answer = TIMEOUT;
    await expect(subject.ask()).resolves.toBe(TIMEOUT);
    clock.advanceBy(1);
    ready.check();
    expect(preparations).toHaveLength(2);
  });

  it.each<PreparationOutcome>(['timeout', 'invalid', 'refused', 'unavailable'])(
    '[F08] after a preparation that gave %s nothing is sent for a minute, however many checks come, then one again',
    async (outcome) => {
      const { ready, preparations, clock } = harness();
      ready.check();
      // The minute counts from the failure, not from the request.
      clock.advanceBy(PREPARE_PAUSE_AFTER_FAILURE_MS);
      await preparations[0]?.end(outcome);
      ready.check();
      clock.advanceBy(PREPARE_PAUSE_AFTER_FAILURE_MS - 1);
      ready.check();
      ready.check();
      expect(preparations).toHaveLength(1);
      clock.advanceBy(1);
      ready.check();
      expect(preparations).toHaveLength(2);
    },
  );

  it('[F08] a preparation that rejects, or a clock that fails, never reaches the caller', async () => {
    const { ready, preparations, clock } = harness();
    ready.check();
    await preparations[0]?.fail();
    ready.check();
    expect(preparations).toHaveLength(1);
    clock.advanceBy(PREPARE_PAUSE_AFTER_FAILURE_MS);
    ready.check();
    expect(preparations).toHaveLength(2);

    const broken = keepReady(
      {
        provider: 'fake',
        propose: () => Promise.resolve(HELP),
        prepare: () => Promise.resolve('ok'),
      },
      {
        now: () => {
          throw new Error('the clock failed');
        },
      },
    );
    expect(() => {
      broken.check();
    }).not.toThrow();
    await expect(broken.intents.propose(context, new AbortController().signal)).resolves.toBe(HELP);
  });

  it('[F08] stop ends the preparation in flight, and no check sends anything after it', async () => {
    const { ready, preparations, clock } = harness();
    ready.check();
    expect(preparations[0]?.signal.aborted).toBe(false);
    ready.stop();
    expect(preparations[0]?.signal.aborted).toBe(true);
    await preparations[0]?.end('unavailable');
    clock.advanceBy(PREPARE_AGAIN_AFTER_MS);
    ready.check();
    expect(preparations).toHaveLength(1);
  });

  it('[F08] a provider with nothing to prepare is given back as it is', () => {
    const provider: IntentProvider = { provider: 'fake', propose: () => Promise.resolve(HELP) };
    const ready = keepReady(provider, createFakeScheduler());
    expect(ready.intents).toBe(provider);
    ready.check();
    ready.stop();
  });

  it('[F08] the limit stays far below the day the compiled format is kept for at most', () => {
    expect(PREPARE_AGAIN_AFTER_MS).toBeLessThanOrEqual((24 * 60 * 60 * 1000) / 4);
  });
});
