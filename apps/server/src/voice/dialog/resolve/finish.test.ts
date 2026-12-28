import type { Intent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Resolution } from '../types.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  askingAbout,
  checkEveryHarness,
  harness,
  lastSent,
  removal,
  type Harness,
} from './test-support.js';

/*
 * A caller who is done (`finish`) is answered exactly as an unsupported request, on every path of
 * the resolver. Each case runs the same call twice, once with each kind, and compares what the
 * caller gets, what the next words then lead to, and what the model is sent with them: the last two
 * show what was remembered.
 */

checkEveryHarness();

/** What one run of a call shows. */
interface Seen {
  readonly resolution: Resolution;
  readonly words: string | null;
  readonly next: Resolution;
  readonly sentNext: unknown;
  readonly logged: unknown;
}

interface Path {
  readonly name: string;
  readonly options?: Parameters<typeof harness>[0];
  /** The call before the words under test. */
  readonly before?: (h: Harness) => Promise<void> | void;
  readonly utterance: string;
  /** Between those words and the next. */
  readonly after?: (h: Harness) => void;
  /** What both kinds give. */
  readonly gives: (h: Harness) => Resolution;
}

const REFUSED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const UNAVAILABLE: Resolution = { kind: 'refuse', reason: 'unavailable', item: null };

const askedAboutTea = async (h: Harness): Promise<void> => {
  h.answer(askingAbout('Tea', 'linePrice'));
  await h.say('How much is the tea?');
};

const PATHS: readonly Path[] = [
  { name: 'with facts', utterance: "I'm done.", gives: () => REFUSED },
  {
    name: 'with words that name an item on the bill',
    utterance: "I'm done with the tea.",
    gives: () => REFUSED,
  },
  {
    name: 'with words that name an item not on the bill',
    utterance: "I'm done with the filter coffee.",
    gives: (h) => ({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') }),
  },
  {
    name: 'after a question about an item',
    before: askedAboutTea,
    utterance: "I'm done.",
    gives: () => REFUSED,
  },
  {
    name: 'while a question back waits for its answer',
    options: { lines: BOTH_COFFEES },
    before: async (h) => {
      h.answer(() => CLARIFY);
      await h.say('Remove coffee.');
    },
    utterance: "I'm done.",
    gives: () => REFUSED,
  },
  ...(['stale', 'gap'] as const).map((reason): Path => ({
    name: `without facts (${reason})`,
    before: async (h) => {
      await askedAboutTea(h);
      h.facades.register.setAvailability(reason);
    },
    utterance: "I'm done.",
    after: (h) => {
      h.facades.register.setAvailability(null);
    },
    gives: () => REFUSED,
  })),
  {
    name: 'when the facts go while the model answers',
    before: askedAboutTea,
    options: {
      duringRead: (read, facades) => {
        // Each turn reads twice: the second read of the second turn.
        if (read === 4) facades.register.setAvailability('stale');
      },
    },
    utterance: "I'm done.",
    after: (h) => {
      h.facades.register.setAvailability(null);
    },
    gives: () => REFUSED,
  },
  {
    name: 'with no basket linked',
    options: { start: 'unpaired' },
    utterance: "I'm done.",
    gives: () => UNAVAILABLE,
  },
];

async function run(path: Path, intent: Intent): Promise<Seen> {
  const h = harness(path.options);
  await path.before?.(h);
  h.answer(() => intent);
  const resolution = await h.say(path.utterance);
  expect(resolution).toEqual(path.gives(h));
  const words = h.words(resolution);
  path.after?.(h);
  // "It" shows which item is remembered, and whether a question back is still pending.
  h.answer(path.options?.start === 'unpaired' ? () => CLARIFY : removal('Tea'));
  const next = await h.say('Remove it.');
  return {
    resolution,
    words,
    next,
    sentNext: h.sent.length === 0 ? null : lastSent(h),
    logged: h.capture
      .records()
      .filter((record) => record['resolution'] !== undefined)
      .map(({ resolution: logged, reason }) => ({ logged, reason })),
  };
}

describe('[F04] a caller who is done is answered as an unsupported request is', () => {
  it.each(PATHS)('[F04] $name', async (path) => {
    const finish = await run(path, { kind: 'finish' });
    expect(finish).toEqual(await run(path, { kind: 'unsupported' }));
  });

  it('[F04] the words offer help and say nothing about paying or ending the call', async () => {
    const h = harness({ answer: () => ({ kind: 'finish' }) });
    const resolution = await h.say("I'm done.");
    expect(h.words(resolution)).toBe("I can't help with that. Press 0 for help.");
  });
});
