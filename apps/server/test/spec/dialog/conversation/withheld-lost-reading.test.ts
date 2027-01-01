import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  QUIET_MS,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { createDraftDialog } from '../../../../src/voice/dialog/draft/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type UtteranceId,
} from '../../../../src/voice/session/index.js';
import {
  FEED_LOSS,
  TURN_MS,
  aboutItem,
  callsSince,
  lineOf,
  replyWith,
  scriptModel,
  type CallModel,
} from './call-support.js';

/*
 * A reading lost before it was sent, while the request cannot be read back (docs/TEST_PLAN.md, T13
 * and T06; docs/FEATURES.md, section 6.5; docs/TRD.md, section 9.4).
 *
 * While the call cannot check the bill, a reading of the request is not said: the caller hears,
 * word for word, "I cannot check the bill right now, so I cannot read your request back. Nothing
 * was sent.", and the words to say to try again or to cancel; in answer to a key that did nothing
 * the keys come beside the words. From then on, until a reading of that request is said with words,
 * no message has been read to the caller, so none can have been interrupted. The reading the call
 * queues again
 * (when the wait after the caller cut in ends, or for a 7, or after the line that playback could not
 * be confirmed) can still be lost to the caller's next words before it is sent. Such a loss:
 * - is not an interrupted readback: the gate's count stays where it was, and the call never says
 *   that a message was interrupted;
 * - leaves the request as it was: a dropped digit gets the line with the keys or nothing, 7 reads again
 *   (the line, while the bill cannot be checked), and the reading is tried again right after the
 *   answer to the words that lost it, or when the next wait ends, however many times it was lost;
 * - and once the bill can be checked, 7 reads the request in full, the gate arms once that reading
 *   has been heard to the end, and one fresh 1 sends exactly one request.
 *
 * The scenes put the caller's words where the speech queue's own timing loses the reading: behind
 * the line for a dropped digit, which waits out the queue's coalescing window, or in the same turn
 * as the key or the end of the wait that queued it, before the queue's flush runs. Each checks that
 * the reading lost was never sent.
 *
 * An offer to withdraw whose request the cashier approved after the offer was made, before the
 * call heard of it, has no words to read either, and nothing is said in place of its readings. Its
 * readings lost to the caller's speech are not counted, and the next key ends it as before.
 *
 * Each call is a staffed call over the sample basket (instant coffee two, rice one, bread one, tea
 * one), with the real call session, consent gate, speech queue and dialog modules, and a scripted
 * model. The readback the call should read in full is taken from a second call that can check the
 * bill; the call's fixed lines are written out word for word.
 */

/** Said in place of a reading while the bill cannot be checked, word for word, whoever asked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';

/** The same line in answer to a key that did nothing, word for word. */
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

/** The answer to a question about the bill while the bill cannot be checked. */
const CANNOT_CHECK = 'I cannot check the bill right now.';

/** The call's line when it cannot tell whether a reading finished playing, word for word. */
const NOT_CONFIRMED =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';

/** The status of a request on its way to the cashier. */
const SENDING = 'Sending your request.';

/** Said when a key ends an offer whose request changed since it was offered. */
const STATUS_CHANGED =
  'The status of your request changed, so it was not withdrawn. Press 6 for its status.';

/** What any line about an interrupted message says, and nothing else the call says does. */
const INTERRUPTED = /interrupted/i;

/** How long the gate waits after the caller cut in, or after a partial prompt. */
const REPLAY_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

const MAKE_COFFEE_ONE = 'Make the coffee one.';
const TOTAL = 'What is the total?';

const coffeeToOne = aboutItem('instant coffee', (ref) => ({
  kind: 'quantityDraft',
  ref,
  absoluteQuantity: 1,
}));

/** How many times in a row each scene loses the reading. */
const ROUNDS = MAX_INTERRUPTED_READBACKS + 1;

/* ------------------------------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------------------------------ */

/** Every text the call sent after the first `mark` texts. */
function saidSince(h: ConversationHarness, mark: number): string[] {
  return h.said().slice(mark);
}

/** The facade calls of this method since `mark`. */
function callsOf(h: ConversationHarness, mark: number, method: string): string[] {
  return callsSince(h, mark).filter((called) => called === method);
}

/** The gate's count of interrupted readbacks of the pending confirmation. */
function countNow(h: ConversationHarness): number | undefined {
  return h.callSession.gate.pending()?.interruptions;
}

