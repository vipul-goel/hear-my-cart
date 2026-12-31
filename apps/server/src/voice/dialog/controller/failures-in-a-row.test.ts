import type { IntentFailure } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { queryAnswer } from '../../templates/query/index.js';
import { ANSWER_KEYS, draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import type { DtmfKey } from '../../twilio/types.js';
import { keypad } from '../keypad/index.js';
import type { CallMode, Resolution } from '../types.js';
import {
  AFTER_MS,
  COFFEE,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  pressKey,
  saidWithin,
  sayWords,
  sendRemoval,
  statusForSix,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import { noActionWords } from './words.js';

/*
 * The call's failures in a row (docs/FEATURES.md, F04 and section 6.8; docs/TEST_PLAN.md, T12).
 * From the link on the call counts, in one row, the words it could not take up: the model did not
 * answer in time, was out of reach or gave invalid output, the request is one the call does not
 * support, or the words were not caught. The first in a row gets a line that says what to do next
 * in words and names no key; from the second on, of whatever kind the first was, the line names
 * the keypad options. The line after two questions back on one task names them in any case, and
 * counts as the second. Every turn that was understood, every command the call settles itself and
 * every key that acted set the row back to none; a key with no action and words that are dropped
 * do not. While a confirmation waits, a failure counts for that confirmation alone, and the row of
 * the call is at none when one opens and when it ends.
 */

const SORRY_FIRST = "Sorry, I didn't catch that. Please say it again.";
const SORRY_KEYS =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const SORRY_ALONE = "Sorry, I didn't catch that.";
const CANNOT_HELP_FIRST =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
const CANNOT_HELP_KEYS = "I can't help with that. Press 0 for help.";
const NOT_CAUGHT_FIRST = 'I did not catch that. Please say it again.';
const NOT_CAUGHT_KEYS =
  'I did not catch that. Press the hash key for the keypad menu, or 0 for help.';
const USE_KEYPAD =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';

/** A line names a key: "press", "star", "the hash key", or a digit as a key. */
const NAMES_A_KEY = /\bpress\b|\bstar\b|\bhash\b|\b[0-9] (?:for|to)\b|\bor [0-9]\b/iu;

const MODES: readonly CallMode[] = ['staffed', 'solo'];

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/** A call with its basket, whose words a test resolver answers. */
async function linkedCall(mode: CallMode): Promise<Call> {
  const resolver = wordsResolver();
  const options: ConversationHarnessOptions = { parts: (real) => ({ ...real, resolver }) };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode };
}

/** A kind of failure: how the resolver hands it back, and its line by its place in the row. */
interface Failure {
  /** As the test names say it. */
  readonly kind: string;
  readonly resolution: Resolution;
  readonly first: string;
  readonly later: string;
}

const TIMEOUT: Failure = {
  kind: 'the model does not answer in time',
  resolution: { kind: 'recover', reason: 'timeout' },
  first: SORRY_FIRST,
  later: SORRY_KEYS,
};
const UNAVAILABLE: Failure = {
  kind: 'the model is out of reach',
  resolution: { kind: 'recover', reason: 'unavailable' },
  first: SORRY_FIRST,
  later: SORRY_KEYS,
};
const INVALID: Failure = {
  kind: 'the model gives invalid output',
  resolution: { kind: 'recover', reason: 'invalid' },
  first: SORRY_FIRST,
  later: SORRY_KEYS,
};
const UNSUPPORTED: Failure = {
  kind: 'a request the call does not support',
  resolution: { kind: 'refuse', reason: 'unsupported', item: null },
  first: CANNOT_HELP_FIRST,
  later: CANNOT_HELP_KEYS,
};

const FAILURES: readonly Failure[] = [TIMEOUT, UNAVAILABLE, INVALID, UNSUPPORTED];

const TWO_QUESTIONS_BACK: Resolution = { kind: 'recover', reason: 'clarificationLimit' };
const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };
const DROPPED: Resolution = { kind: 'abandoned' };

