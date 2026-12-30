import { describe, expect, it } from 'vitest';

import { relayFrame } from '../../support/mock-relay-caller/index.js';
import {
  APPLIED,
  ITEMS,
  KEY_AFTER_INTERRUPTION,
  OFFER_STOPPED,
  ON_SCREEN,
  READBACK_STOPPED,
  SENDING,
  TWO_PACKETS_SHOWN,
  withdrawn,
} from './helpers/index.js';
import { KINDS, REFUSED, asksAgain, type Kind } from './t06-spoken-support.js';
import {
  FRAMES,
  GUARD_MS,
  LAST_SENTENCE_MS,
  YES_COUNTS_MS,
  YES_MS,
  expectDoneOnce,
  expectNothingDone,
  later,
  play,
  questionSent,
  type At,
  type Frame,
  type Reported,
} from './t06-yes-by-time-support.js';

/*
 * When a spoken yes counts, on the app the server runs, up to the card on the cashier's screen
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, sections 6.5 and 6.8). With the event tracker the time
 * of the words decides, held against the end of the question itself. With the tracker a server has
 * when nothing is set, no yes ever counts. Each order that brings nothing has one beside it in which
 * one thing differs and one card comes. Nothing here is evidence for a phone call.
 */

const OUTCOME: Readonly<Record<Kind, readonly string[]>> = {
  draft: [SENDING, ON_SCREEN],
  withdrawal: [withdrawn('instant coffee', TWO_PACKETS_SHOWN)],
};
const HOW_TO_ANSWER: Readonly<Record<Kind, string>> = {
  draft: ' Please say yes to send it, or no to cancel it.',
  withdrawal: ' Please say yes to withdraw it, or no to keep it.',
};
const TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};

/** The line for a key between an interrupted reading and the next one. */
const KEY_DID_NOT_COUNT: Readonly<Record<Kind, string>> = {
  draft: KEY_AFTER_INTERRUPTION,
  withdrawal:
    'The message was interrupted, so that key did not count. Your request was not withdrawn.',
};
/** The line after the third interrupted reading. */
const STOPPED: Readonly<Record<Kind, string>> = {
  draft: READBACK_STOPPED,
  withdrawal: OFFER_STOPPED,
};

const at = (time: number, frame: Frame): At => ({ at: time, frame });
const yes = (time: number): At => at(time, FRAMES.yes);

const COUNTS = YES_COUNTS_MS['every sentence'];
/** An utterance that began just before the moment: its beginning, and its words at the latest. */
const BEGUN = GUARD_MS - LAST_SENTENCE_MS - 1;
const ITS_WORDS = BEGUN + YES_MS;
/** The gate has armed, and the words have not come. */
const ARMED = GUARD_MS + 50;