/** Fails if anything said since `mark` was about an interrupted message. */
function expectNothingInterrupted(h: ConversationHarness, mark: number, when: string): void {
  expect(
    saidSince(h, mark).filter((text) => INTERRUPTED.test(text)),
    `said about an interrupted message ${when}`,
  ).toEqual([]);
}

/** True once the utterance has been sent to the caller. */
function wasSent(h: ConversationHarness, id: UtteranceId): boolean {
  return h.tracker.sent().some((utterance) => utterance.id === id);
}

/** The words of the readback the pending confirmation waits on, once it has been sent. */
function readbackInFlight(h: ConversationHarness): string {
  const id = h.callSession.gate.pending()?.utteranceId ?? null;
  const sent = id === null ? undefined : h.tracker.sent().find((utterance) => utterance.id === id);
  if (sent === undefined) throw new Error('No readback has been sent for the pending request.');
  return sent.text;
}

/** The words of the coffee readback, on a call that can check the bill. */
async function coffeeReadbackOnLiveCall(): Promise<string> {
  const live = await staffedCall();
  const model = scriptModel(live);
  model.answer(MAKE_COFFEE_ONE, coffeeToOne);
  live.speak(MAKE_COFFEE_ONE);
  await live.settle();
  return readbackInFlight(live);
}

/** A tracker over the scripted one whose answers can be made unknown, as on a live call. */
interface ConfirmablePlayback {
  /** Builds the call's tracker over the scripted one. */
  readonly track: (scripted: ScriptedPlaybackTracker) => PlaybackTracker;
  /** Whether playback can be confirmed from now on. When it cannot, every answer is unknown. */
  confirms(can: boolean): void;
}

function confirmablePlayback(): ConfirmablePlayback {
  let confirmed = true;
  return {
    track: (scripted) => ({
      variant: scripted.variant,
      utteranceSent: (utterance) => {
        scripted.utteranceSent(utterance);
      },
      observe: (message) => {
        scripted.observe(message);
      },
      answer: (id) => (confirmed ? scripted.answer(id) : 'unknown'),
      onChange: (listener) => scripted.onChange(listener),
      observedShapes: () => scripted.observedShapes(),
    }),
    confirms(can) {
      confirmed = can;
    },
  };
}

/** A call whose coffee draft was not read back, as the bill could not be checked. */
interface WithheldCall {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  /** How many texts had been sent before the caller asked for the change. */
  readonly mark: number;
}

/**
 * A staffed call. The caller asks to make the coffee one; the draft is made and its readback
 * waits to be sent, and the call's view of the bill goes stale before it is: the line takes the
 * place of the first reading, after the feed-loss notice, which the call says as the source turns
 * stale. The view goes stale from inside the call's draft step, just after the draft was made, which
 * is the only moment between the two.
 */
async function withheldCoffeeCall(
  options: Pick<ConversationHarnessOptions, 'track'> = {},
): Promise<WithheldCall> {
  let afterDraft: (() => void) | null = null;
  const h = await staffedCall({
    ...options,
    parts: (real) => ({
      ...real,
      draft: {
        ...real.draft,
        propose: (change, session) => {
          const made = real.draft.propose(change, session);
          const then = afterDraft;
          afterDraft = null;
          then?.();
          return made;
        },
      },
    }),
  });
  afterDraft = () => {
    h.fakes.register.setAvailability('stale');
  };
  const model = scriptModel(h);
  model.answer(MAKE_COFFEE_ONE, coffeeToOne);
  model.answer(TOTAL, replyWith({ kind: 'query', field: 'total' }));

  const mark = h.said().length;
  h.speak(MAKE_COFFEE_ONE);
  await h.settle();
  expect(saidSince(h, mark), 'the notice, then the first reading').toEqual([FEED_LOSS, WITHHELD]);
  expect(h.callSession.gate.pending(), 'the coffee draft waits for its key').toMatchObject({
    subject: { kind: 'draft' },
    state: 'reading',
    utteranceId: null,
    interruptions: 0,
  });
  return { h, model, mark };
}