/** The caller says something that the resolver answers with `resolution`: every line for it. */
function says(
  c: Call,
  resolution: Resolution,
  words = 'Can you do that thing for me?',
): Promise<string[]> {
  c.resolver.next = resolution;
  return sayWords(c.h, words);
}

/** The caller fails in this way: the line for it. */
async function fails(c: Call, failure: Failure): Promise<string> {
  const said = await says(c, failure.resolution);
  expect(said, `one line for ${failure.kind}`).toHaveLength(1);
  return said[0] ?? '';
}

/** Nothing was drafted and nothing was sent. */
function nothingCame(h: ConversationHarness): void {
  expect(h.fakes.draft.current(), 'a draft').toBeNull();
  expect(h.fakes.requests.sent(), 'cards').toEqual([]);
  expect(h.callSession.gate.pending(), 'a confirmation').toBeNull();
}

describe('[T12][F04] one failure: the line says what to do next, and names no key', () => {
  for (const mode of MODES) {
    it.each(FAILURES)(
      `[T12][F04] ${mode} call, $kind: the first line names no key`,
      async (failure) => {
        const c = await linkedCall(mode);
        expect(await fails(c, failure)).toBe(failure.first);
        expect(failure.first).not.toMatch(NAMES_A_KEY);
        expect(await saidWithin(c.h, AFTER_MS), 'nothing follows by itself').toEqual([]);
        nothingCame(c.h);
      },
    );

    it(`[T12][F04] ${mode} call: the keys work right after a first failure, though its line names none`, async () => {
      const c = await linkedCall(mode);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      const total = queryAnswer(c.h.fakes.query.view(), { field: 'total' });
      expect(await pressKey(c.h, '3')).toEqual([total]);
      expect(await pressKey(c.h, '#'), 'the keypad menu opens').toHaveLength(1);
      expect(c.h.inputMode()).toBe('menu');
    });
  }
});