describe.each(KINDS)('[T06] a %s on the real app: a yes after the message', (kind) => {
  it.each([1_550, 2_000, 2_250])(
    '[T06] %i ms after the end of the message, with its only sign 2 ms before its words or with none: once each',
    async (after) => {
      for (const signs of [[], [at(after - 2, FRAMES.callerBegins)]]) {
        const call = await questionSent(kind);
        expect(call.caller.lines().at(-1), 'one sentence after the question').toMatch(
          new RegExp(`\\?${HOW_TO_ANSWER[kind]}$`),
        );
        expect(await play(call, [...signs, yes(after)])).toEqual(OUTCOME[kind]);
        expectDoneOnce(call, 'the yes');
      }
    },
  );

  it.each(Object.entries(YES_COUNTS_MS) as [Reported, number][])(
    '[T06] with %s reported, a yes one millisecond before %i ms after the end does nothing, and one at that time counts once',
    async (reported, countsMs) => {
      const early = await questionSent(kind);
      const said = await play(early, [yes(countsMs - 1)], { reported });
      expect(said[0]).toBe(TOO_EARLY[kind]);
      expect(asksAgain(said, kind)).toBe(true);
      expectNothingDone(early, 'one millisecond before');
      // The new reading is played as the first one was, and a yes to it counts in its turn.
      expect(await play(early, [yes(COUNTS)], { lines: said })).toEqual(OUTCOME[kind]);
      expectDoneOnce(early, 'a yes to the new reading');

      const inTime = await questionSent(kind);
      expect(await play(inTime, [yes(countsMs)], { reported })).toEqual(OUTCOME[kind]);
      expectDoneOnce(inTime, 'at its time');
    },
  );

  it('[T06] a 1 straight after the guard window counts once, and a yes after it does nothing more', async () => {
    const call = await questionSent(kind);
    const said = await play(call, [at(GUARD_MS, FRAMES.one), yes(COUNTS), yes(COUNTS + 4_000)]);
    expect(said.slice(0, OUTCOME[kind].length)).toEqual(OUTCOME[kind]);
    expectDoneOnce(call, 'the 1 and two yeses');
  });

  it('[T06] a 1 one millisecond before the guard window is over does nothing', async () => {
    const call = await questionSent(kind);
    await play(call, [at(GUARD_MS - 1, FRAMES.one)]);
    expectNothingDone(call, 'the 1');
  });
});

describe.each(KINDS)('[T06] a %s on the real app: a yes begun before the moment', (kind) => {
  const begins = at(BEGUN, FRAMES.callerBegins);
  const ORDERS: readonly (readonly [
    title: string,
    early: readonly At[],
    twin: readonly At[],
    why: string,
  ])[] = [
    ['reported by nothing', [yes(ITS_WORDS)], [yes(COUNTS)], 'one millisecond later'],
    [
      'with a second sound reported before its words',
      [begins, at(ARMED, FRAMES.callerBegins), yes(ITS_WORDS)],
      [at(ARMED, FRAMES.callerBegins), yes(COUNTS)],
      'begun after the moment',
    ],
    [
      'reported late, just before its words',
      [at(ITS_WORDS - 2, FRAMES.callerBegins), yes(ITS_WORDS)],
      [at(COUNTS - 2, FRAMES.callerBegins), yes(COUNTS)],
      'one millisecond later',
    ],
    [
      'with unfinished words marked "interim" in between',
      [at(ARMED, FRAMES.interim), yes(ITS_WORDS)],
      [at(ARMED, FRAMES.interim), yes(COUNTS)],
      'one millisecond later',
    ],
    [
      'with unfinished words marked "start" in between',
      [at(ARMED, FRAMES.start), yes(ITS_WORDS)],
      [at(ARMED, FRAMES.start), yes(COUNTS)],
      'one millisecond later',
    ],
    [
      'with "um" as a final prompt of its own and then a second sound',
      [begins, at(ARMED, FRAMES.um), at(ARMED + 50, FRAMES.callerBegins), yes(ITS_WORDS)],
      [at(ARMED + 50, FRAMES.callerBegins), yes(COUNTS)],
      'without "um", begun after the moment',
    ],
    [
      'with a final prompt without words in between',
      [begins, at(ARMED, FRAMES.noWords), at(ARMED + 50, FRAMES.callerBegins), yes(ITS_WORDS)],
      // The call asks to say it again for such a prompt, so no yes right after one can count.
      [at(ARMED + 50, FRAMES.callerBegins), yes(COUNTS)],
      'without that prompt, begun after the moment',
    ],
    [
      'with a key 5 in between',
      [begins, at(ARMED, FRAMES.five), yes(ITS_WORDS)],
      [yes(COUNTS)],
      'without the key, begun after the moment',
    ],
  ];

  it.each(ORDERS)('[T06] %s: nothing comes of it', async (_title, early, twin, why) => {
    const call = await questionSent(kind);
    await play(call, early);
    expectNothingDone(call, 'the yes');
    await call.world.pass(3_000);
    call.caller.heard();
    expectNothingDone(call, 'the time after it');

    const other = await questionSent(kind);
    expect(await play(other, twin)).toEqual(OUTCOME[kind]);
    expectDoneOnce(other, why);
  });

  it('[T06] a finish that is taken back after the end of the question was known: a yes in good time does nothing', async () => {
    const call = await questionSent(kind);
    await play(call, [at(ARMED, FRAMES.callStops), yes(COUNTS + 500)]);
    expectNothingDone(call, 'the yes');
    const other = await questionSent(kind);
    expect(await play(other, [yes(COUNTS + 500)])).toEqual(OUTCOME[kind]);
    expectDoneOnce(other, 'without the second report');
  });
});

