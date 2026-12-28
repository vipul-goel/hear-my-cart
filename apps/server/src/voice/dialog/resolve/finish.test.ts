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
 * A caller who is done (`finish`) gets a resolution of its own, which the conversation answers: in
 * a solo demo as key 8, on a staffed call with who finishes the checkout. In everything else it is
 * an unsupported request, on every path of the resolver: words that name only an item off the bill
 * are answered with that, and a call with no basket with that. Each case runs the same call twice,
 * once with each kind, and compares what the next words then lead to and what the model is sent
 * with them: these show what was remembered.
 */

checkEveryHarness();

/** What one run of a call shows. */
interface Seen {
  readonly resolution: Resolution;
  readonly next: Resolution;
  readonly sentNext: unknown;
}

interface Path {
  readonly name: string;
  readonly options?: Parameters<typeof harness>[0];
  /** The call before the words under test. */
  readonly before?: (h: Harness) => Promise<void> | void;
  readonly utterance: string;
  /** Between those words and the next. */
  readonly after?: (h: Harness) => void;
  /** What both kinds give, when it is the same. Default: each its own resolution. */
  readonly gives?: (h: Harness) => Resolution;
}

const REFUSED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const FINISHED: Resolution = { kind: 'finish' };
const UNAVAILABLE: Resolution = { kind: 'refuse', reason: 'unavailable', item: null };

const askedAboutTea = async (h: Harness): Promise<void> => {
  h.answer(askingAbout('Tea', 'linePrice'));
  await h.say('How much is the tea?');
};

const PATHS: readonly Path[] = [
  { name: 'with facts', utterance: "I'm done." },
  {
    name: 'with words that name an item on the bill',
    utterance: "I'm done with the tea.",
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
  },
  {
    name: 'while a question back waits for its answer',
    options: { lines: BOTH_COFFEES },
    before: async (h) => {
      h.answer(() => CLARIFY);
      await h.say('Remove coffee.');
    },
    utterance: "I'm done.",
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
  const own = intent.kind === 'finish' ? FINISHED : REFUSED;
  expect(resolution).toEqual(path.gives?.(h) ?? own);
  path.after?.(h);
  // "It" shows which item is remembered, and whether a question back is still pending.
  h.answer(path.options?.start === 'unpaired' ? () => CLARIFY : removal('Tea'));
  const next = await h.say('Remove it.');
  return { resolution, next, sentNext: h.sent.length === 0 ? null : lastSent(h) };
}

describe('[F04] a caller who is done leaves the call as an unsupported request does', () => {
  it.each(PATHS)('[F04] $name', async (path) => {
    const finish = await run(path, { kind: 'finish' });
    const unsupported = await run(path, { kind: 'unsupported' });
    expect(finish.next).toEqual(unsupported.next);
    expect(finish.sentNext).toEqual(unsupported.sentNext);
  });

  it('[F06] it has no words of the resolver, and is logged as what it is, with no word the caller said', async () => {
    const h = harness({ answer: () => ({ kind: 'finish' }) });
    const resolution = await h.say("I'm done, and thank you kindly.");
    expect(resolution).toEqual(FINISHED);
    expect(h.words(resolution)).toBeNull();
    expect(
      h.capture.records().flatMap(({ resolution: logged }) => (logged === undefined ? [] : logged)),
    ).toEqual(['finish']);
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/thank|kindly/i);
  });
});

describe('[F06] a caller whose words the call answered without the resolver, which ended the task', () => {
  it('[F06] a question back that waits is forgotten, so the next words are not its answer; the item asked about last is kept', async () => {
    const run = async (end: (h: Harness) => Promise<void> | void): Promise<unknown> => {
      const h = harness({ lines: BOTH_COFFEES });
      await askedAboutTea(h);
      h.answer(() => CLARIFY);
      await h.say('Remove coffee.');
      await end(h);
      h.answer(() => CLARIFY);
      const next = await h.say('The big one.');
      return { next, sent: lastSent(h) };
    };
    const byResolver = await run(async (h) => {
      h.answer(() => ({ kind: 'finish' }));
      await h.say("I'm done.");
    });
    const byCall = await run((h) => {
      h.resolver.endTask?.();
    });
    const waiting = await run(() => undefined);
    expect(byCall).toEqual(byResolver);
    expect(byCall).not.toEqual(waiting);
  });
});
