import { describe, expect, it } from 'vitest';

import { MAX_OUTCOME_REPLAYS } from '../../session/queue/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  prompt,
  type Wire,
} from '../../session/playback/test-support.js';
import {
  callUnderWay,
  type CallThatReads,
  type ReadingCallOptions,
} from '../reading/in-a-call/test-support.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { BREAD, COFFEE, RICE, TEA, draftRemoval } from './key-lines-support.js';

/*
 * The line at Ready, cut off before its end, in whole calls that read their bill (docs/FEATURES.md,
 * F03, F06 and sections 6.5 and 6.6; docs/TEST_PLAN.md, T01, T02, T05 and T06). A line that was cut off
 * has told nothing, so it is said again after the quiet window, from the bill as it is then, until the
 * caller has answered it, wants no more of it, or has heard it. With a playback tracker that reports
 * the cut, and with one that reports nothing, as on a phone call, where the estimate alone says what was
 * over.
 *
 * The sample bill has five units of four items, for one thousand one hundred forty rupees.
 */

const READY = 'Your basket is marked ready for checkout.';
const NO_LONGER =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const UNITS = 'Four different items are on your bill, five units in all.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const WITHOUT_TEA = 'Your current total is nine hundred eighty rupees.';
const EVERY_ITEM = 'Shall I read every item?';
const LINE = `${READY} ${UNITS} ${TOTAL} ${EVERY_ITEM}`;
const FIRST_PART = /^Instant coffee, two packets/u;
const DEMO_OVER = /^The solo demo is finished/u;

const QUIET_MS = 1_500;

const TRACKERS = ['event', 'failClosed'] as const;
type Tracker = (typeof TRACKERS)[number];
/** Each of these with each tracker. */
const withEach = (...inputs: readonly string[]): (readonly [Tracker, string])[] =>
  TRACKERS.flatMap((tracker) => inputs.map((input) => [tracker, input] as const));

/** The caller's voice cuts off what is being said, and these words of theirs follow, if any. */
const voice = (...words: readonly Wire[]): Wire[] => [CALLER_ON, ...cutOff(), CALLER_OFF, ...words];
const COUGH = voice();

const marksReady = ({ h }: CallThatReads): void => {
  h.fakes.register.setState('READY');
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
};
const edits = ({ h }: CallThatReads, edit: () => void): void => {
  h.fakes.register.setState('SCANNING');
  edit();
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
};
const takesTeaOff = (call: CallThatReads): void => {
  edits(call, () => call.h.fakes.register.setQuantity(TEA, 0));
};

/** A second of the line that was sent last is played. */
async function played(call: CallThatReads, ms = 1_000): Promise<void> {
  await call.h.settle();
  call.hear(SPEECH_ON);
  await call.h.settle(ms);
}

/** A call whose cashier has marked the basket ready, and whose line says so: a second of it is played. */
async function saying(
  tracker: Tracker,
  options: Omit<ReadingCallOptions, 'tracker'> = {},
): Promise<CallThatReads> {
  const call = await callUnderWay({ ...options, tracker });
  marksReady(call);
  await played(call);
  expect(call.fresh()).toEqual([LINE]);
  return call;
}