describe('[T12][F04] two failures in a row: from the second on the line names the keypad options, of whatever kind the first was', () => {
  for (const mode of MODES) {
    for (const first of FAILURES) {
      it.each(FAILURES)(
        `[T12][F04] ${mode} call, ${first.kind}, then $kind: the second line names the keys, and so does a third`,
        async (second) => {
          const c = await linkedCall(mode);
          expect(await fails(c, first)).toBe(first.first);
          expect(await fails(c, second)).toBe(second.later);
          expect(second.later).toMatch(NAMES_A_KEY);
          expect(await fails(c, first), 'the third in a row').toBe(first.later);
          nothingCame(c.h);
        },
      );
    }

    it(`[T12][F04] ${mode} call: the line after two questions back names the keys at once and counts as the second, whatever was before`, async () => {
      const c = await linkedCall(mode);
      expect(await says(c, TWO_QUESTIONS_BACK)).toEqual([USE_KEYPAD]);
      for (const failure of FAILURES) {
        expect(await fails(c, failure), failure.kind).toBe(failure.later);
      }
      const after = await linkedCall(mode);
      expect(await fails(after, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
      expect(await says(after, TWO_QUESTIONS_BACK)).toEqual([USE_KEYPAD]);
      expect(await fails(after, TIMEOUT)).toBe(SORRY_KEYS);
    });

    it(`[T12][F04] ${mode} call: a line said again by 7 keeps the words its place in the row gave it, and 7 acted: the next failure is a first one`, async () => {
      const c = await linkedCall(mode);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_KEYS);
      expect(await pressKey(c.h, '7')).toEqual([CANNOT_HELP_KEYS]);
      expect(await fails(c, INVALID)).toBe(SORRY_FIRST);
      expect(await pressKey(c.h, '7')).toEqual([SORRY_FIRST]);
    });
  }
});

/** What sets the row back to none between two failures. */
interface Between {
  /** As the test names say it. */
  readonly what: string;
  readonly does: (c: Call) => Promise<unknown>;
}

const SUCCESSES: readonly Between[] = [
  { what: 'a question about the bill that is answered', does: (c) => says(c, TOTAL) },
  {
    what: 'a question back of the call',
    does: (c) =>
      says(c, {
        kind: 'clarify',
        question: { kind: 'howManyRemain', item: lineOf(c.h, COFFEE).item },
      }),
  },
  { what: 'help read by the model', does: (c) => says(c, { kind: 'help' }) },
  { what: 'the status read by the model', does: (c) => says(c, { kind: 'status' }) },
  { what: '"Which keys?"', does: (c) => sayWords(c.h, 'Which keys?') },
  { what: '"Help."', does: (c) => sayWords(c.h, 'Help.') },
  { what: '"Repeat."', does: (c) => sayWords(c.h, 'Repeat.') },
  { what: '"Status."', does: (c) => sayWords(c.h, 'Status.') },
];

const ACTING_KEYS: readonly DtmfKey[] = ['0', '3', '6', '7'];

describe('[T12][F04] the row starts again after every turn that was understood and every key that acted', () => {
  for (const mode of MODES) {
    it.each(SUCCESSES)(
      `[T12][F04] ${mode} call: a failure, $what, a failure: the second failure is a first one again`,
      async ({ does }) => {
        const c = await linkedCall(mode);
        expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
        expect(await does(c), 'something is said for it').not.toEqual([]);
        expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
        // And the row goes on from there.
        expect(await fails(c, TIMEOUT)).toBe(SORRY_KEYS);
      },
    );

    it.each(SUCCESSES)(
      `[T12][F04] ${mode} call: two failures, $what, a failure: the keys are named no more`,
      async ({ does }) => {
        const c = await linkedCall(mode);
        expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
        expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_KEYS);
        await does(c);
        expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
      },
    );

    it.each(ACTING_KEYS)(
      `[T12][F04] ${mode} call: a failure, the key %s, which acts, a failure: the second failure is a first one again`,
      async (key) => {
        const c = await linkedCall(mode);
        expect(keypad.resolve('linked', mode, key).kind, 'the key acts').toBe('action');
        expect(await fails(c, INVALID)).toBe(SORRY_FIRST);
        expect(await pressKey(c.h, key), 'the key says something').not.toEqual([]);
        expect(await fails(c, INVALID)).toBe(SORRY_FIRST);
      },
    );

    it(`[T12][F04] ${mode} call: a failure, star twice (speech paused and resumed), a failure: the second is a first one again`, async () => {
      const c = await linkedCall(mode);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      await pressKey(c.h, '*');
      await pressKey(c.h, '*');
      expect(c.h.callSession.paused()).toBe(false);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
    });
  }
});

describe('[T12][F04] what leaves the row as it is', () => {
  for (const mode of MODES) {
    it(`[T12][F04] ${mode} call: a failure, a key with no action, a failure: the second failure is the second, and names the keys`, async () => {
      const c = await linkedCall(mode);
      expect(keypad.resolve('linked', mode, '1').kind, 'the key has no action').toBe('noAction');
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      expect(await pressKey(c.h, '1')).toEqual([noActionWords(keypad.table('linked', mode))]);
      expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_KEYS);
    });

    it(`[T12][F04] ${mode} call: a failure, words that are dropped, a failure: the second failure is the second`, async () => {
      const c = await linkedCall(mode);
      expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
      expect(await says(c, DROPPED), 'nothing is said for dropped words').toEqual([]);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_KEYS);
    });

    it(`[T12][F04] ${mode} call: a key with no action does not start a row either: the failure after it is a first one`, async () => {
      const c = await linkedCall(mode);
      await pressKey(c.h, '1');
      await pressKey(c.h, '1');
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
    });
  }
});