/** Fails unless the fresh 1 after `mark` sent one request, the coffee from two to one. */
function expectCoffeeSentOnce(h: ConversationHarness, mark: number): void {
  expect(callsOf(h, mark, 'request.submit'), 'requests sent by the fresh 1').toEqual([
    'request.submit',
  ]);
  const sent = h.fakes.requests.sent();
  expect(sent, 'requests the call has sent').toHaveLength(1);
  const [request] = sent.map(lineChange);
  expect({
    lineId: request?.lineId,
    kind: request?.kind,
    proposedQuantity: request?.proposedQuantity,
  }).toEqual({ lineId: lineOf(h, 'COF-I').lineId, kind: 'setQuantity', proposedQuantity: 1 });
}

/**
 * The view of the bill is whole again: 7 reads the request in full and nothing else, the gate
 * arms once that reading has been heard to the end, and one fresh 1 sends exactly one request.
 */
async function readInFullOnceBack(h: ConversationHarness, readback: string): Promise<void> {
  const back = h.said().length;
  h.fakes.register.setAvailability(null);
  await h.settle();
  h.press('7');
  await h.settle();
  expect(saidSince(h, back), 'what 7 says once the bill can be checked again').toEqual([readback]);
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the gate arms after that reading').toBe('armed');
  expect(saidSince(h, back), 'what was said after that reading').toEqual([readback]);
  const mark = h.fakes.calls.length;
  h.press('1');
  await h.settle(TURN_MS);
  expectCoffeeSentOnce(h, mark);
}

/**
 * Lets the gate's wait for the next reading, `waitMs` long and started just now, run out. A
 * callback on the call's clock at the same moment, scheduled after the wait began, runs after the
 * gate queued the reading and before the speech queue's flush, and gives the caller's next
 * message there: the reading is lost before it was sent. Returns that reading.
 */
async function lostAtWaitEnd(
  h: ConversationHarness,
  waitMs: number,
  message: () => void,
): Promise<UtteranceId> {
  const seen: { queued: UtteranceId | null; sentBefore: boolean | null } = {
    queued: null,
    sentBefore: null,
  };
  h.scheduler.schedule(waitMs, () => {
    const queued = h.callSession.gate.pending()?.utteranceId ?? null;
    seen.queued = queued;
    seen.sentBefore = queued !== null && wasSent(h, queued);
    message();
  });
  await h.settle(waitMs);
  await h.settle();
  const reading = seen.queued;
  expect(reading, 'the reading queued again as the wait ended').not.toBeNull();
  if (reading === null) throw new Error('No reading was queued when the wait ended.');
  expect(seen.sentBefore, 'that reading sent before the caller’s message').toBe(false);
  expect(wasSent(h, reading), 'that reading sent at all').toBe(false);
  return reading;
}

/* ------------------------------------------------------------------------------------------ *
 * The shortest real case
 * ------------------------------------------------------------------------------------------ */

const TRACKERS = [
  { name: 'the scripted tracker', live: false },
  { name: 'a tracker that cannot confirm playback, as on a live call', live: true },
] as const;

