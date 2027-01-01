import type { RequestKind } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  GUARD_MS,
  QUIET_MS,
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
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
 * No readback while the call cannot check the bill (docs/FEATURES.md, F07 and section 6.5;
 * docs/TEST_PLAN.md, T13 and T06). While the call's view of the bill is not available, because the
 * register's source is stale or there is a gap in its events, factual replies are withheld, and a
 * readback states facts of the bill: the item, the quantity the bill shows and the change. So no
 * reading of a request is said then, of any kind, however the reading starts: the first reading, 7,
 * the replay after the caller cut in, or the reading after the line that playback could not be
 * confirmed. In its place the caller hears one fixed line, word for word, in answer to 7 as in
 * answer to speech or by itself:
 *
 *   "I cannot check the bill right now, so I cannot read your request back. Nothing was sent.
 *   Say repeat to try again, or say no to cancel it."
 *
 * In answer to a key that did nothing its last sentence names the keys beside the words. Only while
 * speech is paused it gives the keys alone. The line after three interrupted readings names the words
 * and the keys, and while speech is paused the keys alone.
 *
 * That line is not a reading. The gate never arms on it, a 1 after it sends nothing, and a 1 or any
 * other digit the gate takes without acting on it gets the line with the keys, never the line for an
 * early key or for an interrupted message. 7 tries the reading again. Caller speech then is not an
 * interrupted readback: after it the reading is tried again by itself. The request and its
 * confirmation stay, and end only as they always do. Once the view is whole again and the line of
 * the request is unchanged, 7 reads the request in full, the gate arms after that reading, and one
 * fresh 1 sends exactly one request.
 *
 * A withdraw offer states nothing about the bill, so it is read as before. A solo call is always
 * live, so its readbacks are never withheld.
 *
 * Each test pins the whole list of what the call said from the moment the view became unavailable
 * until it was whole again, so that nothing else, such as a quantity, a price or a discount, was said
 * meanwhile. When the source turned stale, the list starts with the feed-loss notice, which the call
 * says by itself, once; for a gap it has none. Each call is the controller's test call over the
 * sample basket (instant coffee two, rice one, bread one, tea one), with the real call session,
 * consent gate and resolver, and a scripted model. A readback the call should read in full, and a
 * line that ends a request, are taken from a second call whose view of the bill stays whole; the
 * call's fixed lines are written out word for word.
 */

/**
 * The line said in place of a reading while the bill cannot be checked, word for word; as it is in
 * answer to a key that did nothing; and as it is while speech is paused.
 */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
const WITHHELD_WHILE_PAUSED =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';

/** The line once a reading was interrupted three times, word for word, and as it is while paused. */
const STOPPED = {
  draft:
    'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
  offer:
    'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.',
} as const;
const STOPPED_WHILE_PAUSED = {
  draft:
    'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  offer:
    'The message was interrupted three times, so your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
} as const;

/** The call's line when it cannot tell whether a reading finished playing, word for word. */
const NOT_CONFIRMED =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';

/** The answer to a question about the bill while the bill cannot be checked. */
const CANNOT_CHECK = 'I cannot check the bill right now.';

/** The status of a request on its way to the cashier. */
const SENDING = 'Sending your request.';

/** The offer to withdraw the open request, when the offer was made with no item it could name. */
const OFFER_WITHOUT_ITEM =
  'Do you want to withdraw your request? Please say yes to withdraw it, or no to keep it.';

/** The two reasons the call's view of the bill is not available. */
const UNAVAILABLE_REASONS = ['stale', 'gap'] as const;

/** How long the call waits after the caller cut in before it reads the request again. */
const REPLAY_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

const MAKE_COFFEE_ONE = 'Make the coffee one.';
const TOTAL = 'What is the total?';

/** A request the call can send, as the register receives it. */
interface Sent {
  readonly kind: RequestKind;
  readonly proposedQuantity: number | null;
}

/** The coffee from two to one. */
const COFFEE_TO_ONE: Sent = { kind: 'setQuantity', proposedQuantity: 1 };