describe.each(KINDS)(
  '[T06] a %s on the real app: unfinished words in the last guard window',
  (kind) => {
    /** The unfinished words, so long after the message, and when the message is then read again. */
    const CUT = 150;
    const AGAIN = CUT + 5_000;
    const cut = at(CUT, FRAMES.interim);

    it.each([0, CUT, GUARD_MS - 1])(
      '[T06] %i ms after the message: a yes at its time does it once, and the reading that waited is never said and brings nothing more',
      async (after) => {
        const call = await questionSent(kind);
        const said = await play(call, [at(after, FRAMES.interim), yes(COUNTS)]);
        expect(said).toEqual(OUTCOME[kind]);
        expectDoneOnce(call, 'the yes');
        await later(call, 10, FRAMES.one);
        const since = [
          ...(await later(call, AGAIN)),
          ...(await later(call, 5_000, FRAMES.yes)),
          ...(await later(call, 10_000)),
        ];
        expect(asksAgain(since, kind), since.join(' ')).toBe(false);
        expectDoneOnce(call, 'the 1 and the yes after it');
      },
    );

    it('[T06] a yes 1 ms before its time does nothing, the caller hears that it came too early, and a yes to the new reading counts once', async () => {
      const call = await questionSent(kind);
      const said = await play(call, [cut, yes(COUNTS - 1)]);
      expect(said[0]).toBe(TOO_EARLY[kind]);
      expect(asksAgain(said, kind)).toBe(true);
      expectNothingDone(call, 'the yes');
      expect(await play(call, [yes(COUNTS)], { lines: said })).toEqual(OUTCOME[kind]);
      expectDoneOnce(call, 'a yes to the new reading');
    });

    it('[T06] a no does nothing but cancel', async () => {
      const call = await questionSent(kind);
      const said = await play(call, [cut, at(COUNTS, relayFrame('promptFinal', { text: 'No.' }))]);
      expect(said).toEqual([REFUSED[kind]]);
      const since = await later(call, AGAIN + 5_000);
      expect(asksAgain(since, kind)).toBe(false);
      expectNothingDone(call, 'the no');
    });

    it.each([GUARD_MS, GUARD_MS + 100])(
      '[T06] a 1 %i ms after the message does not count: the caller hears why, the message is read again, and a fresh 1 after that counts once',
      async (when) => {
        const call = await questionSent(kind);
        await play(call, [cut, at(when, FRAMES.one)]);
        const { scheduler } = call.world;
        const endedAt = scheduler.now() - when;
        const why = await later(call, 800);
        expect(why).toEqual([KEY_DID_NOT_COUNT[kind]]);
        expectNothingDone(call, 'the 1');
        // That line is heard to its end before the message is read again.
        expect(await play(call, [], { lines: why })).toEqual([]);
        expect(await later(call, endedAt + AGAIN - 1 - scheduler.now())).toEqual([]);
        const again = await later(call, 1);
        expect(again).toHaveLength(1);
        expect(asksAgain(again, kind)).toBe(true);
        const fresh = await play(call, [at(GUARD_MS, FRAMES.one)], { lines: again });
        expect(fresh).toEqual(OUTCOME[kind]);
        expectDoneOnce(call, 'a fresh 1');
      },
    );

    const BETWEEN: readonly (readonly [string, readonly At[]])[] = [
      ['the finish was taken back in the guard window', [at(CUT + 50, FRAMES.callStops)]],
      ['the finish was taken back after it', [at(ARMED, FRAMES.callStops)]],
      ['the message was reported cut off in the guard window', [at(CUT + 50, FRAMES.interrupt)]],
      ['the message was reported cut off after it', [at(ARMED, FRAMES.interrupt)]],
      ['a 1 did not count in the guard window', [at(CUT + 50, FRAMES.one)]],
      ['a 1 did not count after it', [at(ARMED, FRAMES.one)]],
    ];
    it.each(BETWEEN)(
      '[T06] %s before the yes: nothing comes of the yes',
      async (_title, between) => {
        const call = await questionSent(kind);
        await play(call, [cut, ...between, yes(COUNTS)]);
        expectNothingDone(call, 'the yes');
        await later(call, 3_000);
        expectNothingDone(call, 'the time after it');
      },
    );

    it('[T06] the message was sent again before the yes, and nothing of it was played: nothing comes of the yes, and 1 ms sooner it counts once', async () => {
      const call = await questionSent(kind);
      await play(call, [cut]);
      const again = await later(call, AGAIN - CUT);
      expect(asksAgain(again, kind), again.join(' ')).toBe(true);
      await later(call, 0, FRAMES.yes);
      expectNothingDone(call, 'a yes to a reading that was not heard');

      const other = await questionSent(kind);
      await play(other, [cut]);
      expect(await later(other, AGAIN - CUT - 1, FRAMES.yes)).toEqual(OUTCOME[kind]);
      expectDoneOnce(other, 'just before the new reading');
    });

    it.each([
      ['before', COUNTS - CUT],
      ['after', AGAIN - CUT + 1_000],
    ])(
      '[T06] the third reading in a row was lost to them: nothing comes of a yes %s the call has said that it stops',
      async (when, wait) => {
        const call = await questionSent(kind);
        let lines = call.caller.relay.unheard();
        for (const lost of [1, 2]) {
          await play(call, [cut], { lines });
          lines = await later(call, AGAIN - CUT);
          expect(asksAgain(lines, kind), `reading ${String(lost + 1)}`).toBe(true);
        }
        await play(call, [cut], { lines });
        const said = await later(call, wait);
        expect(said).toEqual(when === 'after' ? [STOPPED[kind]] : []);
        await later(call, 0, FRAMES.yes);
        expectNothingDone(call, 'the yes');
      },
    );
  },
);

