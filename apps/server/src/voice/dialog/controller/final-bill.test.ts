import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { BasketView } from '../../../services/facade.js';
import { MAX_OUTCOME_REPLAYS } from '../../session/queue/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  playedOut,
  prompt,
  type Wire,
} from '../../session/playback/test-support.js';
import {
  approveAndVerify,
  callUnderWay,
  type CallThatReads,
} from '../reading/in-a-call/test-support.js';
import { createReadingDialog } from '../reading/index.js';
import { longCatalog, oneOfEach } from '../reading/test-support.js';
import { BREAD, COFFEE, RICE, TEA, draftRemoval, offerWithdrawal } from './key-lines-support.js';
import { requestSentByVoice } from './test-support.js';

/*
 * The checkout is completed, and the caller has not heard the line at Ready, in whole calls that read
 * their bill (docs/FEATURES.md, F03; docs/EDGE_CASES.md, EC-READY-16; docs/TEST_PLAN.md, T04, T05, T06
 * and T11). The line waited for the answer to a question, or was cut off and not said again, and the
 * whole bill was not heard to its total instead. The call then says the final bill in one line before
 * the closing words, so that nobody is sent away without it. With a playback tracker that reports what
 * was heard and cut off, and with one that reports nothing, as on a phone call. And what the reading has
 * not told yet of the items is said before both.
 *
 * As in a real call, the link ends right after the checkout is completed, before anything of this is
 * sent, so that the bill cannot be read any more by then.
 *
 * The sample bill has five units of four items, for one thousand one hundred forty rupees.
 */

const READY = 'Your basket is marked ready for checkout.';
const UNITS = 'Four different items are on your bill, five units in all.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const EVERY_ITEM = 'Shall I read every item?';
const LINE = `${READY} ${UNITS} ${TOTAL} ${EVERY_ITEM}`;
const FINAL_BILL = `${UNITS} ${TOTAL}`;
const BREAD_AGAIN = 'Bread again. Two loaves now, two hundred rupees.';
const CLOSING =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const RESET = /^The cashier reset this checkout, so this call will end now\./u;
const CANCELLED = /^The cashier cancelled this checkout, so this call will end now\./u;
const SESSION_OVER = /^The checkout session has ended, so this call will end now\./u;

const QUIET_MS = 1_500;

const TRACKERS = ['event', 'failClosed'] as const;
type Tracker = (typeof TRACKERS)[number];
/** Each of these with each tracker. */
const withEach = <Input extends string>(
  ...inputs: readonly Input[]
): (readonly [Tracker, Input])[] =>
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

/** The cashier completes the checkout, and the link ends in the same step. */
const completes = ({ h }: CallThatReads): void => {
  h.fakes.register.setState('CLOSED');
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
  h.fakes.register.setAvailability('gap');
  h.fakes.pairing.deliver({ kind: 'link', link: null });
};

/** Every request sent or withdrawn so far. */
const steps = ({ h }: CallThatReads): string[] =>
  h.trace.filter((entry) => /^facade request\.(submit|withdraw)$/u.test(entry));

/** What is still said, after which the call is over and has sent or withdrawn nothing more. */
async function lastWords(call: CallThatReads): Promise<string[]> {
  const before = steps(call).length;
  const said = await call.heardOut();
  expect(steps(call)).toHaveLength(before);
  expect(call.h.types().at(-1), 'nothing follows the end').toBe('end');
  expect(call.h.types().filter((type) => type === 'end')).toHaveLength(1);
  return said;
}

const SETTINGS = { items: null, totals: 'Only totals.', nothing: 'Stop reading.' } as const;

interface Asked {
  readonly question: 'a request' | 'an offer to withdraw';
  /** What the caller says before, to set the reading. */
  readonly words?: string | null;
  readonly paused?: boolean;
}

/** A call in which a question waits for its answer as the cashier marks the basket ready. */
async function readyWhileAsked(
  tracker: Tracker,
  { question, words = null, paused = false }: Asked,
): Promise<CallThatReads> {
  const call = await callUnderWay({ tracker });
  const { h } = call;
  if (words !== null) {
    await h.utter(words);
    await call.heardOut();
  }
  const offer = question === 'an offer to withdraw';
  if (offer) await requestSentByVoice(call);
  if (paused) h.press('*');
  await call.heardOut();
  h.fresh();
  await (offer ? offerWithdrawal(h) : draftRemoval(h));
  call.fresh();
  marksReady(call);
  await h.settle(1_000);
  expect(call.fresh()).toEqual([]);
  expect(h.callSession.gate.pending()).not.toBeNull();
  expect(h.callSession.paused()).toBe(paused);
  return call;
}

/** A call whose line at Ready is being said: a second of it is played. */
async function saying(tracker: Tracker): Promise<CallThatReads> {
  const call = await callUnderWay({ tracker });
  marksReady(call);
  await played(call);
  expect(call.fresh()).toEqual([LINE]);
  return call;
}

/** A second of the line that was sent last is played. */
async function played(call: CallThatReads): Promise<void> {
  await call.h.settle();
  call.hear(SPEECH_ON);
  await call.h.settle(1_000);
}