describe('[F03][T05] the line at Ready is cut off', () => {
  it.each(TRACKERS)(
    '[F03][T05] %s tracker, by a cough: it comes again once after the quiet, whole, and its question is answered as ever',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(QUIET_MS - 100);
      expect(call.fresh(), 'within the quiet').toEqual([]);
      expect(await call.heardOut()).toEqual([LINE]);
      await call.h.utter('Yes.', 4_000);
      await call.h.settle();
      expect(call.fresh()).toEqual([expect.stringMatching(FIRST_PART)]);
    },
  );

  it('[T06][F05] by a second yes in the same breath as the one to a request: nothing is read for it, and the line comes again', async () => {
    const call = await callUnderWay({ tracker: 'scripted' });
    const { h } = call;
    h.fresh();
    await draftRemoval(h);
    await h.armReadback();
    marksReady(call);
    await h.settle(200);
    call.fresh();
    await h.utter('Yes.');
    await h.settle();
    const [sending = '', line] = call.fresh();
    expect(line).toBe(LINE);
    call.hear(SPEECH_ON);
    await h.settle(300);
    call.hear(...voice(prompt('Yes.')));
    // The line before it was cut off too, and keeps its place.
    expect(await call.heardOut()).toEqual([sending, LINE]);
  });

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, by a cough, for a caller who wants nothing read: it comes again all the same',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      await call.h.utter('Stop reading.');
      await call.heardOut();
      marksReady(call);
      await played(call);
      expect(call.fresh()).toEqual([LINE]);
      call.hear(...COUGH);
      expect(await call.heardOut()).toEqual([LINE]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker: a cough after the line was heard to its end brings nothing',
    async (tracker) => {
      const call = await saying(tracker);
      await call.h.settle(15_000);
      call.hear(SPEECH_OFF);
      await call.h.settle(1_000);
      call.hear(...COUGH);
      expect(await call.heardOut()).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, cut off each time: it is said again as often as an outcome is, and no more',
    async (tracker) => {
      const call = await saying(tracker);
      for (let round = 0; round < MAX_OUTCOME_REPLAYS; round += 1) {
        call.hear(...COUGH);
        await call.h.settle(QUIET_MS + 500);
        expect(call.fresh(), `time ${String(round + 1)}`).toEqual([LINE]);
        await played(call);
      }
      call.hear(...COUGH);
      expect((await call.heardOut()).filter((text) => text.startsWith(READY))).toEqual([]);
    },
  );
});

describe('[T01][T05] what the line says as it comes again', () => {
  it.each(TRACKERS)(
    '[T01][T05][F03] %s tracker, the basket is edited meanwhile: it is not said again, and the caller, who may have heard it, hears that the review total no longer stands',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(200);
      takesTeaOff(call);
      const said = await call.heardOut();
      expect(said[0]).toBe(`${NO_LONGER} ${WITHOUT_TEA}`);
      expect(said.filter((text) => text.startsWith(READY))).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[T01][T05][F03] %s tracker, the basket is edited and marked ready again: the new line alone, with the bill as it is',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(200);
      edits(call, () => call.h.fakes.register.scan(BREAD));
      marksReady(call);
      const said = await call.heardOut();
      expect(said.filter((text) => text.startsWith(READY))).toEqual([
        expect.stringMatching(/six units in all\. Your current total is one thousand two hundred/u),
      ]);
    },
  );

  it.each(TRACKERS)(
    '[T05][F03] %s tracker, 3 pressed over it, and the platform reports the cut once the answer is on its way: the answer first, and then the line without the total',
    async (tracker) => {
      const call = await saying(tracker);
      call.h.press('3');
      await call.h.settle(5);
      call.hear(...cutOff());
      await call.h.settle();
      expect(call.fresh()).toEqual([TOTAL]);
      expect(await call.heardOut()).toEqual([`${READY} ${UNITS} ${EVERY_ITEM}`]);
    },
  );

  it.each(TRACKERS)(
    '[T05][F03] %s tracker, words over it that take the call three seconds: they are answered before it',
    async (tracker) => {
      let wait: (() => Promise<void>) | null = null;
      const call = await saying(tracker, {
        parts: (real) => ({
          ...real,
          resolver: {
            ...real.resolver,
            resolve: async () => {
              await wait?.();
              return { kind: 'query', question: { field: 'total' } };
            },
          },
        }),
      });
      wait = () =>
        new Promise((answer) => {
          call.h.scheduler.schedule(3_000, answer);
        });
      call.hear(...voice(prompt('And how much would all of that be?')));
      await call.h.settle(2_900);
      expect(call.fresh().filter((text) => text.startsWith(READY))).toEqual([]);
      expect(await call.heardOut()).toEqual([TOTAL, `${READY} ${UNITS} ${EVERY_ITEM}`]);
    },
  );

  it.each(TRACKERS)(
    '[T06][F05] %s tracker, a question is opened before it comes again: it waits for the answer',
    async (tracker) => {
      const call = await saying(tracker);
      const { h } = call;
      call.hear(...COUGH);
      h.fresh();
      await draftRemoval(h);
      call.hear(SPEECH_ON);
      await h.settle(9_000);
      call.hear(SPEECH_OFF);
      await h.settle(1_500);
      expect(call.fresh().filter((text) => text.startsWith(READY))).toEqual([]);
      expect(h.callSession.gate.pending()).not.toBeNull();
      h.press('2');
      const said = await call.heardOut();
      expect(said[0]).toBe('Request cancelled. Nothing was sent.');
      expect(said.filter((text) => text.startsWith(READY))).toHaveLength(1);
    },
  );
});

