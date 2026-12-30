import { afterEach, describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  inbound,
  prompt,
  type Wire,
} from '../../session/playback/test-support.js';
import { CODE, LANE } from '../pairing/test-support.js';
import { conversationHarness, type ConversationHarness } from './test-support.js';
import { CONNECTED, SAY_AGAIN, SAY_AGAIN_WITH_KEYS, SOLO_STARTED } from './words.js';

/*
 * The first words after the call reached its basket, by the time at which they come
 * (docs/FEATURES.md, section 8 "Before pairing"; docs/TEST_PLAN.md, T15): through the real
 * conversation, its real dialogs and a real call session over fake facades. The messages are handed
 * to the session as they are, with no help from the harness: the times here are what is tested.
 */

/** Four words that no fixed line of a log holds, and what no log line may hold of them. */
const CHATTER = 'marmalade with two gherkins';
const CHATTER_WORDS = /marmalade|gherkins/i;
const TOTAL_QUESTION = 'What is my total?';
/**
 * How long after the link four words come at the earliest that are used for their reported start.
 * Words from before the link can come until then.
 */
const CERTAIN_MS = 4_920;
/** Times at which words may come of which nothing shows when they began, up to an hour. */
const WHENEVER = [4_399, 4_400, CERTAIN_MS, 60_000, 3_600_000];
/** From the words of one sentence to the first report of a start that is certainly of the next. */
const HANDED_OVER_MS = 2_520;
/** An unfinished prompt that reports the start of what the caller says. */
const STARTED: Wire = { ...prompt('marmalade', false), turnState: 'start' };
/** Lines among which the caller is asked to say the words again, in either form of that line. */
const ASKED_AGAIN: unknown = expect.arrayContaining([
  expect.stringMatching(/^I did not catch that\./),
]);

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    expect(h.capture.textWithoutLoggerNumbers(), 'a log line holds the words').not.toMatch(
      CHATTER_WORDS,
    );
  }
});

interface JustReached {
  readonly h: ConversationHarness;
  /** One message, so many milliseconds after the call reached its basket. */
  at(ms: number, wire: Wire): void;
  /** One final prompt then, and every line that comes at once. */
  says(ms: number, words: string): Promise<string[]>;
}

type Reach = (h: ConversationHarness) => string;

/** The cashier accepts a caller who gave the code and pressed 1. */
const byAccept: Reach = (h) => {
  h.fakes.pairing.accept();
  return CONNECTED;
};
/** 1 at the welcome starts a demo. */
const byDemoKey: Reach = (h) => {
  h.press('1');
  return SOLO_STARTED;
};

const WAYS = [
  { basket: 'the link to a lane', reach: byAccept, before: ['2', CODE, '1'] },
  { basket: 'the start of a demo', reach: byDemoKey, before: [] },
] as const;

async function justReached({ reach, before }: (typeof WAYS)[number]): Promise<JustReached> {
  const h = conversationHarness({ pairing: { code: CODE, lane: LANE } });
  callsOfThisTest.push(h);
  await h.settle();
  for (const keys of before) {
    h.press(keys);
    await h.settle();
  }
  h.fresh();
  const line = reach(h);
  const moment = h.scheduler.now();
  await h.settle();
  expect(h.fresh()).toEqual([line]);
  expect(h.scheduler.now(), 'no time has passed since').toBe(moment);
  const on: JustReached = {
    h,
    at(ms, wire) {
      h.scheduler.advanceBy(moment + ms - h.scheduler.now());
      h.callSession.onMessage(inbound(wire));
    },
    async says(ms, words) {
      on.at(ms, prompt(words));
      await h.settle();
      return h.fresh();
    },
  };
  return on;
}

/** How many utterances the resolver was handed. */
const resolved = (h: ConversationHarness): number =>
  h.trace.filter((entry) => entry === 'resolver.resolve').length;

/** How many log lines say that words were not used. */
const notUsed = (h: ConversationHarness): number =>
  h.capture.records().filter(({ event }) => event === 'speechBegunBefore').length;

/**
 * The caller was asked for these words again, for the first time on the call or for the one given,
 * and nothing said so far went to the resolver or to the model. The first time the line says to
 * say it again and names no key; from the second in a row it has the keypad options.
 */
function expectNotUsed(h: ConversationHarness, lines: readonly string[], times = 1): void {
  expect(lines).toEqual([times === 1 ? SAY_AGAIN : SAY_AGAIN_WITH_KEYS]);
  expect(resolved(h), 'utterances handed to the resolver').toBe(0);
  expect(h.intents.calls, 'requests to the language model').toBe(0);
  expect(notUsed(h)).toBe(times);
}