describe('[T13] [T06] a reading lost behind the line for a dropped digit, while the request cannot be read back', () => {
  it.each(TRACKERS)(
    '[T13] [T06] with $name: four times the caller cuts in, presses 5 just before the wait after that ends, and speaks again while the reading waits behind the line for the 5: nothing is said about an interrupted message, the count stays, each 5 gets the line with the keys or nothing, the words get their answer and then the line, 7 gets the line, and once the bill can be checked 7 reads the request in full and one fresh 1 sends it',
    async ({ live }) => {
      const readback = await coffeeReadbackOnLiveCall();
      const playback = confirmablePlayback();
      const { h, mark } = await withheldCoffeeCall(live ? { track: playback.track } : {});
      playback.confirms(false);
      const coalesceMs = h.config.timing.coalesceMs;
      expect(coalesceMs, 'the line for the 5 waits past the caller’s next words').toBeGreaterThan(
        500,
      );

      for (let round = 1; round <= ROUNDS; round += 1) {
        // The caller cuts in once the line has been said.
        h.interrupt();
        await h.settle(REPLAY_WAIT_MS - 200);
        h.press('5');
        await h.settle(200);
        const reading = h.callSession.gate.pending()?.utteranceId ?? null;
        expect(reading, `round ${String(round)}: the reading queued as the wait ended`).not.toBe(
          null,
        );
        await h.settle(300);
        if (reading !== null) {
          expect(wasSent(h, reading), `round ${String(round)}: the reading sent`).toBe(false);
        }
        h.speak(TOTAL);
        await h.settle();
        expect(countNow(h), `round ${String(round)}: the count after the loss`).toBe(0);
        if (reading !== null) {
          expect(wasSent(h, reading), `round ${String(round)}: the reading sent`).toBe(false);
        }
      }
      await h.settle(TURN_MS);

      const said = saidSince(h, mark);
      expectNothingInterrupted(h, mark, 'during the rounds');
      // The feed-loss notice, once; the first reading; then for each utterance its answer and the
      // reading tried again right after it, behind the line for the 5 that came before, or nothing.
      // Only the line for the 5 names the keys: the words were understood, so what follows does not.
      const letterOf = new Map([
        [FEED_LOSS, 'F'],
        [WITHHELD, 'W'],
        [WITHHELD_WITH_KEYS, 'K'],
        [CANNOT_CHECK, 'C'],
      ]);
      const letters = said.map((text) => letterOf.get(text) ?? '?').join('');
      expect(letters, `everything said, in order: ${JSON.stringify(said)}`).toMatch(
        /^FW(?:K?CW){4}$/,
      );
      expect(countNow(h), 'the count once the rounds are over').toBe(0);
      expect(h.callSession.gate.pending()?.utteranceId, 'a reading in flight').toBeNull();

      const beforeSeven = h.said().length;
      h.press('7');
      await h.settle(TURN_MS);
      expect(saidSince(h, beforeSeven), 'what 7 says while the bill cannot be checked').toEqual([
        WITHHELD,
      ]);
      expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);

      playback.confirms(true);
      await readInFullOnceBack(h, readback);
      expectNothingInterrupted(h, mark, 'in the whole call');
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The same turn
 * ------------------------------------------------------------------------------------------ */

describe('[T13] [T06] a reading lost in the turn that queued it, while the request cannot be read back', () => {
  it('[T13] [T06] three times a 7 and the caller cutting in are handled before the speech queue sends anything: the count stays, nothing is said about an interrupted message, and each time the reading is tried again when the next wait ends; once the bill can be checked 7 reads the request in full and one fresh 1 sends it', async () => {
    const readback = await coffeeReadbackOnLiveCall();
    const { h, mark } = await withheldCoffeeCall();

    for (let round = 1; round <= MAX_INTERRUPTED_READBACKS; round += 1) {
      const before = h.said().length;
      h.press('7');
      const reading = h.callSession.gate.pending()?.utteranceId ?? null;
      expect(reading, `round ${String(round)}: the reading 7 queued`).not.toBeNull();
      h.interrupt();
      expect(countNow(h), `round ${String(round)}: the count after the loss`).toBe(0);
      await h.settle();
      if (reading !== null) {
        expect(wasSent(h, reading), `round ${String(round)}: the reading sent`).toBe(false);
      }
      expect(saidSince(h, before), `round ${String(round)}: said before the wait ends`).toEqual([]);
      await h.settle(REPLAY_WAIT_MS);
      expect(saidSince(h, before), `round ${String(round)}: said when the wait ends`).toEqual([
        WITHHELD,
      ]);
    }
    expect(saidSince(h, mark), 'everything said').toEqual([
      FEED_LOSS,
      WITHHELD,
      WITHHELD,
      WITHHELD,
      WITHHELD,
    ]);
    expect(countNow(h), 'the count').toBe(0);

    await readInFullOnceBack(h, readback);
    expectNothingInterrupted(h, mark, 'in the whole call');
  });

  it('[T13] [T06] with a tracker that cannot confirm playback, as on a live call: three times a 7, a 1 that re-prompts, and the caller cutting in are handled before the speech queue sends anything: the count stays, nothing is said about an interrupted message, and each time the line that playback could not be confirmed is followed by the reading tried again when the wait ends', async () => {
    const readback = await coffeeReadbackOnLiveCall();
    const playback = confirmablePlayback();
    const { h, mark } = await withheldCoffeeCall({ track: playback.track });
    playback.confirms(false);

    for (let round = 1; round <= MAX_INTERRUPTED_READBACKS; round += 1) {
      const before = h.said().length;
      h.press('7');
      h.press('1');
      const reading = h.callSession.gate.pending()?.utteranceId ?? null;
      expect(reading, `round ${String(round)}: the reading after the re-prompt`).not.toBeNull();
      h.interrupt();
      expect(countNow(h), `round ${String(round)}: the count after the loss`).toBe(0);
      await h.settle();
      if (reading !== null) {
        expect(wasSent(h, reading), `round ${String(round)}: the reading sent`).toBe(false);
      }
      await h.settle(REPLAY_WAIT_MS);
      expect(saidSince(h, before), `round ${String(round)}: everything said`).toEqual([
        NOT_CONFIRMED,
        WITHHELD,
      ]);
    }
    expect(countNow(h), 'the count').toBe(0);
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);

    playback.confirms(true);
    await readInFullOnceBack(h, readback);
    expectNothingInterrupted(h, mark, 'in the whole call');
  });

  it('[T13] [T06] three times the wait after the caller cut in ends and the caller’s next words are handled before the speech queue sends the reading it queued: the count stays, nothing is said about an interrupted message, and each time the reading is tried again once, right after the answer to the words', async () => {
    const readback = await coffeeReadbackOnLiveCall();
    const { h, mark } = await withheldCoffeeCall();

    const lost: UtteranceId[] = [];
    for (let round = 1; round <= MAX_INTERRUPTED_READBACKS; round += 1) {
      // The caller cuts in once the line has been said.
      h.interrupt();
      lost.push(
        await lostAtWaitEnd(h, REPLAY_WAIT_MS, () => {
          h.speak(TOTAL);
        }),
      );
      expect(countNow(h), `round ${String(round)}: the count after the loss`).toBe(0);
    }
    expect(new Set(lost).size, 'a new reading each time').toBe(MAX_INTERRUPTED_READBACKS);
    await h.settle(REPLAY_WAIT_MS);
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'everything said').toEqual([
      FEED_LOSS,
      WITHHELD,
      CANNOT_CHECK,
      WITHHELD,
      CANNOT_CHECK,
      WITHHELD,
      CANNOT_CHECK,
      WITHHELD,
    ]);
    expect(countNow(h), 'the count').toBe(0);

    await readInFullOnceBack(h, readback);
    expectNothingInterrupted(h, mark, 'in the whole call');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An offer whose request was approved after it was made
 * ------------------------------------------------------------------------------------------ */

describe('[T13] [T06] an offer to withdraw whose request was approved after the offer was made', () => {
  it('[T13] [T06] its readings have no words and nothing is said in their place; readings lost to the caller’s speech before they were sent are not counted; a 1 then ends the offer with the line that the status changed, and nothing is withdrawn', async () => {
    let approved: Request | null = null;
    const h = await staffedCall({
      // The draft dialog reads the open request through this facade: from the approval on, it
      // reads the request as approved, at the next version, while the call hears nothing of it.
      parts: (real, deps) => ({
        ...real,
        draft: createDraftDialog({
          ...deps,
          facades: {
            ...deps.facades,
            request: {
              ...deps.facades.request,
              open: () => approved ?? deps.facades.request.open(),
            },
          },
        }),
      }),
    });
    await sendRemovalOfFirstItem(h);
    await h.settle(TURN_MS);
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    expect(open.status, 'the request is open and unapproved').toBe('QUEUED');
    const mark = h.said().length;
    const marked = h.fakes.calls.length;

    h.press('6');
    approved = { ...open, status: 'APPROVED_PENDING', version: open.version + 1 };
    await h.settle();
    expect(saidSince(h, mark), 'what 6 says').toEqual([SENDING]);
    expect(h.callSession.gate.pending(), 'the offer waits for its key').toMatchObject({
      subject: { kind: 'withdrawal', requestId: open.requestId },
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });

    // Partial prompts: caller speech, with nothing the call answers.
    h.speak('Wait', false);
    for (let round = 1; round <= ROUNDS; round += 1) {
      await lostAtWaitEnd(h, REPLAY_WAIT_MS, () => {
        h.speak('Wait', false);
      });
      expect(countNow(h), `round ${String(round)}: the count after the loss`).toBe(0);
    }
    await h.settle(REPLAY_WAIT_MS);
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'everything said for the offer').toEqual([SENDING]);
    expect(h.callSession.gate.pending(), 'the offer').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });

    h.press('1');
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'everything said').toEqual([SENDING, STATUS_CHANGED]);
    expect(h.callSession.gate.pending(), 'the offer').toBeNull();
    expect(callsOf(h, marked, 'request.withdraw'), 'withdrawals').toEqual([]);
    expectNothingInterrupted(h, mark, 'in the whole call');
  });
});