describe('[F03][T05] what ends it', () => {
  it.each(withEach('Yes.', 'No.', 'Stop.'))(
    '[F03][T05] %s tracker, "%s" after the cough, before it comes again: it does not come',
    async (tracker, words) => {
      const call = await saying(tracker);
      await call.h.settle(9_000);
      call.hear(...voice(prompt(words)));
      const said = await call.heardOut();
      expect(said.filter((text) => text.startsWith(READY))).toEqual([]);
      expect(said.some((text) => FIRST_PART.test(text))).toBe(words === 'Yes.');
      // To a question "stop" is a no.
      expect(said.includes('All right.')).toBe(words !== 'Yes.');
    },
  );

  it.each(withEach('7', 'Repeat.'))(
    '[F03][T05] %s tracker, heard again by "%s": whole, once, and not by itself after that',
    async (tracker, by) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(200);
      if (by === '7') call.h.press('7');
      else call.hear(prompt(by));
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE]);
      expect(await call.heardOut()).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker: "stop" in its first moment ends it too',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE]);
      // Nothing came of the line itself, so nobody has heard its question.
      call.hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('Stop.'));
      expect(await call.heardOut()).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, cut off before any of it was heard by words that come to nothing: it is said once, as any answer is then',
    async (tracker) => {
      const call = await callUnderWay({
        tracker,
        parts: (real) => ({
          ...real,
          resolver: {
            ...real.resolver,
            resolve: () => Promise.resolve({ kind: 'recover', reason: 'timeout' }),
          },
        }),
      });
      marksReady(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE]);
      call.hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('The thing over there.'));
      const said = await call.heardOut();
      expect(said.filter((text) => text.startsWith(READY))).toEqual([LINE]);
      expect(said).toHaveLength(2);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, heard to its end before: a repeat of it that is cut off does not come by itself',
    async (tracker) => {
      const call = await saying(tracker);
      await call.h.settle(15_000);
      call.hear(SPEECH_OFF);
      call.h.press('7');
      await played(call);
      expect(call.fresh()).toEqual([LINE]);
      call.hear(...COUGH);
      expect(await call.heardOut()).toEqual([]);
    },
  );
});