/** A change chosen in the keypad menu for the first item on the bill, the coffee. */
interface MenuChange extends Sent {
  /** The key of the action in the menu. */
  readonly key: string;
  /** The change, in words. */
  readonly what: string;
}

const REMOVAL: MenuChange = { key: '2', what: 'a removal', kind: 'remove', proposedQuantity: 0 };
const PRICE_REVIEW: MenuChange = {
  key: '3',
  what: 'a price review',
  kind: 'priceReview',
  proposedQuantity: null,
};
const DISCOUNT_REVIEW: MenuChange = {
  key: '4',
  what: 'a discount review',
  kind: 'discountReview',
  proposedQuantity: null,
};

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

/** The words of the readback the pending confirmation waits on, once it has been sent. */
function readbackInFlight(h: ConversationHarness): string {
  const id = h.callSession.gate.pending()?.utteranceId ?? null;
  const sent = id === null ? undefined : h.tracker.sent().find((utterance) => utterance.id === id);
  if (sent === undefined) throw new Error('No readback has been sent for the pending request.');
  return sent.text;
}

/** A key, then long enough for everything said about it to be sent. */
async function pressAndWait(h: ConversationHarness, key: string): Promise<void> {
  h.press(key);
  await h.settle(TURN_MS);
}

/**
 * The caller asks to make the coffee one: the draft is made and its readback is sent, and has not
 * finished playing. Returns the words of the readback.
 */
async function coffeeReadingSent(h: ConversationHarness, model: CallModel): Promise<string> {
  model.answer(
    MAKE_COFFEE_ONE,
    aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
  );
  h.speak(MAKE_COFFEE_ONE);
  await h.settle();
  expect(h.callSession.gate.pending()?.subject.kind, 'the coffee draft is read back').toBe('draft');
  return readbackInFlight(h);
}

/** As `coffeeReadingSent`, and the caller hears the readback to the end. */
async function coffeeDraftArmed(h: ConversationHarness, model: CallModel): Promise<string> {
  const readback = await coffeeReadingSent(h, model);
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe('armed');
  h.fresh();
  return readback;
}

/** Opens the keypad menu at the first item on the bill, the coffee, and chooses it. */
async function coffeeChosenInMenu(h: ConversationHarness): Promise<void> {
  h.press('#');
  await h.settle();
  h.press('1');
  await h.settle();
  h.fresh();
}

/**
 * The words of the readback of a change chosen in the keypad menu, on a call that can check the
 * bill.
 */
async function menuReadbackOnLiveCall(change: MenuChange): Promise<string> {
  const live = await staffedCall();
  await coffeeChosenInMenu(live);
  live.press(change.key);
  await live.settle();
  return readbackInFlight(live);
}

/** The one line a call that can check the bill says for a turn of the test. */
function oneLine(heard: readonly string[], what: string): string {
  expect(heard, what).toHaveLength(1);
  const [line] = heard;
  if (line === undefined) throw new Error(`Nothing was said: ${what}.`);
  return line;
}

/** What a call that can check the bill says when the coffee's line changes under its draft. */
async function lineChangedOnLiveCall(): Promise<string> {
  const live = await staffedCall();
  await coffeeDraftArmed(live, scriptModel(live));
  live.fakes.register.setQuantity('COF-I', 3);
  await live.settle(TURN_MS);
  return oneLine(live.fresh(), 'what a call that can check the bill says when the line changes');
}

/** What a call that can check the bill says when the caller presses 2 for the coffee draft. */
async function cancelledOnLiveCall(): Promise<string> {
  const live = await staffedCall();
  await coffeeDraftArmed(live, scriptModel(live));
  await pressAndWait(live, '2');
  return oneLine(live.fresh(), 'what a call that can check the bill says for 2');
}

/**
 * A request is open and unapproved: the removal of the first item, sent through the keypad menu.
 * Everything said for it has been sent.
 */