describe('[F03][T11][T06] the checkout is completed while the line at Ready waits for an answer', () => {
  it.each(withEach('items', 'totals', 'nothing'))(
    '[F03][T11][T06] %s tracker, %s read, and a request waits: the final bill, the closing words, and nothing after them; nothing is sent',
    async (tracker, level) => {
      const call = await readyWhileAsked(tracker, {
        question: 'a request',
        words: SETTINGS[level],
      });
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      expect(steps(call)).toEqual([]);
    },
  );

  // No yes counts with a tracker that reports nothing, so there is no request to withdraw there. And the
  // register takes no Ready while a request is open: this can come about over the fakes alone.
  it.each(['items', 'totals', 'nothing'] as const)(
    '[F03][T11][T06] event tracker, %s read, and an offer to withdraw waits: the same, and nothing is withdrawn',
    async (level) => {
      const call = await readyWhileAsked('event', {
        question: 'an offer to withdraw',
        words: SETTINGS[level],
      });
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      expect(steps(call)).toEqual(['facade request.submit']);
    },
  );

  it.each([
    ['event', 'a request'],
    ['failClosed', 'a request'],
    ['event', 'an offer to withdraw'],
  ] as const)(
    '[F03][T11][T06] %s tracker, while speech is paused, and %s waits: the same',
    async (tracker, question) => {
      const call = await readyWhileAsked(tracker, { question, paused: true });
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(withEach('1', 'Yes.', 'No.'))(
    '[T06][F05] %s tracker, "%s" as the last words are said: it does nothing',
    async (tracker, input) => {
      const call = await readyWhileAsked(tracker, { question: 'a request' });
      const { h } = call;
      completes(call);
      if (input === '1') h.press('1');
      else call.hear(CALLER_ON, CALLER_OFF, prompt(input));
      await h.settle();
      expect(call.fresh()).toEqual([FINAL_BILL, CLOSING]);
      if (input === '1') h.press('1');
      else call.hear(...voice(prompt(input)));
      expect(await lastWords(call)).toEqual([]);
      expect(steps(call)).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker: it names what was taken off, and gives the bill as it was completed, after the item that was not told yet',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      const { h } = call;
      h.fakes.register.setQuantity(TEA, 0);
      await call.heardOut();
      h.fresh();
      await draftRemoval(h);
      call.fresh();
      marksReady(call);
      await h.settle(1_000);
      edits(call, () => h.fakes.register.scan(BREAD));
      marksReady(call);
      await h.settle(1_000);
      expect(call.fresh()).toEqual([]);
      completes(call);
      expect(await lastWords(call)).toEqual([
        BREAD_AGAIN,
        'Three different items are on your bill, five units in all. One item was taken off your bill, tea. Your current total is one thousand eighty rupees.',
        CLOSING,
      ]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the basket was heard to be ready, and is edited and marked ready once more while the question waits: the item that was not told yet, and the bill as it is now',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      const { h } = call;
      marksReady(call);
      await call.heardOut();
      h.fresh();
      await draftRemoval(h);
      call.fresh();
      edits(call, () => h.fakes.register.scan(BREAD));
      marksReady(call);
      await h.settle(1_000);
      expect(call.fresh()).toEqual([]);
      completes(call);
      expect(await lastWords(call)).toEqual([
        BREAD_AGAIN,
        'Four different items are on your bill, six units in all. Your current total is one thousand two hundred forty rupees.',
        CLOSING,
      ]);
    },
  );
});

describe('[F03][T11] a basket that was edited after Ready, and completed without being ready again', () => {
  // The register cancels such a checkout, so this can come about over the fakes alone.
  it.each(TRACKERS)(
    '[F03][T11] %s tracker, the line at Ready was heard: the edit that was not told yet and the closing words, and not that the review total no longer stands',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      const { h } = call;
      marksReady(call);
      await call.heardOut();
      h.fresh();
      await draftRemoval(h);
      call.fresh();
      edits(call, () => h.fakes.register.setQuantity(TEA, 0));
      await h.settle(1_000);
      completes(call);
      expect(await lastWords(call)).toEqual(['Tea was taken off your bill.', CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T11] %s tracker, it waited and was never said: the edit that was not told yet, and the final bill with it',
    async (tracker) => {
      const call = await readyWhileAsked(tracker, { question: 'a request' });
      edits(call, () => call.h.fakes.register.scan(BREAD));
      await call.h.settle(1_000);
      completes(call);
      expect(await lastWords(call)).toEqual([
        BREAD_AGAIN,
        'Four different items are on your bill, six units in all. Your current total is one thousand two hundred forty rupees.',
        CLOSING,
      ]);
    },
  );
});

describe('[F03][T05] what the final bill leaves out', () => {
  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the total that was told since, when it was heard',
    async (tracker) => {
      const call = await readyWhileAsked(tracker, { question: 'a request' });
      const { h } = call;
      await h.utter('What is the total?');
      call.hear(SPEECH_ON);
      await h.settle(20_000);
      expect(call.fresh()).toContain(TOTAL);
      expect(h.callSession.gate.pending()).not.toBeNull();
      completes(call);
      expect(await lastWords(call)).toEqual([UNITS, CLOSING]);
    },
  );

  it.each(TRACKERS)('[F03][T05] %s tracker, but not one that was cut off', async (tracker) => {
    const call = await readyWhileAsked(tracker, { question: 'a request' });
    const { h } = call;
    await h.utter('What is the total?');
    call.hear(SPEECH_ON);
    await h.settle(500);
    expect(call.fresh()).toContain(TOTAL);
    call.hear(...COUGH);
    completes(call);
    expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
  });

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, all of it, when the line at Ready was cut off and both were told since: the closing words alone, and no fault is logged',
    async (tracker) => {
      const call = await saying(tracker);
      const { h } = call;
      for (let round = 0; round <= MAX_OUTCOME_REPLAYS; round += 1) {
        call.hear(...COUGH);
        await h.settle(QUIET_MS + 500);
        await played(call);
      }
      await call.heardOut();
      await h.utter('How many items are on my bill?');
      await call.heardOut();
      const { lines } = call;
      expect(lines.some(({ text }) => text.startsWith(UNITS))).toBe(true);
      await h.utter('What is the total?');
      expect(await call.heardOut()).toEqual([TOTAL]);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
      const events = h.capture.records().map(({ event }) => event);
      expect(events).not.toContain('speechRenderEmpty');
    },
  );
});

describe('[F03][T05] the checkout is completed after the line at Ready was cut off', () => {
  it.each(TRACKERS)(
    '[F03][T05] %s tracker, before it was said again: the final bill, whole, and the line itself does not come any more',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      await call.h.settle(200);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, and while the caller still speaks: the same, at once',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(CALLER_ON, ...cutOff());
      await call.h.settle(5_000);
      expect(call.fresh()).toEqual([]);
      completes(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([FINAL_BILL, CLOSING]);
      expect(await lastWords(call)).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, each time it was said: the final bill, since it does not come again by itself',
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
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, and then a question is asked, for which it waits: the same',
    async (tracker) => {
      const call = await saying(tracker);
      const { h } = call;
      call.hear(...COUGH);
      h.fresh();
      await draftRemoval(h);
      await h.settle(9_000);
      call.fresh();
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      expect(steps(call)).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T12] %s tracker, when the platform refused it and its copy: the same',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      call.hear(PLATFORM_ERROR);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE, LINE]);
      call.hear(PLATFORM_ERROR);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, by "stop", which ends the line and no more: the same, without what was told since',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      marksReady(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([LINE]);
      call.hear(CALLER_ON, ...cutOff().slice(-1), CALLER_OFF, prompt('Stop.'));
      expect(await call.heardOut()).toEqual([]);
      await call.h.utter('What is the total?');
      expect(await call.heardOut()).toEqual([TOTAL]);
      completes(call);
      expect(await lastWords(call)).toEqual([UNITS, CLOSING]);
    },
  );
});

/*
 * The line at Ready has 28 words before its offer, and its total is the last thing in them. From the
 * first time on, the offer can have been reached, so a no is the answer to it. From the second on, the
 * total counts as heard.
 */
/** At the fastest pace, four words a second. */
const OFFER_FROM_MS = 7_000;
/** By the estimate: 450 ms for each word, and a second until the line begins. */
const TOLD_FROM_MS = 13_600;

describe('[F03][T05] a no to the line at Ready, and then the checkout is completed', () => {
  const ALL_RIGHT = 'All right.';
  const ENDS: readonly (readonly [ms: number, last: readonly string[]])[] = [
    [1_000, [FINAL_BILL, CLOSING]],
    [OFFER_FROM_MS - 1, [FINAL_BILL, CLOSING]],
    [OFFER_FROM_MS, [FINAL_BILL, CLOSING]],
    [10_000, [FINAL_BILL, CLOSING]],
    [TOLD_FROM_MS - 1, [FINAL_BILL, CLOSING]],
    [TOLD_FROM_MS, [CLOSING]],
  ];

  it.each(TRACKERS.flatMap((tracker) => ENDS.map(([ms, last]) => ({ tracker, ms, last }))))(
    '[F03][T05] $tracker tracker, a no $ms ms after the line was sent, and the end before it can come again: $last',
    async ({ tracker, ms, last }) => {
      const call = await saying(tracker);
      await call.h.settle(ms - 1_000);
      call.hear(...voice(prompt('No.')));
      await call.h.settle(200);
      expect(call.fresh()).toEqual([ALL_RIGHT]);
      completes(call);
      expect(await lastWords(call)).toEqual(last);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, an early no to the last time it was said: it does not come again, so the final bill does',
    async (tracker) => {
      const call = await saying(tracker);
      for (let round = 0; round < MAX_OUTCOME_REPLAYS; round += 1) {
        call.hear(...COUGH);
        await call.h.settle(QUIET_MS + 500);
        expect(call.fresh()).toEqual([LINE]);
        await played(call);
      }
      call.hear(...voice(prompt('No.')));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, an early no, and the line is heard as it comes again: the closing words alone',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...voice(prompt('No.')));
      expect(await call.heardOut()).toEqual([ALL_RIGHT, LINE]);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, "stop" in its first second, after which the line does not come again: the final bill',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...voice(prompt('Stop.')));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  const AFTER_THE_OFFER: readonly (readonly [ms: number, last: readonly string[]])[] = [
    [OFFER_FROM_MS, [FINAL_BILL, CLOSING]],
    [10_000, [FINAL_BILL, CLOSING]],
    [TOLD_FROM_MS - 1, [FINAL_BILL, CLOSING]],
    [TOLD_FROM_MS, [CLOSING]],
  ];

  it.each(
    withEach('No.', 'Stop.', "That's enough.").flatMap(([tracker, words]) =>
      AFTER_THE_OFFER.map(([ms, last]) => ({ tracker, words, ms, last })),
    ),
  )(
    '[F03][T05] $tracker tracker, "$words" $ms ms after the line was sent, which does not come again: $last',
    async ({ tracker, words, ms, last }) => {
      const call = await saying(tracker);
      await call.h.settle(ms - 1_000);
      call.hear(...voice(prompt(words)));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
      completes(call);
      expect(await lastWords(call)).toEqual(last);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, a cough cut the line off before its total counts as heard, and the no comes after that: what counts is when it was cut off',
    async (tracker) => {
      const call = await saying(tracker);
      await call.h.settle(TOLD_FROM_MS - 1_001);
      call.hear(...COUGH);
      await call.h.settle(1_000);
      call.hear(CALLER_ON, CALLER_OFF, prompt('No.'));
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );
});

describe('[F03][T05] a yes that cuts the line at Ready off, and then the checkout is completed', () => {
  const WHOLE_BILL = `Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees. Tea, one box, one hundred sixty rupees. ${TOTAL}`;

  /** The line is being said, and these words of the caller have cut it off in its first second. */
  async function saidEarly(tracker: Tracker, words = 'Yes.'): Promise<CallThatReads> {
    const call = await saying(tracker);
    call.hear(...voice(prompt(words)));
    return call;
  }

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, a yes in its first second, which has the whole bill read with its total: the closing words alone',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...voice(prompt('Yes.')));
      expect((await call.heardOut()).join(' ')).toContain(TOTAL);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the whole bill is still being said, and goes on to its end: the closing words alone',
    async (tracker) => {
      const call = await saidEarly(tracker);
      await played(call);
      expect(call.fresh()).toEqual([WHOLE_BILL]);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(withEach('Yes.', 'Read every item.'))(
    '[F03][T05] %s tracker, "%s", and the caller cuts the whole bill off before its total: the final bill',
    async (tracker, words) => {
      const call = await saidEarly(tracker, words);
      await played(call);
      expect(call.fresh()).toEqual([WHOLE_BILL]);
      call.hear(...COUGH);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(
    TRACKERS.flatMap((tracker) => [
      { tracker, ms: OFFER_FROM_MS - 1, last: [FINAL_BILL, CLOSING] },
      { tracker, ms: OFFER_FROM_MS, last: [FINAL_BILL, CLOSING] },
      { tracker, ms: TOLD_FROM_MS - 1, last: [FINAL_BILL, CLOSING] },
      { tracker, ms: TOLD_FROM_MS, last: [CLOSING] },
    ]),
  )(
    '[F03][T05] $tracker tracker, a yes $ms ms after the line was sent, and the whole bill is cut off: $last',
    async ({ tracker, ms, last }) => {
      const call = await saying(tracker);
      await call.h.settle(ms - 1_000);
      call.hear(...voice(prompt('Yes.')));
      await played(call);
      expect(call.fresh()).toEqual([WHOLE_BILL]);
      call.hear(...COUGH);
      completes(call);
      expect(await lastWords(call)).toEqual(last);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the line itself does not come again after the yes, also when the whole bill is cut off',
    async (tracker) => {
      const call = await saidEarly(tracker);
      await played(call);
      call.hear(...COUGH);
      expect((await call.heardOut()).filter((text) => text.startsWith(READY))).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the total is asked for after the whole bill was cut off: the final bill without it',
    async (tracker) => {
      const call = await saidEarly(tracker);
      await played(call);
      call.hear(...COUGH);
      await call.heardOut();
      await call.h.utter('What is the total?');
      expect(await call.heardOut()).toEqual([TOTAL]);
      completes(call);
      expect(await lastWords(call)).toEqual([UNITS, CLOSING]);
    },
  );

  // The register cancels a checkout that is not ready again, so these two come about over the fakes alone.
  const SIX_UNITS = 'Four different items are on your bill, six units in all.';
  const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the bill changes after all of it was read, and nothing was told of that yet: the change, and the final bill as it is now',
    async (tracker) => {
      const call = await saidEarly(tracker);
      expect(await call.heardOut()).toEqual([WHOLE_BILL]);
      edits(call, () => call.h.fakes.register.scan(BREAD));
      completes(call);
      expect((await lastWords(call)).slice(-3)).toEqual([
        BREAD_AGAIN,
        `${SIX_UNITS} ${TOTAL_1240}`,
        CLOSING,
      ]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the bill changes after all of it was read, and its new total was heard: the final bill without that',
    async (tracker) => {
      const call = await saidEarly(tracker);
      expect(await call.heardOut()).toEqual([WHOLE_BILL]);
      edits(call, () => call.h.fakes.register.scan(BREAD));
      expect((await call.heardOut()).join(' ')).toContain(TOTAL_1240);
      completes(call);
      expect(await lastWords(call)).toEqual([SIX_UNITS, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T04] %s tracker, the bill cannot be read as the yes is answered, and can be as the checkout is completed: the final bill',
    async (tracker) => {
      const call = await saying(tracker);
      const { h } = call;
      h.fakes.register.setAvailability('stale');
      call.hear(...voice(prompt('Yes.')));
      expect((await call.heardOut()).join(' ')).not.toContain('rupees');
      h.fakes.register.setAvailability(null);
      await call.heardOut();
      completes(call);
      expect((await lastWords(call)).slice(-2)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  describe('[F03][T05] a bill of eight items, which is read in two parts', () => {
    const FIRST = /^Instant coffee, .* Shall I go on\?$/u;
    const SECOND =
      /^Salt, .*Honey, .* Your current total is one thousand two hundred twenty rupees\.$/u;
    const WITH_FINAL_BILL = [
      'Eight different items are on your bill, one of each. Your current total is one thousand two hundred twenty rupees.',
      CLOSING,
    ];

    /** The first part is being said after an early yes: a second of it is played. */
    async function firstPart(tracker: Tracker): Promise<CallThatReads> {
      const call = await callUnderWay({ tracker, lines: oneOfEach(8), catalog: longCatalog() });
      marksReady(call);
      await played(call);
      expect(call.fresh()).toEqual([expect.stringMatching(/Shall I read every item\?$/u)]);
      call.hear(...voice(prompt('Yes.')));
      await played(call);
      expect(call.fresh()).toEqual([expect.stringMatching(FIRST)]);
      return call;
    }

    // What was sent goes on to its end as the checkout is completed, and the second part is not sent then.
    it.each(TRACKERS)(
      '[F03][T05] %s tracker, completed during the first part, which has no total: the final bill',
      async (tracker) => {
        const call = await firstPart(tracker);
        completes(call);
        expect(await lastWords(call)).toEqual(WITH_FINAL_BILL);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, it stopped at "Shall I go on?", and nobody answers: the final bill',
      async (tracker) => {
        const call = await firstPart(tracker);
        expect(await call.heardOut()).toEqual([]);
        completes(call);
        expect(await lastWords(call)).toEqual(WITH_FINAL_BILL);
      },
    );

    it.each(withEach('No.', 'Stop.'))(
      '[F03][T05] %s tracker, "%s" to "Shall I go on?": the final bill',
      async (tracker, words) => {
        const call = await firstPart(tracker);
        await call.heardOut();
        await call.h.utter(words);
        expect(await call.heardOut()).toEqual(['All right.']);
        completes(call);
        expect(await lastWords(call)).toEqual(WITH_FINAL_BILL);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, a yes to "Shall I go on?", and the second part is heard to its total: the closing words alone',
      async (tracker) => {
        const call = await firstPart(tracker);
        await call.heardOut();
        await call.h.utter('Yes.');
        expect(await call.heardOut()).toEqual([expect.stringMatching(SECOND)]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, a yes that cuts the first part off, and the second part is heard to its total: the closing words alone',
      async (tracker) => {
        const call = await firstPart(tracker);
        call.hear(...voice(prompt('Yes.')));
        expect(await call.heardOut()).toEqual([expect.stringMatching(SECOND)]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, a yes to "Shall I go on?", and the second part is cut off: the final bill',
      async (tracker) => {
        const call = await firstPart(tracker);
        await call.heardOut();
        await call.h.utter('Yes.');
        await played(call);
        expect(call.fresh()).toEqual([expect.stringMatching(SECOND)]);
        call.hear(...COUGH);
        completes(call);
        expect(await lastWords(call)).toEqual(WITH_FINAL_BILL);
      },
    );
  });
});

/*
 * While the register sends no updates the line at Ready can give no total (docs/EDGE_CASES.md,
 * EC-FRESH-13). Whoever has heard it to its end has heard nothing of the bill, so the final bill is still
 * due once the bill can be read again.
 */
describe('[F03][T13] the line at Ready could not give the total', () => {
  const NO_TOTAL =
    'Your basket was marked ready for checkout. The total is unavailable right now, because the register has stopped sending updates. Say repeat to hear it again.';
  const SIX_UNITS = 'Four different items are on your bill, six units in all.';
  const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
  const WITH_BREAD = `${READY} ${SIX_UNITS} ${TOTAL_1240} ${EVERY_ITEM}`;
  const READY_LINES = /^Your basket (?:is|was) marked ready/u;

  const stops = ({ h }: CallThatReads): void => {
    h.fakes.register.setAvailability('stale');
  };
  const isBack = ({ h }: CallThatReads): void => {
    h.fakes.register.setAvailability(null);
  };

  interface Stale {
    /** What the caller says before, to set the reading. */
    readonly words?: string | null;
    /** One more bread is scanned while the register sends no updates. */
    readonly scanned?: boolean;
  }

  /** The basket was marked ready while the register sent no updates, and the line was heard. */
  async function readyWhileStale(
    tracker: Tracker,
    { words = null, scanned = false }: Stale = {},
  ): Promise<CallThatReads> {
    const call = await callUnderWay({ tracker });
    if (words !== null) await call.h.utter(words);
    stops(call);
    if (scanned) call.h.fakes.register.scan(BREAD);
    await call.heardOut();
    marksReady(call);
    expect(await call.heardOut()).toEqual([NO_TOTAL]);
    return call;
  }

  it.each(withEach('items', 'totals', 'nothing'))(
    '[F03][T13] %s tracker, %s read, and the bill can be read again: nothing comes by itself, and the final bill before the closing words',
    async (tracker, level) => {
      const call = await readyWhileStale(tracker, { words: SETTINGS[level] });
      isBack(call);
      expect(await call.heardOut()).toEqual([]);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(withEach('items', 'totals', 'nothing'))(
    '[F03][T13] %s tracker, %s read, and the total is asked for and heard once it can be read: the count alone, and the closing words',
    async (tracker, level) => {
      const call = await readyWhileStale(tracker, { words: SETTINGS[level] });
      isBack(call);
      await call.h.utter('What is the total?');
      expect(await call.heardOut()).toEqual([TOTAL]);
      completes(call);
      expect(await lastWords(call)).toEqual([UNITS, CLOSING]);
    },
  );

  it.each(withEach('items', 'totals', 'nothing'))(
    '[F03][T13] %s tracker, %s read, and it still cannot be read as the checkout is completed: the closing words alone',
    async (tracker, level) => {
      const call = await readyWhileStale(tracker, { words: SETTINGS[level] });
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  describe('[F03][T13] what the reading tells by itself once the bill can be read again', () => {
    it.each(TRACKERS)(
      '[F03][T13] %s tracker, every item read, and one was scanned meanwhile: the item and the total, heard, so the count alone is left',
      async (tracker) => {
        const call = await readyWhileStale(tracker, { scanned: true });
        isBack(call);
        expect(await call.heardOut()).toEqual([
          'Bread again. Two loaves now, two hundred rupees.',
          TOTAL_1240,
        ]);
        completes(call);
        expect(await lastWords(call)).toEqual([SIX_UNITS, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, only totals read, and an item was scanned meanwhile: the total, heard, so the count alone is left',
      async (tracker) => {
        const call = await readyWhileStale(tracker, { words: SETTINGS.totals, scanned: true });
        isBack(call);
        expect(await call.heardOut()).toEqual([TOTAL_1240]);
        completes(call);
        expect(await lastWords(call)).toEqual([SIX_UNITS, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, nothing read, and an item was scanned meanwhile: nothing, so the final bill is whole',
      async (tracker) => {
        const call = await readyWhileStale(tracker, { words: SETTINGS.nothing, scanned: true });
        isBack(call);
        expect(await call.heardOut()).toEqual([]);
        completes(call);
        expect(await lastWords(call)).toEqual([`${SIX_UNITS} ${TOTAL_1240}`, CLOSING]);
      },
    );

    it.each(withEach('items', 'totals'))(
      '[F03][T13] %s tracker, %s read, and the checkout is completed a second later, before that total: the final bill is whole',
      async (tracker, level) => {
        const call = await readyWhileStale(tracker, { words: SETTINGS[level], scanned: true });
        isBack(call);
        await call.h.settle(1_000);
        expect(call.fresh().join(' ')).not.toContain('total');
        completes(call);
        expect(await lastWords(call)).toEqual([`${SIX_UNITS} ${TOTAL_1240}`, CLOSING]);
      },
    );
  });

  it.each(withEach('a cough', '7 itself'))(
    '[F03][T13] %s tracker, the line with the total is cut off by %s, and 7 gets one without it: the final bill',
    async (tracker, by) => {
      const call = await saying(tracker);
      if (by === 'a cough') call.hear(...COUGH);
      stops(call);
      call.h.press('7');
      if (by === '7 itself') call.hear(...cutOff());
      const said = await call.heardOut();
      expect(said.filter((text) => READY_LINES.test(text))).toEqual([NO_TOTAL]);
      isBack(call);
      expect(await call.heardOut()).toEqual([]);
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T13][T06] %s tracker, it waited for the answer to a question, which ends while nothing can be read: the final bill',
    async (tracker) => {
      const call = await readyWhileAsked(tracker, { question: 'a request' });
      stops(call);
      await call.h.utter('No.');
      expect(await call.heardOut()).toContain(NO_TOTAL);
      isBack(call);
      await call.heardOut();
      completes(call);
      expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      expect(steps(call)).toEqual([]);
    },
  );

  describe('[F03][T13] the line without a total is itself not heard to its end', () => {
    /** That line is being said, and a second of it is played. */
    async function sayingNoTotal(tracker: Tracker): Promise<CallThatReads> {
      const call = await callUnderWay({ tracker });
      stops(call);
      await call.heardOut();
      marksReady(call);
      await played(call);
      expect(call.fresh()).toEqual([NO_TOTAL]);
      return call;
    }

    /** A cough cuts it off, or the platform refuses it and then its copy. */
    async function isLost(call: CallThatReads, by: string): Promise<void> {
      if (by === 'a cough') {
        call.hear(...COUGH);
        return;
      }
      call.hear(PLATFORM_ERROR);
      await call.h.settle();
      expect(call.fresh()).toEqual([NO_TOTAL]);
      call.hear(PLATFORM_ERROR);
    }

    it.each(withEach('a cough', 'a platform error'))(
      '[F03][T13] %s tracker, by %s, and the bill can be read again: it comes again by itself with the count and the total, and once that is heard the closing words come alone',
      async (tracker, by) => {
        const call = await sayingNoTotal(tracker);
        await isLost(call, by);
        isBack(call);
        expect(await call.heardOut()).toEqual([LINE]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    it.each(withEach('a cough', 'a platform error'))(
      '[F03][T13] %s tracker, by %s, and the checkout is completed before it came again: the final bill',
      async (tracker, by) => {
        const call = await sayingNoTotal(tracker);
        await isLost(call, by);
        isBack(call);
        await call.h.settle(200);
        expect(call.fresh()).toEqual([]);
        completes(call);
        expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, by a cough, and the bill cannot be read for a minute more: nothing comes until it can, and then the line with the count and the total',
      async (tracker) => {
        const call = await sayingNoTotal(tracker);
        call.hear(...COUGH);
        expect(await call.heardOut()).toEqual([]);
        isBack(call);
        expect(await call.heardOut()).toEqual([LINE]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, by "Stop.", which gets no answer since the line asked nothing: it does not come again, and the final bill is due',
      async (tracker) => {
        const call = await sayingNoTotal(tracker);
        call.hear(...voice(prompt('Stop.')));
        expect(await call.heardOut()).toEqual([]);
        isBack(call);
        expect(await call.heardOut()).toEqual([]);
        completes(call);
        expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      },
    );
  });

  describe('[F03][T13] it is asked for again once the bill can be read', () => {
    it.each(withEach('7', 'Repeat.'))(
      '[F03][T13] %s tracker, "%s", and it is heard: the closing words alone',
      async (tracker, input) => {
        const call = await readyWhileStale(tracker);
        isBack(call);
        if (input === '7') call.h.press('7');
        else await call.h.utter(input);
        expect(await call.heardOut()).toEqual([LINE]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    /** 7 brought the line with the total, and a second of it is played. */
    async function again(tracker: Tracker, scanned = false): Promise<CallThatReads> {
      const call = await readyWhileStale(tracker, { scanned });
      isBack(call);
      call.h.press('7');
      await played(call);
      expect(call.fresh()).toEqual([scanned ? WITH_BREAD : LINE]);
      return call;
    }

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, and a cough cuts it off: the final bill',
      async (tracker) => {
        const call = await again(tracker);
        call.hear(...COUGH);
        await call.heardOut();
        completes(call);
        expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      },
    );

    it.each(
      TRACKERS.flatMap((tracker) => [
        { tracker, ms: 1_000, last: [FINAL_BILL, CLOSING] },
        { tracker, ms: TOLD_FROM_MS - 1, last: [FINAL_BILL, CLOSING] },
        { tracker, ms: TOLD_FROM_MS, last: [CLOSING] },
      ]),
    )(
      '[F03][T13] $tracker tracker, and a no cuts it off $ms ms after it was sent: $last',
      async ({ tracker, ms, last }) => {
        const call = await again(tracker);
        await call.h.settle(ms - 1_000);
        call.hear(...voice(prompt('No.')));
        expect(await call.heardOut()).toEqual(['All right.']);
        completes(call);
        expect(await lastWords(call)).toEqual(last);
      },
    );

    const EVERY_LINE = new RegExp(`^Instant coffee, .* Tea, .* ${TOTAL}$`, 'u');

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, and an early yes cuts it off: the whole bill is read, the line does not come again, and the closing words come alone',
      async (tracker) => {
        const call = await again(tracker);
        call.hear(...voice(prompt('Yes.')));
        expect(await call.heardOut()).toEqual([expect.stringMatching(EVERY_LINE)]);
        completes(call);
        expect(await lastWords(call)).toEqual([CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, an early yes, and the whole bill is cut off before its total: the final bill',
      async (tracker) => {
        const call = await again(tracker);
        call.hear(...voice(prompt('Yes.')));
        await played(call);
        expect(call.fresh()).toEqual([expect.stringMatching(EVERY_LINE)]);
        call.hear(...COUGH);
        completes(call);
        expect(await lastWords(call)).toEqual([FINAL_BILL, CLOSING]);
      },
    );

    // An item was scanned while the register sent no updates, and nothing has named it yet.
    const ALL_RIGHT = 'All right.';
    const SIX_WHOLE = `${SIX_UNITS} ${TOTAL_1240}`;

    it.each(
      TRACKERS.flatMap((tracker) => [
        { tracker, ms: 1_000, then: [ALL_RIGHT, BREAD_AGAIN, TOTAL_1240], last: [SIX_UNITS] },
        {
          tracker,
          ms: OFFER_FROM_MS - 1,
          then: [ALL_RIGHT, BREAD_AGAIN, TOTAL_1240],
          last: [SIX_UNITS],
        },
        { tracker, ms: OFFER_FROM_MS, then: [ALL_RIGHT, TOTAL_1240], last: [SIX_UNITS] },
        { tracker, ms: TOLD_FROM_MS, then: [ALL_RIGHT, TOTAL_1240], last: [] },
      ]),
    )(
      '[F03][T13] $tracker tracker, an item is unread, and a no cuts the line off $ms ms after it was sent: $then, and as the checkout is completed $last',
      async ({ tracker, ms, then, last }) => {
        const call = await again(tracker, true);
        await call.h.settle(ms - 1_000);
        call.hear(...voice(prompt('No.')));
        expect(await call.heardOut()).toEqual(then);
        completes(call);
        expect(await lastWords(call)).toEqual([...last, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, an item is unread, and the checkout is completed right after an early no: the item, the final bill, whole, and the closing words',
      async (tracker) => {
        const call = await again(tracker, true);
        call.hear(...voice(prompt('No.')));
        await call.h.settle(200);
        expect(call.fresh()).toEqual([ALL_RIGHT]);
        completes(call);
        expect(await lastWords(call)).toEqual([BREAD_AGAIN, SIX_WHOLE, CLOSING]);
      },
    );

    it.each(withEach('with the no', 'after the no'))(
      '[F03][T13] %s tracker, an item is unread, a cough cuts the line off before its offer, and the no comes once that can have been reached, with the cut reported once more %s: what counts is when it was cut off',
      async (tracker, secondReport) => {
        const call = await again(tracker, true);
        await call.h.settle(OFFER_FROM_MS - 1_500);
        call.hear(...COUGH);
        await call.h.settle(700);
        expect(call.fresh()).toEqual([]);
        const withTheNo = secondReport === 'with the no' ? [INTERRUPT] : [];
        call.hear(CALLER_ON, ...withTheNo, CALLER_OFF, prompt('No.'));
        if (secondReport === 'after the no') call.hear(INTERRUPT);
        expect(await call.heardOut()).toEqual([ALL_RIGHT, BREAD_AGAIN, TOTAL_1240]);
        completes(call);
        expect(await lastWords(call)).toEqual([SIX_UNITS, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T13] %s tracker, an item is unread, and "Stop." comes early: it is no answer to the offer, but ends the line and leaves the item out, as at any time',
      async (tracker) => {
        const call = await again(tracker, true);
        call.hear(...voice(prompt('Stop.')));
        const said = await call.heardOut();
        expect(said[0]).toBe(ALL_RIGHT);
        expect(said.join(' ')).not.toContain('Bread');
        completes(call);
        expect((await lastWords(call)).join(' ')).toContain(SIX_UNITS);
      },
    );
  });

  it.each(TRACKERS)(
    '[F03][T13] %s tracker, the basket is edited and marked ready again once the bill can be read, and that line is heard: the closing words alone',
    async (tracker) => {
      const call = await readyWhileStale(tracker);
      isBack(call);
      edits(call, () => call.h.fakes.register.scan(BREAD));
      await call.heardOut();
      marksReady(call);
      expect(await call.heardOut()).toEqual([WITH_BREAD]);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T13] %s tracker, the line with the total was heard before, and 7 gets one without it: the closing words alone',
    async (tracker) => {
      const call = await saying(tracker);
      await call.heardOut();
      stops(call);
      await call.heardOut();
      call.h.press('7');
      expect(await call.heardOut()).toEqual([NO_TOTAL]);
      isBack(call);
      await call.heardOut();
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );
});

/*
 * The cashier can be quicker than the reading, as after quick scans. While every item is read, what the
 * reading has not told of the items by then is the first of the last words, in its own sentences. Here the
 * line at Ready goes before the reading, and the checkout is completed while that line is being said.
 */
describe('[F03][T11] the checkout is completed before the reading has told every item', () => {
  const SIX_WHOLE =
    'Four different items are on your bill, six units in all. Your current total is one thousand two hundred forty rupees.';
  const LINE_AT_READY = /^Your basket is marked ready for checkout\. /u;
  const scansBread = ({ h }: CallThatReads): void => {
    h.fakes.register.scan(BREAD);
  };

  /** The bill was read, this happens to it, and a second of the line at Ready that follows is played. */
  async function readyAfter(call: CallThatReads, happens = scansBread): Promise<CallThatReads> {
    happens(call);
    marksReady(call);
    await played(call);
    expect(call.fresh()).toEqual([expect.stringMatching(LINE_AT_READY)]);
    return call;
  }

  it.each(TRACKERS)(
    '[F03][T11] %s tracker, seven items scanned at once: all of them, four in a line and then three, before the closing words, as lines of the last words',
    async (tracker) => {
      const call = await readyAfter(
        await callUnderWay({ tracker, lines: oneOfEach(1), catalog: longCatalog() }),
        ({ h }) => {
          for (const { sku } of oneOfEach(8).slice(1)) h.fakes.register.scan(sku);
        },
      );
      completes(call);
      expect(await lastWords(call)).toEqual([
        'Rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees, and filter coffee, two hundred sixty rupees.',
        'Sugar, ten rupees, and salt, twenty rupees, and honey, thirty rupees.',
        CLOSING,
      ]);
      expect(call.lines.slice(-3).map(({ priority }) => priority)).toEqual([
        'answer',
        'answer',
        'answer',
      ]);
      const events = call.h.capture.records().map(({ event }) => event);
      expect(events).not.toContain('conversationLineDropped');
    },
  );

  it.each(TRACKERS)(
    '[F03][T11] %s tracker, a count, a discount and a removal: told like an item, but not a removal that the line at Ready is telling',
    async (tracker) => {
      const CHANGED =
        'Instant coffee, one packet now, two hundred forty rupees, and rice, three hundred sixty rupees now, after a discount of forty rupees';
      const THREE_ITEMS =
        'Three different items are on your bill, one of each. One item was taken off your bill, tea. Your current total is seven hundred rupees.';
      for (const isCut of [false, true]) {
        const call = await readyAfter(await callUnderWay({ tracker }), ({ h }) => {
          h.fakes.register.setQuantity(COFFEE, 1);
          h.fakes.register.setDiscount(RICE, 4_000);
          h.fakes.register.setQuantity(TEA, 0);
        });
        if (isCut) call.hear(...COUGH);
        completes(call);
        expect(await lastWords(call)).toEqual(
          isCut
            ? [`${CHANGED}, but tea was taken off your bill.`, THREE_ITEMS, CLOSING]
            : [`${CHANGED}.`, CLOSING],
        );
      }
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, the line at Ready was cut off: the item, then the final bill, then the closing words',
    async (tracker) => {
      const call = await readyAfter(await callUnderWay({ tracker }));
      call.hear(...COUGH);
      completes(call);
      expect(await lastWords(call)).toEqual([BREAD_AGAIN, SIX_WHOLE, CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T11] %s tracker, the item changes once more as the line at Ready is said: as the bill is when the checkout is completed',
    async (tracker) => {
      const call = await readyAfter(await callUnderWay({ tracker }));
      scansBread(call);
      completes(call);
      const said = await lastWords(call);
      expect(said[0]).toBe('Bread. Three loaves now, three hundred rupees.');
      expect(said.filter((text) => text.includes('Bread'))).toHaveLength(1);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, a clear no to the offer, or "stop": the item is not told; after a no that came too early to be one, it is',
    async (tracker) => {
      const ends: [words: string, afterMs: number, last: string[]][] = [
        ['No.', 1_000, [BREAD_AGAIN, SIX_WHOLE, CLOSING]],
        ['No.', TOLD_FROM_MS, [CLOSING]],
        ['Stop.', 1_000, [SIX_WHOLE, CLOSING]],
        ['Stop.', TOLD_FROM_MS, [CLOSING]],
      ];
      for (const [words, afterMs, last] of ends) {
        const call = await readyAfter(await callUnderWay({ tracker }));
        await call.h.settle(afterMs - 1_000);
        call.hear(...voice(prompt(words)));
        await call.h.settle(200);
        expect(call.fresh()).toEqual(['All right.']);
        completes(call);
        expect(await lastWords(call), `${words} ${String(afterMs)}`).toEqual(last);
      }
    },
  );

  it.each(TRACKERS)(
    '[F03][T11] %s tracker, only while every item is read, also while speech is paused',
    async (tracker) => {
      const ends: [words: string | null, last: string[]][] = [
        [SETTINGS.items, [BREAD_AGAIN, CLOSING]],
        [SETTINGS.totals, [CLOSING]],
        [SETTINGS.nothing, [CLOSING]],
        ['Stop listening.', [BREAD_AGAIN, CLOSING]],
      ];
      for (const [words, last] of ends) {
        const call = await callUnderWay({ tracker });
        if (words !== null) await call.h.utter(words);
        await call.heardOut();
        await readyAfter(call);
        completes(call);
        expect(await lastWords(call), String(words)).toEqual(last);
      }
    },
  );

  it.each(TRACKERS)(
    '[F03][T04] %s tracker, not when the lane is reset, the checkout is cancelled or its session ends',
    async (tracker) => {
      const last = async (ends: (call: CallThatReads) => void): Promise<string[]> => {
        const call = await readyAfter(await callUnderWay({ tracker }));
        ends(call);
        return lastWords(call);
      };
      expect(await last(completes)).toEqual([BREAD_AGAIN, CLOSING]);
      for (const [reason, words] of [
        ['laneReset', RESET],
        ['laneCancelled', CANCELLED],
        ['sessionEnded', SESSION_OVER],
      ] as const) {
        expect(
          await last(({ h }) => {
            h.fakes.pairing.endLink(reason);
          }),
        ).toEqual([expect.stringMatching(words)]);
      }
    },
  );

  it.each(TRACKERS)(
    '[F03][T13] %s tracker, not when the bill cannot be read as the checkout is completed',
    async (tracker) => {
      for (const reason of [null, 'gap', 'stale'] as const) {
        const call = await readyAfter(await callUnderWay({ tracker }));
        call.h.fakes.register.setAvailability(reason);
        completes(call);
        const said = await lastWords(call);
        expect(said.at(-1)).toBe(CLOSING);
        const told = said.filter((text) => /bread|rupees/iu.test(text));
        expect(told, String(reason)).toEqual(reason === null ? [BREAD_AGAIN] : []);
      }
    },
  );

  describe('[F03][T05] nothing is told twice', () => {
    it.each(TRACKERS)(
      '[F03][T05] %s tracker, a line of the reading that is being said is not told again, and one that was cut off is',
      async (tracker) => {
        for (const isCut of [false, true]) {
          const call = await callUnderWay({ tracker });
          scansBread(call);
          await played(call);
          expect(call.fresh()).toEqual([BREAD_AGAIN]);
          if (isCut) call.hear(...COUGH);
          completes(call);
          expect(await lastWords(call)).toEqual(isCut ? [BREAD_AGAIN, CLOSING] : [CLOSING]);
        }
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, a line of the reading that waits to be sent: the item is told once',
      async (tracker) => {
        const call = await callUnderWay({ tracker });
        scansBread(call);
        // Between the step in which that line is queued and the one in which it would be sent.
        call.h.scheduler.schedule(0, () => {
          expect(call.h.callSession.speech.waiting()).toBe(1);
          completes(call);
        });
        expect(await lastWords(call)).toEqual([BREAD_AGAIN, CLOSING]);
      },
    );

    it.each(TRACKERS)(
      '[F03][T05] %s tracker, an item scanned after Ready, and marked ready again before or after the call named it: it is named once in the whole call',
      async (tracker) => {
        const NEW_PRICE = 'The line price of bread is two hundred rupees, for two loaves.';
        const namesBread = (said: readonly string[]): string[] =>
          said.filter((text) => /bread/iu.test(text));
        // Scanned so long after Ready, and how the call named it before the basket was ready again.
        const scans: [afterMs: number, named: string[]][] = [
          [3_000, [NEW_PRICE]],
          [60_000, [BREAD_AGAIN]],
          [60_000, []],
        ];
        for (const [afterMs, named] of scans) {
          const call = await callUnderWay({ tracker });
          marksReady(call);
          await call.h.settle(afterMs);
          edits(call, () => {
            scansBread(call);
          });
          if (named.length > 0) expect(namesBread(await call.heardOut())).toEqual(named);
          else await played(call);
          marksReady(call);
          await played(call);
          expect(namesBread(call.fresh())).toEqual([]);
          completes(call);
          expect(namesBread(await lastWords(call))).toEqual(named.length > 0 ? [] : [BREAD_AGAIN]);
        }
      },
    );

    // No yes counts with a tracker that reports nothing, so there is no request there.
    describe('[F03][F06][T05] event tracker, the outcome of a request', () => {
      const OUTCOME =
        'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';
      const COFFEE_OFF = 'Instant coffee was taken off your bill.';
      /** An outcome that is said once the checkout is completed names no item and no amount. */
      const OUTCOME_AT_THE_END =
        'The register confirmed your request. Current bill details are unavailable right now.';

      /** A request for the removal of the instant coffee was approved, and the register has done it. */
      async function removed(): Promise<CallThatReads> {
        const call = await callUnderWay({ tracker: 'event' });
        await requestSentByVoice(call);
        await call.heardOut();
        approveAndVerify(call);
        return call;
      }

      it('[F03][F06][T05] is being said: the change is not told again, and an item scanned since is told', async () => {
        const call = await removed();
        await call.h.settle(1_000);
        expect(call.fresh()).toEqual([OUTCOME]);
        scansBread(call);
        completes(call);
        expect(await lastWords(call)).toEqual([BREAD_AGAIN, CLOSING]);
      });

      it('[F03][F06][T05] still waits to be said: it does not tell the change any more, which is told once after it', async () => {
        const call = await removed();
        completes(call);
        expect(await lastWords(call)).toEqual([OUTCOME_AT_THE_END, COFFEE_OFF, CLOSING]);
      });

      it('[F03][F06][T05] was cut off and waits to be said again: the same', async () => {
        const call = await removed();
        await call.h.settle(1_000);
        expect(call.fresh()).toEqual([OUTCOME]);
        call.hear(SPEECH_ON, ...COUGH);
        completes(call);
        expect(await lastWords(call)).toEqual([OUTCOME_AT_THE_END, COFFEE_OFF, CLOSING]);
      });
    });
  });

  it.each(withEach('1', 'Yes.'))(
    '[T06][F05] %s tracker, a request waits for its answer, and "%s" comes as the last words are said: it does nothing',
    async (tracker, input) => {
      const call = await readyWhileAsked(tracker, { question: 'a request' });
      scansBread(call);
      completes(call);
      await call.h.settle();
      expect(call.fresh()).toEqual([BREAD_AGAIN, SIX_WHOLE, CLOSING]);
      if (input === '1') call.h.press('1');
      else call.hear(...voice(prompt(input)));
      expect(await lastWords(call)).toEqual([]);
      expect(steps(call)).toEqual([]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T12] %s tracker, a fault as these lines are worded: the final bill and the closing words come all the same',
    async (tracker) => {
      const capture = createLineCapture();
      let broken = false;
      const call = await callUnderWay({
        tracker,
        parts: (real, deps) => {
          const { query } = deps.facades;
          const view = (): BasketView => {
            const now = query.view();
            return broken && now.available ? { ...now, lines: null as never } : now;
          };
          const facades = { ...deps.facades, query: { ...query, view } };
          const logger = createLogger({ destination: capture.destination });
          return { ...real, reading: createReadingDialog({ ...deps, facades, logger }) };
        },
      });
      await readyAfter(call);
      call.hear(...COUGH);
      broken = true;
      completes(call);
      expect(await lastWords(call)).toEqual([SIX_WHOLE, CLOSING]);
      expect(capture.records()).toContainEqual(
        expect.objectContaining({ event: 'readingFailed', step: 'untold' }),
      );
    },
  );
});

describe('[F03][T04] when the closing words come alone', () => {
  it.each(TRACKERS)('[F03][T05] %s tracker, the line at Ready was heard', async (tracker) => {
    const call = await saying(tracker);
    await call.h.settle(15_000);
    call.hear(SPEECH_OFF);
    await call.heardOut();
    completes(call);
    expect(await lastWords(call)).toEqual([CLOSING]);
  });

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, it is still being said, and goes on to its end',
    async (tracker) => {
      const call = await saying(tracker);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, it was cut off and then heard, said again',
    async (tracker) => {
      const call = await saying(tracker);
      call.hear(...COUGH);
      expect(await call.heardOut()).toEqual([LINE]);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, "Yes." once its offer can have been reached, and the whole bill was heard',
    async (tracker) => {
      const call = await saying(tracker);
      await call.h.settle(9_000);
      call.hear(...voice(prompt('Yes.')));
      await call.heardOut();
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  // The voice is quicker here than either limit allows for, and the platform reports every sentence of the
  // line as played and then its end. The answer comes half a second later, still before that limit.
  const PLAYED_BY = [
    [OFFER_FROM_MS - 1_000, 'the offer can have been reached'],
    [TOLD_FROM_MS - 1_000, 'the total counts as heard'],
  ] as const;

  it.each(
    PLAYED_BY.flatMap(([ms, limit]) =>
      (['No.', 'Stop.'] as const).flatMap((words) =>
        [false, true].map((late) => ({ ms, limit, words, late })),
      ),
    ),
  )(
    '[F03][T05] event tracker, the line was played to its end $ms ms after it was sent, before $limit by the times assumed, and then "$words" (with the report of a cut after that: $late)',
    async ({ ms, words, late }) => {
      const call = await callUnderWay({ tracker: 'event' });
      // The platform reports the end of a line only for what it has played, so what came before was played
      // too. The first line is the welcome, which the key cut off.
      call.hear(...playedOut(...call.lines.slice(1).map(({ text }) => text)));
      marksReady(call);
      await played(call);
      expect(call.fresh()).toEqual([LINE]);
      await call.h.settle(ms - 1_000);
      call.hear(...playedOut(LINE).slice(1));
      await call.h.settle(500);
      call.hear(CALLER_ON, ...(late ? [INTERRUPT] : []), CALLER_OFF, prompt(words));
      expect(await call.heardOut()).toEqual(['All right.']);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  it.each(withEach('No.', 'Stop.'))(
    '[F03][T05] %s tracker, the line is over by the estimate, and then "%s" comes',
    async (tracker, words) => {
      const call = await saying(tracker);
      await call.h.settle(16_000);
      call.hear(CALLER_ON, CALLER_OFF, prompt(words));
      expect(await call.heardOut()).toEqual(['All right.']);
      completes(call);
      expect(await lastWords(call)).toEqual([CLOSING]);
    },
  );

  const ENDS = [
    ['laneReset', RESET],
    ['laneCancelled', CANCELLED],
    ['sessionEnded', SESSION_OVER],
  ] as const;

  it.each(TRACKERS.flatMap((tracker) => ENDS.map((end) => [tracker, ...end] as const)))(
    '[T04][F03] %s tracker, %s, whether the line waited or was cut off',
    async (tracker, reason, words) => {
      const waited = await readyWhileAsked(tracker, { question: 'a request' });
      const cut = await saying(tracker);
      cut.hear(...COUGH);
      for (const call of [waited, cut]) {
        call.h.fakes.pairing.endLink(reason);
        expect(await lastWords(call)).toEqual([expect.stringMatching(words)]);
      }
    },
  );

  it.each(withEach('gap', 'stale'))(
    '[F03][T04] %s tracker, the bill cannot be read as the checkout is completed (%s): no amount is made up, and none is kept from earlier',
    async (tracker, reason) => {
      const call = await saying(tracker);
      const { h } = call;
      call.hear(...COUGH);
      h.fakes.register.setAvailability(reason);
      h.fakes.register.setState('CLOSED');
      h.fakes.pairing.deliver({
        kind: 'announcement',
        announcement: { kind: 'checkoutCompleted' },
      });
      h.fakes.register.setAvailability(null);
      const said = await lastWords(call);
      expect(said.at(-1)).toBe(CLOSING);
      expect(said.filter((text) => /items|total|rupees/u.test(text))).toEqual([]);
    },
  );
});