describe('[F03][T05] a no that cuts the line off before it can have made its offer', () => {
  const ALL_RIGHT = 'All right.';
  /** At four words a second: the line has 28 words before its offer. */
  const OFFER_FROM_MS = 7_000;
  const DURING_THE_OFFER_MS = 10_000;
  /** "All right." is over by the estimate, and then comes the quiet window. */
  const AGAIN_WITHIN_MS = estimatedSpeakingMs(ALL_RIGHT) + QUIET_MS;

  /** The caller's "No." cuts the line off so long after it was sent. */
  async function noAfter(call: CallThatReads, ms: number): Promise<void> {
    await call.h.settle(ms - 1_000);
    call.hear(...voice(prompt('No.')));
    await call.h.settle();
  }

  it.each(TRACKERS.flatMap((tracker) => [1_000, OFFER_FROM_MS - 1].map((ms) => [tracker, ms])))(
    '[F03][T05] %s tracker, %i ms after it was sent: "All right.", and the line comes again with its offer, once; the no to that offer ends it',
    async (tracker, ms) => {
      const call = await saying(tracker as Tracker);
      await noAfter(call, ms as number);
      expect(call.fresh()).toEqual([ALL_RIGHT]);
      await call.h.settle(AGAIN_WITHIN_MS);
      expect(call.fresh()).toEqual([LINE]);
      call.hear(SPEECH_ON);
      await call.h.settle(DURING_THE_OFFER_MS);
      call.hear(...voice(prompt('No.')));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
    },
  );

  it.each(
    TRACKERS.flatMap((tracker) => [OFFER_FROM_MS, DURING_THE_OFFER_MS].map((ms) => [tracker, ms])),
  )(
    '[F03][T05] %s tracker, %i ms after it was sent, when the offer may have been reached: it is the answer to it, and the line does not come again',
    async (tracker, ms) => {
      const call = await saying(tracker as Tracker);
      await noAfter(call, ms as number);
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
    },
  );

  it.each(TRACKERS.flatMap((tracker) => [true, false].map((early) => ({ tracker, early }))))(
    '[F03][T05] $tracker tracker, sent while another line is said: the time counts from the end of that one, by the estimate (before the offer: $early)',
    async ({ tracker, early }) => {
      const call = await callUnderWay({ tracker });
      call.h.press('3');
      await call.h.settle();
      marksReady(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([TOTAL, LINE]);
      call.hear(SPEECH_ON);
      await call.h.settle(estimatedSpeakingMs(TOTAL) + OFFER_FROM_MS - (early ? 1 : 0));
      call.hear(...voice(prompt('No.')));
      const said = await call.heardOut();
      expect(said[0]).toBe(ALL_RIGHT);
      expect(said.some((text) => text.startsWith(READY))).toBe(early);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, after a cough that cut it off early: what counts is when it was cut off, and not when the no came',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(1_000);
      call.hear(CALLER_ON, CALLER_OFF, prompt('No.'));
      expect(await call.heardOut()).toEqual([ALL_RIGHT, LINE]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T12] %s tracker, after the platform refused it, when nobody has heard its offer: the same',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      call.hear(PLATFORM_ERROR);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE, LINE]);
      call.hear(PLATFORM_ERROR, CALLER_ON, CALLER_OFF, prompt('No.'));
      expect(await call.heardOut()).toEqual([ALL_RIGHT, LINE]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, a yes in its first second reads the whole bill, and the line does not come again',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...voice(prompt('Yes.')));
      expect(await call.heardOut()).toEqual([expect.stringMatching(FIRST_PART)]);
    },
  );

  it.each(withEach('Stop.', 'No, stop.', "That's enough.", 'No more.'))(
    '[F03][T05] %s tracker, "%s" in its first second ends it: it does not come again',
    async (tracker, words) => {
      const call = await saying(tracker);
      call.hear(...voice(prompt(words)));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
    },
  );

  describe('with items that were not read yet', () => {
    const REST = 'Rice, four hundred rupees, and tea, one hundred sixty rupees.';

    /** Two items are scanned, and marked ready at once. A no comes a second into the line. */
    async function earlyNo(tracker: Tracker): Promise<CallThatReads> {
      const call = await callUnderWay({ tracker, lines: [{ sku: COFFEE, quantity: 2 }] });
      for (const sku of [RICE, TEA]) call.h.fakes.register.scan(sku);
      marksReady(call);
      await played(call);
      const [line = ''] = call.fresh();
      expect(line).toMatch(/^Your basket is marked ready.*Shall I read every item\?$/u);
      call.hear(...voice(prompt('No.')));
      await call.h.settle(AGAIN_WITHIN_MS);
      expect(call.fresh()).toEqual([ALL_RIGHT, line]);
      return call;
    }

    it.each(TRACKERS)(
      '[F03][T05] %s tracker: the early no declines none of them, so they are read when the offer gets no answer',
      async (tracker) => {
        const call = await earlyNo(tracker);
        expect((await call.heardOut())[0]).toBe(REST);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker: the no to the offer of the line that came again leaves them out',
      async (tracker) => {
        const call = await earlyNo(tracker);
        call.hear(SPEECH_ON);
        await call.h.settle(DURING_THE_OFFER_MS);
        call.hear(...voice(prompt('No.')));
        const said = await call.heardOut();
        expect(said[0]).toBe(ALL_RIGHT);
        expect(said).not.toContain(REST);
      },
    );
  });
});

describe('[T12][T05] the platform refuses the line at Ready', () => {
  it.each(TRACKERS)(
    '[T12][T05][F03] %s tracker, it and its copy: it comes once more by itself, whole',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      call.hear(PLATFORM_ERROR);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE, LINE]);
      call.hear(PLATFORM_ERROR);
      expect(await call.heardOut()).toEqual([LINE]);
    },
  );

  it.each(TRACKERS)(
    '[T12][T01][F05] %s tracker, and then the basket is edited: nobody heard that it was ready, so nothing is said of a review total',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      call.fresh();
      call.hear(PLATFORM_ERROR);
      takesTeaOff(call);
      const said = await call.heardOut();
      expect(said.filter((text) => /ready/iu.test(text))).toEqual([]);
      expect(said).toEqual([`Tea is no longer on the bill. ${WITHOUT_TEA}`]);
    },
  );
});