async function removalSent(h: ConversationHarness): Promise<void> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  expect(h.fakes.request.open()?.status, 'the request is open and unapproved').toBe('QUEUED');
  h.fresh();
}

/** What a call that can check the bill says when the caller presses 6 with a request open. */
async function offerOnLiveCall(): Promise<string[]> {
  const live = await staffedCall();
  await removalSent(live);
  await pressAndWait(live, '6');
  const heard = live.fresh();
  expect(heard, 'the status and the offer, on a call that can check the bill').toHaveLength(2);
  return heard;
}

/** Declares that the latest line in place of a reading finished playing, and waits out the guard. */
async function withheldLineHeardOut(h: ConversationHarness): Promise<void> {
  const line = h.tracker
    .sent()
    .filter((utterance) => utterance.text === WITHHELD)
    .at(-1);
  if (line === undefined) throw new Error('The line in place of the reading was not sent.');
  h.tracker.finish(line.id);
  await h.settle(GUARD_MS);
}

/** Fails unless the fresh 1 after `mark` sent one request, and it is this change of the coffee. */
function expectSentOnce(h: ConversationHarness, mark: number, expected: Sent): void {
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
  }).toEqual({
    lineId: lineOf(h, 'COF-I').lineId,
    kind: expected.kind,
    proposedQuantity: expected.proposedQuantity,
  });
}

/**
 * The view of the bill is whole again, with the line of the request unchanged: 7 reads the request
 * in full and nothing else, the gate arms once that reading has been heard to the end, and one
 * fresh 1 sends exactly one request.
 */