describe('[T06] a request on the real app: the bill line changes after unfinished words in the last guard window', () => {
  it('[T06] nothing comes of a yes at its time, and without the change it sends one card', async () => {
    for (const changes of [true, false]) {
      const call = await questionSent('draft');
      const { cashier } = call;
      if (cashier === null) throw new Error('This call has a cashier.');
      await play(call, [at(150, FRAMES.interim)]);
      if (changes) expect(await cashier.setQuantity(ITEMS.coffee, 3)).toEqual(APPLIED);
      const said = await later(call, 4_000, FRAMES.yes);
      if (changes) {
        await later(call, 5_000);
        expectNothingDone(call, 'the yes');
      } else {
        expect(said).toEqual(OUTCOME.draft);
        expectDoneOnce(call, 'the yes');
      }
    }
  });
});

describe('[T06] a request on the real app with no tracker set', () => {
  it.each([COUNTS, YES_COUNTS_MS['the question and the sentence after it as one'], 4_800, 20_000])(
    '[T06] a yes %i ms after the end of the message sends nothing: no message is ever known to have been heard',
    async (after) => {
      const call = await questionSent('draft', { tracker: 'default' });
      await play(call, [yes(after)]);
      expectNothingDone(call, 'the yes');
      const other = await questionSent('draft');
      await play(other, [yes(after)]);
      expectDoneOnce(other, 'the same with the event tracker');
    },
  );
});