describe('[T06][T12][F04] a confirmation opening and ending between two failures', () => {
  /** Ways in which a confirmation that waits ends with nothing sent. */
  const ENDS: readonly { readonly how: string; readonly end: (c: Call) => Promise<void> }[] = [
    {
      how: 'cancelled with 2',
      end: async (c) => {
        await pressKey(c.h, '2');
      },
    },
    {
      how: 'cancelled with a spoken no',
      end: async (c) => {
        await c.h.utter('No.');
        await c.h.settle();
        c.h.fresh();
      },
    },
  ];

  it.each(ENDS)(
    '[T06][T12][F04] a failure, a request read back and $how, a failure: the second failure is a first one again',
    async ({ end }) => {
      const c = await linkedCall('staffed');
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      await end(c);
      expect(c.h.callSession.gate.pending(), 'the confirmation ended').toBeNull();
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
      expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
    },
  );

  it.each(ENDS)(
    '[T06][T12][F04] a failure while a request waits counts for that confirmation alone: after it was $how, the next failure of the call is a first one',
    async ({ end }) => {
      const c = await linkedCall('staffed');
      const question = draftReadback(await draftRemoval(c.h));
      await hearToTheEnd(c.h);
      // The line names no key, and the question follows: the first such answer, so without its keys.
      expect(await says(c, TIMEOUT.resolution)).toEqual([SORRY_ALONE, question]);
      await hearToTheEnd(c.h);
      await end(c);
      expect(c.h.callSession.gate.pending(), 'the confirmation ended').toBeNull();
      expect(await fails(c, TIMEOUT)).toBe(SORRY_FIRST);
      expect(await fails(c, TIMEOUT)).toBe(SORRY_KEYS);
    },
  );

  it('[T06][T12][F04] a failure of the call before a request is read back is no failure of that confirmation: the first answer there that comes to nothing gets the question without its keys, and the second with them', async () => {
    const c = await linkedCall('staffed');
    expect(await fails(c, UNSUPPORTED)).toBe(CANNOT_HELP_FIRST);
    const facts = await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    expect(await says(c, TIMEOUT.resolution)).toEqual([SORRY_ALONE, draftReadback(facts)]);
    await hearToTheEnd(c.h);
    expect(await says(c, TIMEOUT.resolution)).toEqual([
      SORRY_ALONE,
      draftReadback(facts, ANSWER_KEYS),
    ]);
    expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
  });

  it('[T06][T12][F04] a second 6 while an offer to withdraw waits is no answer that came to nothing: the first one after it gets the question without its keys, and the second with them', async () => {
    const c = await linkedCall('staffed');
    await sendRemoval(c.h);
    const { item } = lineOf(c.h, COFFEE);
    const offer = withdrawOffer(item);
    expect(await pressKey(c.h, '6')).toEqual([statusForSix(c.h), offer]);
    expect(await pressKey(c.h, '6'), 'a key the offer does not take').toEqual([]);
    expect(await says(c, TIMEOUT.resolution)).toEqual([SORRY_ALONE, offer]);
    expect(await says(c, TIMEOUT.resolution)).toEqual([
      SORRY_ALONE,
      withdrawOffer(item, ANSWER_KEYS),
    ]);
  });

  it('[T06][T12][F04] a model that takes too long while an offer to withdraw waits, heard to its end: the first such answer gets the question without its keys, and the second with them', async () => {
    const h = await staffedCall();
    h.intents.script('It takes too long.', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 60_000,
    });
    h.intents.script('It takes too long.', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 60_000,
    });
    await sendRemoval(h);
    const { item } = lineOf(h, COFFEE);
    const offer = withdrawOffer(item);
    expect(await pressKey(h, '6')).toEqual([statusForSix(h), offer]);
    await h.armReadback();
    expect(await pressKey(h, '6'), 'a second 6').toEqual([]);
    h.speak('It takes too long.');
    await h.settle(20_000);
    expect(h.fresh()).toEqual([SORRY_ALONE, offer]);
    await h.armReadback();
    h.speak('It takes too long.');
    await h.settle(20_000);
    expect(h.fresh(), 'the second in a row').toEqual([
      SORRY_ALONE,
      withdrawOffer(item, ANSWER_KEYS),
    ]);
    expect(h.fakes.requests.sent(), 'still one request, not withdrawn').toHaveLength(1);
    expect(h.fakes.request.open(), 'the request is still open').not.toBeNull();
  });

  it('[T06][T12][F04] each confirmation has its own count: answers that came to nothing while a request waited do not count for the offer to withdraw it', async () => {
    const c = await linkedCall('staffed');
    const facts = await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    expect(await says(c, TIMEOUT.resolution)).toEqual([SORRY_ALONE, draftReadback(facts)]);
    await hearToTheEnd(c.h);
    expect(await says(c, TIMEOUT.resolution)).toEqual([
      SORRY_ALONE,
      draftReadback(facts, ANSWER_KEYS),
    ]);
    await hearToTheEnd(c.h);
    expect(await pressKey(c.h, '1'), 'the request is sent').toHaveLength(1);
    expect(c.h.fakes.requests.sent()).toHaveLength(1);
    c.h.tracker.finish();
    const { item } = lineOf(c.h, COFFEE);
    const offer = withdrawOffer(item);
    expect(await pressKey(c.h, '6')).toEqual([statusForSix(c.h), offer]);
    expect(await says(c, TIMEOUT.resolution)).toEqual([SORRY_ALONE, offer]);
    expect(await says(c, TIMEOUT.resolution)).toEqual([
      SORRY_ALONE,
      withdrawOffer(item, ANSWER_KEYS),
    ]);
  });
});