async function readInFullOnceBack(
  h: ConversationHarness,
  readback: string,
  expected: Sent,
): Promise<void> {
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
  expectSentOnce(h, mark, expected);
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

/* ------------------------------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------------------------------ */

describe('[T13] no readback is said while the call cannot check the bill', () => {
  it.each(UNAVAILABLE_REASONS)(
    '[T13] [T06] a readback heard to the end, then the view of the bill is %s: 7 gives only the line that the request cannot be read back, the gate does not arm on that line, a 1 after it sends nothing and gets the line with the keys, and once the view is whole 7 reads the request in full and one fresh 1 sends one request',
    async (reason) => {
      const h = await staffedCall();
      const model = scriptModel(h);
      const readback = await coffeeDraftArmed(h, model);
      const confirmation = h.callSession.gate.pending()?.id;
      const draft = h.fakes.draft.current()?.draft.draftId;

      const mark = h.said().length;
      const notice = reason === 'stale' ? [FEED_LOSS] : [];
      h.fakes.register.setAvailability(reason);
      await h.settle();
      await pressAndWait(h, '7');
      expect(saidSince(h, mark), 'the notice of a stale source, then what 7 says').toEqual([
        ...notice,
        WITHHELD,
      ]);

      await withheldLineHeardOut(h);
      expect(
        h.callSession.gate.pending()?.state,
        'the line heard to the end arms nothing',
      ).not.toBe('armed');
      const beforeOne = h.fakes.calls.length;
      await pressAndWait(h, '1');
      expect(callsOf(h, beforeOne, 'request.submit'), 'what the 1 sends').toEqual([]);
      expect(h.callSession.gate.pending()?.id, 'the confirmation stays').toBe(confirmation);
      expect(h.fakes.draft.current()?.draft.draftId, 'the draft stays').toBe(draft);
      expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
        ...notice,
        WITHHELD,
        WITHHELD_WITH_KEYS,
      ]);

      await readInFullOnceBack(h, readback, COFFEE_TO_ONE);
    },
  );

  it('[T13] [T06] a first reading whose words would be sent after the view of the bill went stale is not said: the line takes its place, a 1 and any other digit get the line with the keys and send nothing, 7 tries again and gets the line with none, and once the view is whole 7 reads the removal in full and one fresh 1 sends it', async () => {
    const readback = await menuReadbackOnLiveCall(REMOVAL);
    const h = await staffedCall();
    await coffeeChosenInMenu(h);
    const mark = h.said().length;
    h.press(REMOVAL.key);
    // The draft is made and its readback waits to be sent: the view goes stale before it is.
    expect(h.callSession.gate.pending()?.subject.kind, 'the removal waits for its key').toBe(
      'draft',
    );
    expect(saidSince(h, mark), 'what was sent before the view went stale').toEqual([]);
    h.fakes.register.setAvailability('stale');
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'the notice, then the first reading').toEqual([FEED_LOSS, WITHHELD]);

    const beforeKeys = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expect(saidSince(h, mark), 'with what the 1 gets').toEqual([
      FEED_LOSS,
      WITHHELD,
      WITHHELD_WITH_KEYS,
    ]);
    await pressAndWait(h, '7');
    expect(saidSince(h, mark), 'with what 7 gets').toEqual([
      FEED_LOSS,
      WITHHELD,
      WITHHELD_WITH_KEYS,
      WITHHELD,
    ]);
    await pressAndWait(h, '4');
    expect(callsOf(h, beforeKeys, 'request.submit'), 'what the keys send').toEqual([]);
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      WITHHELD,
      WITHHELD_WITH_KEYS,
      WITHHELD,
      WITHHELD_WITH_KEYS,
    ]);

    await readInFullOnceBack(h, readback, REMOVAL);
  });

  it("[T13] [T06] a replay after the caller cut into the readback is not said when the view went stale before it, and the caller's speech while the request cannot be read back is never an interrupted readback: after each utterance the reading is tried again by itself and gives the line, and once the view is whole 7 reads the request in full and one fresh 1 sends it", async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    const readback = await coffeeReadingSent(h, model);
    h.fresh();

    // The caller cuts into the readback; the view goes stale before the replay.
    h.interrupt();
    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle(REPLAY_WAIT_MS);
    expect(saidSince(h, mark), 'the notice, then the replay').toEqual([FEED_LOSS, WITHHELD]);

    // Three utterances of the caller's while the request cannot be read back.
    model.answer(TOTAL, replyWith({ kind: 'query', field: 'total' }));
    h.speak(TOTAL);
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'after a question').toEqual([
      FEED_LOSS,
      WITHHELD,
      CANNOT_CHECK,
      WITHHELD,
    ]);
    h.interrupt();
    await h.settle(REPLAY_WAIT_MS);
    h.interrupt();
    await h.settle(REPLAY_WAIT_MS);
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      WITHHELD,
      CANNOT_CHECK,
      WITHHELD,
      WITHHELD,
      WITHHELD,
    ]);
    expect(h.callSession.gate.pending()?.interruptions, 'interrupted readbacks').toBe(1);
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);

    await readInFullOnceBack(h, readback, COFFEE_TO_ONE);
  });

  it('[T13] [T06] when playback cannot be confirmed, a key while the readback plays gets the line that playback could not be confirmed, and the reading after it is not said once the view went stale; 7 then tries again and a 1 gets only the line, and once the view is whole 7 reads the request in full and one fresh 1 sends it', async () => {
    const playback = confirmablePlayback();
    const h = await staffedCall({ track: playback.track });
    const model = scriptModel(h);
    const readback = await coffeeReadingSent(h, model);
    h.fresh();
    playback.confirms(false);

    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle();
    const beforeKeys = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expect(saidSince(h, mark), 'the notice, then what the key gets').toEqual([
      FEED_LOSS,
      NOT_CONFIRMED,
      WITHHELD,
    ]);
    await pressAndWait(h, '7');
    expect(saidSince(h, mark), 'with what 7 gets').toEqual([
      FEED_LOSS,
      NOT_CONFIRMED,
      WITHHELD,
      WITHHELD,
    ]);
    await pressAndWait(h, '1');
    expect(callsOf(h, beforeKeys, 'request.submit'), 'what the keys send').toEqual([]);
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      NOT_CONFIRMED,
      WITHHELD,
      WITHHELD,
      WITHHELD_WITH_KEYS,
    ]);

    // Playback can be confirmed again, so a reading heard to the end can arm the gate.
    playback.confirms(true);
    await readInFullOnceBack(h, readback, COFFEE_TO_ONE);
  });

  it.each([PRICE_REVIEW, DISCOUNT_REVIEW, REMOVAL])(
    '[T13] [T06] $what chosen in the keypad menu and heard to the end, then the view of the bill goes stale: 7 gives only the line, a 1 after it sends nothing and gets the line with the keys, and once the view is whole 7 reads the request in full and one fresh 1 sends it',
    async (change) => {
      const h = await staffedCall();
      await coffeeChosenInMenu(h);
      h.press(change.key);
      await h.settle();
      const readback = readbackInFlight(h);
      await h.armReadback();
      expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe(
        'armed',
      );

      const mark = h.said().length;
      h.fakes.register.setAvailability('stale');
      await h.settle();
      await pressAndWait(h, '7');
      expect(saidSince(h, mark), 'the notice, then what 7 says').toEqual([FEED_LOSS, WITHHELD]);
      const beforeOne = h.fakes.calls.length;
      await pressAndWait(h, '1');
      expect(callsOf(h, beforeOne, 'request.submit'), 'what the 1 sends').toEqual([]);
      expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
        FEED_LOSS,
        WITHHELD,
        WITHHELD_WITH_KEYS,
      ]);

      await readInFullOnceBack(h, readback, change);
    },
  );

  it('[T13] [T06] 7 after the replays have stopped gives only the line while the view of the bill is stale, and once the view is whole 7 reads the request in full and one fresh 1 sends it', async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    const readback = await coffeeReadingSent(h, model);
    h.fresh();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      h.interrupt();
      await h.settle(REPLAY_WAIT_MS);
    }
    const stopped = h.callSession.gate.pending();
    expect(
      { interruptions: stopped?.interruptions, inFlight: stopped?.utteranceId },
      'the replays have stopped',
    ).toEqual({ interruptions: MAX_INTERRUPTED_READBACKS, inFlight: null });
    const replays = h.fresh();
    expect(replays.slice(0, -1), 'the replays before they stopped').toEqual([readback, readback]);
    expect(replays.at(-1), 'the line when the replays stop').toBe(STOPPED.draft);

    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle();
    await pressAndWait(h, '7');
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      WITHHELD,
    ]);

    await readInFullOnceBack(h, readback, COFFEE_TO_ONE);
  });

  it('[T13] [T06] while the request cannot be read back, 2 cancels it as at any other time: nothing is sent, and nothing is said after the line that ends it', async () => {
    const cancelled = await cancelledOnLiveCall();
    const h = await staffedCall();
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);

    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle();
    await pressAndWait(h, '7');
    const beforeTwo = h.fakes.calls.length;
    await pressAndWait(h, '2');
    expect(saidSince(h, mark), 'the notice, then what 7 and then 2 say').toEqual([
      FEED_LOSS,
      WITHHELD,
      cancelled,
    ]);
    expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
    expect(h.fakes.draft.current(), 'the draft').toBeNull();
    expect(callsOf(h, beforeTwo, 'request.submit'), 'what 2 sends').toEqual([]);

    h.fakes.register.setAvailability(null);
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'everything said from the stale view on').toEqual([
      FEED_LOSS,
      WITHHELD,
      cancelled,
    ]);
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);
  });

  it('[T13] [T06] when the line of the request changed while the bill could not be checked, the request ends once the view is whole, with the words a call that can check the bill says when the line changes, and a 1 sends nothing', async () => {
    const ending = await lineChangedOnLiveCall();
    const h = await staffedCall();
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);

    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle();
    await pressAndWait(h, '7');
    // The cashier changes the coffee while the call cannot hear the register.
    h.fakes.register.setQuantity('COF-I', 3);
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      WITHHELD,
    ]);

    const back = h.said().length;
    h.fakes.register.setAvailability(null);
    await h.settle(TURN_MS);
    expect(saidSince(h, back), 'what the call says once the view is whole').toEqual([ending]);
    expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
    const beforeOne = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expect(callsOf(h, beforeOne, 'request.submit'), 'what the 1 sends').toEqual([]);
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);
  });
});