describe('[T02][F06] in a solo demo', () => {
  it.each(withEach('8', "I'm finished."))(
    '[T02][F06] %s tracker, the line that "%s" brought is cut off by a cough: it comes again by itself, and the demo ends after the quiet that follows it',
    async (tracker, by) => {
      const call = await callUnderWay({ mode: 'solo', tracker });
      if (by === '8') call.h.press('8');
      else await call.h.utter(by);
      await played(call);
      const [line = ''] = call.fresh().slice(-1);
      expect(line).toMatch(new RegExp(`^${READY}`, 'u'));
      call.hear(...COUGH);
      call.timed();
      await call.h.settle(60_000);
      const said = call.timed();
      expect(said.map(([, text]) => text)).toEqual([line, expect.stringMatching(DEMO_OVER)]);
      const [[again, words] = [0, ''], [over] = [0]] = said;
      expect(again).toBe(QUIET_MS);
      // The quiet counts from the end of the line that was said whole, and nothing of the other.
      expect(over - again).toBe(estimatedSpeakingMs(words) + call.h.config.timing.soloEndQuietMs);
    },
  );

  it.each(TRACKERS)(
    '[T02][F06] %s tracker, a question over it: the answer, then the line without what the answer told, and then the demo ends after the quiet',
    async (tracker) => {
      const call = await callUnderWay({ mode: 'solo', tracker });
      call.h.press('8');
      await played(call);
      expect(call.fresh().at(-1)).toBe(LINE);
      call.h.press('3');
      call.hear(...cutOff());
      const said = await call.heardOut();
      expect(said).toEqual([
        TOTAL,
        `${READY} ${UNITS} ${EVERY_ITEM}`,
        expect.stringMatching(DEMO_OVER),
      ]);
    },
  );

  it.each(TRACKERS)(
    '[T02][F06] %s tracker, a cough over it, and then 8 once more: the line comes for the 8, once',
    async (tracker) => {
      const call = await callUnderWay({ mode: 'solo', tracker });
      call.h.press('8');
      await played(call);
      const [line = ''] = call.fresh().slice(-1);
      call.hear(...COUGH);
      await call.h.settle(200);
      call.h.press('8');
      await call.h.settle();
      expect(call.fresh()).toEqual([line]);
      expect(await call.heardOut()).toEqual([expect.stringMatching(DEMO_OVER)]);
    },
  );
});