describe('[T12][F04] the model itself fails: the same rule, with no draft and no card', () => {
  const MODEL_FAILURES: readonly IntentFailure[] = ['timeout', 'unavailable', 'invalid'];
  const WORDS = ['Take off the second thing.', 'Make the first one two.', 'Is that the one?'];

  for (const mode of MODES) {
    it.each(MODEL_FAILURES)(
      `[T12][F04] ${mode} call, the model failing with %s: the first prompt names no key, the second in a row gives the keypad options, and after a turn that was understood the next is a first one again`,
      async (failure) => {
        const h = mode === 'solo' ? await soloCall() : await staffedCall();
        const [one, two, three] = WORDS;
        for (const words of WORDS) h.intents.script(words, { kind: 'failure', failure });
        h.intents.script('What is my total?', {
          kind: 'intent',
          intent: { kind: 'query', field: 'total' },
        });
        expect(await sayWords(h, one ?? '')).toEqual([SORRY_FIRST]);
        nothingCame(h);
        expect(await sayWords(h, two ?? '')).toEqual([SORRY_KEYS]);
        nothingCame(h);
        expect(await sayWords(h, 'What is my total?')).toEqual([
          queryAnswer(h.fakes.query.view(), { field: 'total' }),
        ]);
        expect(await sayWords(h, three ?? '')).toEqual([SORRY_FIRST]);
        nothingCame(h);
      },
    );
  }

  it('[T12][F04] a sound that ended a question, with no words after it, is a failure of the row like any other', async () => {
    const h = await staffedCall();
    h.intents.script('Take off the second thing.', { kind: 'failure', failure: 'timeout' });
    h.intents.script('What is the total?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    expect(await sayWords(h, 'Take off the second thing.')).toEqual([SORRY_FIRST]);
    // The question is cut off by a sound, and no words follow it.
    h.speak('What is the total?');
    await h.settle(500);
    h.interrupt();
    await h.settle(AFTER_MS);
    expect(h.fresh(), 'the second failure in a row').toEqual([NOT_CAUGHT_KEYS]);

    const alone = await staffedCall();
    alone.intents.script('What is the total?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    alone.speak('What is the total?');
    await alone.settle(500);
    alone.interrupt();
    await alone.settle(AFTER_MS);
    expect(alone.fresh(), 'the first failure').toEqual([NOT_CAUGHT_FIRST]);
    alone.intents.script('Take off the second thing.', { kind: 'failure', failure: 'timeout' });
    expect(await sayWords(alone, 'Take off the second thing.')).toEqual([SORRY_KEYS]);
  });
});