describe('[T13] what is read as before while the call cannot check the bill, and a solo call', () => {
  it('[T13] [T06] a withdraw offer asked for with 6 while the view of the bill is stale is read in its own words, and read again by 7; the gate arms after it, and a fresh 1 withdraws the request once', async () => {
    const h = await staffedCall();
    await removalSent(h);

    const mark = h.said().length;
    h.fakes.register.setAvailability('stale');
    await h.settle();
    await pressAndWait(h, '6');
    expect(saidSince(h, mark), 'the notice, then the status and the offer').toEqual([
      FEED_LOSS,
      SENDING,
      OFFER_WITHOUT_ITEM,
    ]);
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state, 'the offer was heard to the end').toBe('armed');
    h.press('7');
    await h.settle();
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state, 'the offer read again was heard').toBe('armed');
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      SENDING,
      OFFER_WITHOUT_ITEM,
      OFFER_WITHOUT_ITEM,
    ]);

    h.fakes.register.setAvailability(null);
    await h.settle();
    const beforeOne = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expect(callsOf(h, beforeOne, 'request.withdraw'), 'withdrawals').toEqual(['request.withdraw']);
    expect(h.fakes.request.latest()?.status, 'the request').toBe('WITHDRAWN');
  });

  it('[T13] [T06] a withdraw offer made while the view of the bill was whole and read after it went stale is read as on a call that can check the bill, and a fresh 1 after it withdraws the request once', async () => {
    const expected = await offerOnLiveCall();
    const h = await staffedCall();
    await removalSent(h);

    const mark = h.said().length;
    h.press('6');
    // The offer is made; the view goes stale before its words are sent.
    expect(h.callSession.gate.pending()?.subject.kind, 'the offer waits for its key').toBe(
      'withdrawal',
    );
    expect(saidSince(h, mark), 'what was sent before the view went stale').toEqual([]);
    h.fakes.register.setAvailability('stale');
    await h.settle(TURN_MS);
    expect(saidSince(h, mark), 'the notice, then the status and the offer').toEqual([
      FEED_LOSS,
      ...expected,
    ]);
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state, 'the offer was heard to the end').toBe('armed');
    expect(saidSince(h, mark), 'everything said while the bill could not be checked').toEqual([
      FEED_LOSS,
      ...expected,
    ]);

    h.fakes.register.setAvailability(null);
    await h.settle();
    const beforeOne = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expect(callsOf(h, beforeOne, 'request.withdraw'), 'withdrawals').toEqual(['request.withdraw']);
    expect(h.fakes.request.latest()?.status, 'the request').toBe('WITHDRAWN');
  });

  it('[T13] [T06] a solo call is never withheld: its view of the bill is always available, so the first reading and 7 read the removal in full, and one fresh 1 sends it', async () => {
    const readback = await menuReadbackOnLiveCall(REMOVAL);
    const h = await soloCall();
    await coffeeChosenInMenu(h);

    const mark = h.said().length;
    h.press(REMOVAL.key);
    await h.settle();
    expect(saidSince(h, mark), 'the first reading').toEqual([readback]);
    await h.armReadback();
    h.press('7');
    await h.settle();
    expect(saidSince(h, mark), 'the first reading and the reading 7 gives').toEqual([
      readback,
      readback,
    ]);
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state, 'the gate arms after the reading').toBe('armed');
    const beforeOne = h.fakes.calls.length;
    await pressAndWait(h, '1');
    expectSentOnce(h, beforeOne, REMOVAL);
  });
});