describe.each(WAYS)('[T15] the first words after $basket', (way) => {
  it('[T15][F01] with no sign of speech at all they are not used, however late they come', async () => {
    for (const ms of WHENEVER) {
      const on = await justReached(way);
      expectNotUsed(on.h, await on.says(ms, CHATTER));
    }
  });

  it.each([
    ['the event that the caller began to speak', CALLER_ON],
    ['an unfinished prompt with the start', STARTED],
  ])(
    '[T15][F01] with a start inside the guard window, by %s, they are not used however late they come, and with one at its end they are',
    async (_name, start) => {
      for (const ms of [1_100, ...WHENEVER]) {
        const inside = await justReached(way);
        inside.at(299, start);
        expectNotUsed(inside.h, await inside.says(ms, CHATTER));
      }

      const after = await justReached(way);
      after.at(300, start);
      expect(await after.says(CERTAIN_MS, CHATTER)).not.toEqual(ASKED_AGAIN);
      expect(resolved(after.h)).toBe(1);
      expect(notUsed(after.h)).toBe(0);
    },
  );

  it('[T15][F01] with a start in time they are not used when they come so soon that they can be from before it, and the start of a later sound', async () => {
    for (const ms of [1_100, CERTAIN_MS - 1]) {
      const on = await justReached(way);
      on.at(300, CALLER_ON);
      expectNotUsed(on.h, await on.says(ms, CHATTER));
    }
  });

  it('[T15][F01] with their first sign together with them they are not used, though it came after the guard window', async () => {
    for (const ms of [1_100, CERTAIN_MS, 60_000]) {
      const on = await justReached(way);
      on.at(ms - 2, CALLER_ON);
      expectNotUsed(on.h, await on.says(ms, CHATTER));
    }
  });

  it.each([
    ['a partial prompt', prompt('marmalade', false)],
    ['an interruption by the caller’s voice', INTERRUPT],
    ['the event that the caller stopped speaking', CALLER_OFF],
  ])(
    '[T15][F01] with %s as their first sign they are not used, however late they come, though the event that the caller began to speak follows it',
    async (_name, sign) => {
      for (const ms of WHENEVER) {
        const on = await justReached(way);
        on.at(300, sign);
        on.at(400, CALLER_ON);
        expectNotUsed(on.h, await on.says(ms, CHATTER));
      }
    },
  );

  it('[T15][F01] the caller is asked once when those words came 2,520 ms after it or later: the next words are used however soon they come, with a sign or with none', async () => {
    for (const signs of [[], [CALLER_ON]]) {
      const on = await justReached(way);
      expectNotUsed(on.h, await on.says(HANDED_OVER_MS, CHATTER));
      for (const sign of signs) on.at(HANDED_OVER_MS + 1, sign);
      const lines = await on.says(HANDED_OVER_MS + 1, TOTAL_QUESTION);
      expect(lines.length, 'the caller is answered').toBeGreaterThan(0);
      expect(lines).not.toEqual(ASKED_AGAIN);
      expect(resolved(on.h)).toBe(1);
      expect(notUsed(on.h), 'nothing more is logged of it').toBe(1);
    }
  });

  it('[T15][F01] when those words came sooner than that the next ones are not used either, with a sign or with none: the caller is asked twice, the second time with the keypad options, and words begun well after that are used', async () => {
    for (const first of [100, 299, 300, HANDED_OVER_MS - 1]) {
      for (const signs of [[], [CALLER_ON]]) {
        const on = await justReached(way);
        expectNotUsed(on.h, await on.says(first, CHATTER));
        for (const sign of signs) on.at(first + 1, sign);
        expectNotUsed(on.h, await on.says(first + 100, CHATTER), 2);
        on.at(first + 100 + HANDED_OVER_MS, CALLER_ON);
        const lines = await on.says(first + 100 + CERTAIN_MS, TOTAL_QUESTION);
        expect(lines.length, 'the caller is answered').toBeGreaterThan(0);
        expect(lines).not.toEqual(ASKED_AGAIN);
        expect(resolved(on.h)).toBe(1);
        expect(notUsed(on.h), 'nothing more is logged of it').toBe(2);
      }
    }
  });

  it('[T15][F01] speech paused and resumed in between makes them no newer, and words dropped in the pause count as words that came', async () => {
    const resumed = await justReached(way);
    resumed.h.press('**');
    await resumed.h.settle();
    resumed.h.fresh();
    resumed.at(299, CALLER_ON);
    expectNotUsed(resumed.h, await resumed.says(CERTAIN_MS, CHATTER));

    for (const [ms, used] of [
      [HANDED_OVER_MS - 1, 0],
      [HANDED_OVER_MS, 1],
    ] as const) {
      const dropped = await justReached(way);
      dropped.h.press('*');
      await dropped.h.settle();
      dropped.h.fresh();
      expect(await dropped.says(ms, CHATTER), 'nothing is said for words while paused').toEqual([]);
      expect(notUsed(dropped.h)).toBe(0);
      dropped.h.press('*');
      await dropped.h.settle();
      dropped.h.fresh();
      const lines = await dropped.says(ms + 100, TOTAL_QUESTION);
      if (used === 0) expectNotUsed(dropped.h, lines);
      else expect(lines).not.toEqual(ASKED_AGAIN);
      expect(resolved(dropped.h)).toBe(used);
    }
  });
});