describe('[T06] [F08] the lines in place of a reading name the words first and then the keys, and only while speech is paused the keys alone', () => {
  /** The question is being read: the removal of the coffee, or the offer to withdraw it. */
  async function readingOf(h: ConversationHarness, kind: 'draft' | 'offer'): Promise<void> {
    if (kind === 'draft') {
      await coffeeChosenInMenu(h);
      h.press(REMOVAL.key);
      await h.settle();
    } else {
      await removalSent(h);
      await pressAndWait(h, '6');
    }
    const pending = h.callSession.gate.pending();
    expect(pending?.state, 'the question is being read').toBe('reading');
    expect(pending?.subject.kind).toBe(kind === 'draft' ? 'draft' : 'withdrawal');
    h.fresh();
  }

  /** Every line sent so far but the question was heard to its end, so none of them comes again. */
  function otherLinesHeard(h: ConversationHarness): void {
    const question = h.callSession.gate.pending()?.utteranceId;
    for (const { id } of h.tracker.sent()) if (id !== question) h.tracker.finish(id);
  }

  /** The reading is cut off, and whatever the call then says by itself is said. */
  async function cutOff(h: ConversationHarness): Promise<void> {
    h.interrupt();
    await h.settle(REPLAY_WAIT_MS);
  }

  it.each(['draft', 'offer'] as const)(
    '[T06] [F08] the %s is cut off three times, and a key was the last thing the caller did: the words come first in the line all the same',
    async (kind) => {
      const h = await staffedCall();
      await readingOf(h, kind);
      otherLinesHeard(h);
      await cutOff(h);
      await cutOff(h);
      // The second replay is heard to its end, and 7 has the question read once more.
      await h.armReadback();
      h.press('7');
      await h.settle();
      h.fresh();
      await cutOff(h);
      expect(h.callSession.gate.pending()?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      expect(h.fresh()).toEqual([STOPPED[kind]]);
    },
  );

  it.each(['draft', 'offer'] as const)(
    '[T06] [F08] the %s is cut off three times while speech is paused: the line gives the keys alone',
    async (kind) => {
      const h = await staffedCall();
      await pressAndWait(h, '*');
      expect(h.callSession.paused(), 'speech is paused').toBe(true);
      await readingOf(h, kind);
      otherLinesHeard(h);
      await cutOff(h);
      await cutOff(h);
      h.fresh();
      await cutOff(h);
      expect(h.callSession.gate.pending()?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      expect(h.fresh()).toEqual([STOPPED_WHILE_PAUSED[kind]]);
    },
  );

  it.each([
    [
      'speech is on',
      false,
      'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
    ],
    [
      'speech is paused',
      true,
      'The message was interrupted three times, so nothing was sent. Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.',
    ],
  ] as const)(
    '[T06] [T13] the third interruption of a request comes as the view of the bill goes stale, and %s: the line offers to try again, in the form of that moment',
    async (_when, paused, line) => {
      const h = await staffedCall();
      if (paused) await pressAndWait(h, '*');
      expect(h.callSession.paused()).toBe(paused);
      await readingOf(h, 'draft');
      otherLinesHeard(h);
      await cutOff(h);
      await cutOff(h);
      h.fresh();
      h.interrupt();
      h.fakes.register.setAvailability('stale');
      await h.settle(REPLAY_WAIT_MS);
      expect(h.callSession.gate.pending()?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);
      const said = h.fresh();
      expect(said.filter((text) => text !== FEED_LOSS)).toEqual([line]);
      expect(said, 'the notice, once').toHaveLength(2);
    },
  );

  it('[T13] [F08] the bill cannot be checked while speech is paused: 7 and a 1 get the line with the keys alone, and nothing is sent', async () => {
    const h = await staffedCall();
    await pressAndWait(h, '*');
    expect(h.callSession.paused(), 'speech is paused').toBe(true);
    await readingOf(h, 'draft');
    await h.armReadback();
    h.fakes.register.setAvailability('stale');
    await h.settle(TURN_MS);
    expect(h.fresh()).toEqual([FEED_LOSS]);
    for (const key of ['7', '1']) {
      await pressAndWait(h, key);
      expect(h.fresh(), `the key ${key}`).toEqual([WITHHELD_WHILE_PAUSED]);
    }
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);
  });
});
