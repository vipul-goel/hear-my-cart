import type { Request } from '@hear-my-cart/contracts';
import { afterEach, expect, it } from 'vitest';

import { draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import {
  draftRefusalText,
  keyResultText,
  statusSentence,
  withdrawalEndedText,
} from '../draft/spoken.js';
import { MENU_LEFT, actionLine } from '../guided/index.js';
import type { CallMode, KeypadContext } from '../types.js';
import {
  COFFEE,
  RICE,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  pressKey,
  quietMs,
  saidWithin,
  sendRemoval,
  statusForSix,
  stopReplays,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  CANCELLED_CLOSED,
  SOLO_RECEIVED,
  SOLO_RECEIVED_ALONE,
  STATUS_CHANGED_ENDED,
  STATUS_KEY_SENTENCE,
  STATUS_QUESTION,
  STATUS_WORDS_SENTENCE,
  coffeeRemoval,
  decline,
  heard,
  receive,
  says,
  statusOf,
} from './key-sentence-support.js';
import {
  BY_SEVEN,
  REPEATS,
  isReadback,
  keyAndItsLine,
  noActionIn,
  readyRefused,
  sendHeard,
  statusNow,
} from './menu-repeat-support.js';
import { soloCall, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * Two kinds of line about a request, when keys or speech come before they are sent
 * (docs/FEATURES.md, F05, F06 and sections 6.2, 6.4 and 7.4):
 *
 * - The receipt of a request in a solo demo, "The simulated cashier received your request and is
 *   checking it.", said as an outcome when the request is received and as the answer to 6 or to the
 *   status asked for in speech. It names no key, so it is the same in every place. Sent once the
 *   request is no longer with the simulated cashier, it says only that the request was received.
 * - The draft dialog's lines that end with how to get the status: how an offer to withdraw ended
 *   when the request's status changed, and how a cancelled offer ended once the request had
 *   closed. The sentence is "Press 6 for its status." in answer to a key and "You can ask for its
 *   status." in answer to speech and in what the call says by itself.
 *
 * Each of the second kind is said with that sentence only while the call is still
 * in the place it was queued for when it is sent: outside the keypad menu and a draft's readback,
 * or, for a line queued while the keypad menu was open, the menu where it stood. The hash key into
 * the keypad menu, a spoken change that opens a readback once no request is open, and any move of
 * the menu for a line queued in it leave that place; a call that leaves and comes back before the
 * line is sent says it without that sentence too. An offer to withdraw that waits, opened by 6 or
 * by the status asked for in speech, leaves the call where it is; so does the hash key that ends a
 * stopped offer and opens the menu for the line that ending queued, which is said whole in the
 * menu. Every other sentence is always said.
 *
 * A receipt that the caller cut into is kept and said again: by 7 or a repeat asked for in speech
 * in the linked call, with nothing after it, also once the keypad menu was opened and left; and in
 * the keypad menu once the hash key has opened it. The line that the status changed, so the request
 * was not withdrawn, said again while that request is open by 7 or by a repeat asked for in speech
 * in the linked call, is said whole, with the key for 7 and in words for the spoken repeat, also
 * when it was first said without that sentence. Once a request was sent after that line, a repeat
 * says the status of that request instead, whether the status is the last thing said or why the
 * cashier's Ready was refused was said after it.
 *
 * Each burst gives its inputs, and the cashier's steps, with nothing run between them, then checks
 * every line sent, in order, word for word, and what the key the lines name does at that moment.
 * The calls are those of the conversation tests: instant coffee (two packets), rice, bread and tea
 * (one each) on the bill; the request is the removal of instant coffee, sent through the keypad
 * menu.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

const callsOfThisTest: ConversationHarness[] = [];

/** How many lines a call drops as empty, where a test states it. Every other call drops none. */
const statedEmpty = new WeakMap<ConversationHarness, number>();

/** The priority of each line the call dropped as empty so far, oldest first. */
function droppedAsEmpty(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'speechRenderEmpty')
    .map((record) => record.priority);
}

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const records = h.capture.records();
    expect(droppedAsEmpty(h).length, 'lines dropped as empty').toBe(statedEmpty.get(h) ?? 0);
    const logged = records.filter((record) => record.event === 'speechSent');
    expect(logged.length, 'lines logged as sent, one for each line sent').toBe(h.said().length);
  }
});

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/** The linked call of a solo demo or of a staffed checkout, with the removal sent and open. */
async function requestOpenCall(mode: CallMode): Promise<Call> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  callsOfThisTest.push(h);
  await sendRemoval(h);
  return { h, resolver, mode };
}

/** A solo demo whose request was received: its receipt said whole and heard to the end. */
async function receivedCall(): Promise<Call> {
  const c = await requestOpenCall('solo');
  const received = receive(c.h);
  expect(await heard(c.h), 'the receipt').toEqual([statusOf(c.h, received)]);
  c.h.tracker.finish();
  return c;
}

/**
 * A solo demo whose request was received; the caller cut into its receipt before it finished, so
 * it is kept to be said again. Nothing is said for the cut, and the quiet window after it has not
 * run out.
 */
async function receiptKeptCall(): Promise<Call> {
  const c = await requestOpenCall('solo');
  const received = receive(c.h);
  expect(await heard(c.h), 'the receipt').toEqual([statusOf(c.h, received)]);
  c.h.interrupt();
  expect(await heard(c.h), 'what is said for the cut').toEqual([]);
  return c;
}

/** A staffed call with the removal open and the offer to withdraw it being read. */
async function offerCall(): Promise<Call> {
  const c = await requestOpenCall('staffed');
  await offerWithdrawal(c.h);
  return c;
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** The readback of the draft the call holds now. */
function readbackNow(h: ConversationHarness): string {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  return draftReadback(facts);
}

/** The status of the latest request as 6 says it, then the offer to withdraw it. */
function statusThenOffer(h: ConversationHarness): string[] {
  return [statusForSix(h), withdrawOffer(lineOf(h, COFFEE).item)];
}

/** The receipt of the latest request in a solo demo, whole, as the call says it today. */
function receiptWhole(h: ConversationHarness): string {
  return statusOf(h, h.fakes.request.latest());
}

/**
 * The draft dialog's line for an offer that ended as the request's status changed, whole, as it is
 * said in answer to a key.
 */
const STATUS_CHANGED_WHOLE = `${STATUS_CHANGED_ENDED} ${STATUS_KEY_SENTENCE}`;

/** The same line, whole, as the call says it by itself or in answer to speech. */
const STATUS_CHANGED_IN_WORDS = `${STATUS_CHANGED_ENDED} ${STATUS_WORDS_SENTENCE}`;

/** 9 or 6 in a context of the keypad menu: a key with no action, which gets the prompt for it. */
async function noActionThere(
  h: ConversationHarness,
  key: '6' | '9',
  context: KeypadContext,
  mode: CallMode,
): Promise<void> {
  expect(await pressKey(h, key), `${key} in the keypad menu`).toEqual([noActionIn(context, mode)]);
}

/** 9 in the linked call of a solo demo with a request open: a signal to the simulated cashier. */
async function nineActs(h: ConversationHarness): Promise<void> {
  const before = h.fakes.calls.length;
  expect(await pressKey(h, '9'), 'what is said for 9').toEqual([]);
  const signals = h.fakes.calls
    .slice(before)
    .flatMap((call) => (call.method === 'session.soloSignal' ? [call] : []));
  expect(
    signals.map((call) => ({ signal: call.signal, ok: call.result.ok })),
    'what 9 sent to the simulated cashier',
  ).toEqual([{ signal: 'advance', ok: true }]);
}

/** 9 while a confirmation is read: the gate takes it, and it reaches no simulated cashier. */
async function nineTakenBy(h: ConversationHarness, subject: 'draft' | 'withdrawal'): Promise<void> {
  const before = h.fakes.calls.length;
  expect(await keyAndItsLine(h, '9'), 'what is said for 9').toEqual([
    keyResultText('early', subject),
  ]);
  expect(
    h.fakes.calls.slice(before).filter((call) => call.method === 'session.soloSignal'),
    'what 9 sent to the simulated cashier',
  ).toEqual([]);
}

/** What the fake request book answered to each withdrawal asked of it, oldest first. */
function withdrawals(h: ConversationHarness): string[] {
  return h.fakes.calls.flatMap((call) =>
    call.method === 'request.withdraw' ? [call.result.ok ? 'withdrawn' : call.result.error] : [],
  );
}

/* ------------------------------------------------------------------------------------------ *
 * The words
 * ------------------------------------------------------------------------------------------ */

it("[F05][F06] the receipt in a solo demo names no key, and the ends of an offer to withdraw that name 6 are today's sentences: those always said, then the sentence that names a key", async () => {
  const c = await requestOpenCall('solo');
  const received = receive(c.h);
  expect(statusOf(c.h, received), 'the receipt').toBe(SOLO_RECEIVED);
  expect(await heard(c.h), 'the receipt, said alone').toEqual([SOLO_RECEIVED]);
  expect(withdrawalEndedText('targetChanged', true), 'the offer ended by a status change').toBe(
    STATUS_CHANGED_WHOLE,
  );
  expect(withdrawalEndedText('cancelled', false), 'the offer cancelled once closed').toBe(
    `${CANCELLED_CLOSED} ${STATUS_KEY_SENTENCE}`,
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The receipt in a solo demo: the call leaves its place before it is sent
 * ------------------------------------------------------------------------------------------ */

it('[F04][F06] solo call with a request open: the request is received, then the hash key before the receipt is sent: the receipt naming no key, then the item line; 9 in the item list has no action', async () => {
  const { h } = await requestOpenCall('solo');
  receive(h);
  h.press('#');
  expect(await heard(h), 'the lines sent').toEqual([SOLO_RECEIVED, opened(h)]);
  await noActionThere(h, '9', 'guidedItems', 'solo');
});

it('[F04][F06] solo call with a request open: the request is received, then the hash key and 0 before the receipt is sent: the call left and came back, so the receipt is said naming no key, then the line that the menu was left; 9 then reaches the simulated cashier', async () => {
  const { h } = await requestOpenCall('solo');
  receive(h);
  h.press('#0');
  expect(await heard(h), 'the lines sent').toEqual([SOLO_RECEIVED, MENU_LEFT]);
  await nineActs(h);
});

/** A move of the keypad menu from its first item, and the line it gets. */
interface MenuMove {
  readonly key: '0' | '1' | '2';
  readonly what: string;
  line(h: ConversationHarness): string;
  /** What 9, or 6 in a staffed call, does once the menu has moved. */
  probe(h: ConversationHarness): Promise<void>;
}

const MENU_MOVES: readonly MenuMove[] = [
  {
    key: '2',
    what: 'the next item',
    line: (h) => itemLineOf(h, 'plain', RICE),
    probe: (h) => noActionThere(h, '9', 'guidedItems', 'solo'),
  },
  {
    key: '1',
    what: 'the action line',
    line: (h) => actionLine(lineOf(h, COFFEE).item),
    probe: (h) => noActionThere(h, '9', 'guidedAction', 'solo'),
  },
  {
    key: '0',
    what: 'the line that the menu was left',
    line: () => MENU_LEFT,
    probe: (h) => nineActs(h),
  },
];

for (const move of MENU_MOVES) {
  it(`[F04][F06] solo call with a request open, in the item list: the request is received, then ${move.key} before the receipt is sent: the menu moved from where the receipt was queued, so it is said naming no key, then ${move.what}`, async () => {
    const { h } = await requestOpenCall('solo');
    expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual([opened(h)]);
    receive(h);
    h.press(move.key);
    expect(await heard(h), 'the lines sent').toEqual([SOLO_RECEIVED, move.line(h)]);
    await move.probe(h);
  });
}

it('[F05][F06] solo call with a request open: the request is received, then the cashier declines it and a spoken change opens a readback before the receipt is sent: the receipt naming no key, the decline, then the readback; 9 while it is read is taken by the confirmation', async () => {
  const c = await requestOpenCall('solo');
  receive(c.h);
  const declined = decline(c.h);
  await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
  // The line that follows a closed request in a solo demo is dropped as empty, and no other line of
  // the call is: a readback was opened before it went out, and nothing gives a review total there.
  statedEmpty.set(c.h, 1);
  expect(droppedAsEmpty(c.h), 'lines dropped as empty before the lines are sent').toEqual([]);
  expect(await heard(c.h), 'the lines sent').toEqual([
    SOLO_RECEIVED_ALONE,
    statusOf(c.h, declined),
    readbackNow(c.h),
  ]);
  expect(droppedAsEmpty(c.h), 'lines dropped as empty').toEqual(['outcome']);
  expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('draft');
  await nineTakenBy(c.h, 'draft');
});

it('[F05][F06] solo call with the request received: 6, then 2 and the hash key before anything is sent: the status naming no key, that the request was not withdrawn and is still open, then the item line; 9 in the item list has no action', async () => {
  const { h } = await receivedCall();
  h.press('62#');
  expect(await heard(h), 'the lines sent').toEqual([
    SOLO_RECEIVED,
    withdrawalEndedText('cancelled', true),
    opened(h),
  ]);
  expect(h.fakes.request.open()?.status, 'the request').toBe('DELIVERED');
  await noActionThere(h, '9', 'guidedItems', 'solo');
});

/* ------------------------------------------------------------------------------------------ *
 * The receipt in a solo demo: the call stays where it was queued
 * ------------------------------------------------------------------------------------------ */

it('[F05][F06] solo call with a request open: the request is received, then 6 before the receipt is sent: the offer to withdraw that 6 opens leaves the call where it was, so the receipt is said whole, then the status, naming no key, and the offer; 9 while the offer is read is taken by the confirmation', async () => {
  const { h } = await requestOpenCall('solo');
  const received = receive(h);
  h.press('6');
  expect(await heard(h), 'the lines sent').toEqual([statusOf(h, received), ...statusThenOffer(h)]);
  expect(statusOf(h, received), 'the receipt').toBe(receiptWhole(h));
  expect(h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('withdrawal');
  await nineTakenBy(h, 'withdrawal');
});

it('[F05][F06] solo call with a request open: the request is received, then the status asked for in speech before the receipt is sent: the receipt whole, then the status, naming no key, and the offer to withdraw', async () => {
  const c = await requestOpenCall('solo');
  const received = receive(c.h);
  await says(c, STATUS_QUESTION, 'What is the status of my request?');
  expect(await heard(c.h), 'the lines sent').toEqual([
    statusOf(c.h, received),
    ...statusThenOffer(c.h),
  ]);
  expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('withdrawal');
});

it('[F05][F06] solo call with a request open: the request is received, then a spoken change before the receipt is sent: the change opens no readback while the request is open, so the receipt is said whole, then that a request is already open; 9 then reaches the simulated cashier', async () => {
  const c = await requestOpenCall('solo');
  const received = receive(c.h);
  await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
  // The refusal answers speech, so it says in words how to get the status.
  expect(await heard(c.h), 'the lines sent').toEqual([
    statusOf(c.h, received),
    statusSentence(draftRefusalText(c.h.fakes.query.view(), 'requestOpen', null), 'words'),
  ]);
  expect(c.h.callSession.gate.pending(), 'what waits for a key').toBeNull();
  await nineActs(c.h);
});

it('[F04][F06] solo call with a request open, in the item list: the request is received and its receipt is sent before the menu moves: it is said whole, naming no key; 9 has no action in the item list', async () => {
  const { h } = await requestOpenCall('solo');
  expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual([opened(h)]);
  const received = receive(h);
  expect(await heard(h), 'the lines sent').toEqual([statusOf(h, received)]);
  expect(statusOf(h, received), 'the receipt').toBe(SOLO_RECEIVED);
  await noActionThere(h, '9', 'guidedItems', 'solo');
});

/* ------------------------------------------------------------------------------------------ *
 * The receipt in a solo demo, said again
 * ------------------------------------------------------------------------------------------ */

it('[T12][F04][F06] solo call, the receipt cut into and kept to be said again: 7 and the hash key at once: the receipt, released by the 7, is sent in the keypad menu, so it is said naming no key, then the item line; 9 in the item list has no action', async () => {
  const { h } = await receiptKeptCall();
  h.press('7#');
  expect(await heard(h), 'the lines sent').toEqual([SOLO_RECEIVED, opened(h)]);
  await noActionThere(h, '9', 'guidedItems', 'solo');
});

it('[T12][F04][F06] solo call, the receipt cut into and kept to be said again: the hash key, then the quiet window after the cut: the receipt is said again in the keypad menu, naming no key; 9 in the item list has no action', async () => {
  const { h } = await receiptKeptCall();
  expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual([opened(h)]);
  expect(await saidWithin(h, quietMs(h)), 'the receipt, said again').toEqual([SOLO_RECEIVED]);
  await noActionThere(h, '9', 'guidedItems', 'solo');
});

for (const repeat of REPEATS) {
  const ids = repeat === BY_SEVEN ? '[T12][F04][F06]' : '[F04][F06]';

  it(`${ids} solo call with a request open: the request is received, then the hash key and 0 before the receipt is sent, so it is said naming no key; the caller cuts into it, and ${repeat.by} in the linked call says it again, whole, and nothing after it: not the first line of the call, the last answer before the menu, and not the line that the menu was left; 9 then reaches the simulated cashier`, async () => {
    const c = await requestOpenCall('solo');
    receive(c.h);
    c.h.press('#0');
    expect(await heard(c.h), 'the lines sent for the keys').toEqual([SOLO_RECEIVED, MENU_LEFT]);
    c.h.interrupt();
    expect(await heard(c.h), 'what is said for the cut').toEqual([]);
    // The repeat says the kept receipt, then the status, which has the same words as the receipt and
    // so is not said twice: that one answer is dropped as empty, and no other line of the call is.
    statedEmpty.set(c.h, 1);
    expect(droppedAsEmpty(c.h), `lines dropped as empty before ${repeat.by}`).toEqual([]);
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([receiptWhole(c.h)]);
    expect(droppedAsEmpty(c.h), `lines dropped as empty after ${repeat.by}`).toEqual(['answer']);
    await nineActs(c.h);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The draft dialog's lines that name 6: the call leaves the place before they are sent
 * ------------------------------------------------------------------------------------------ */

it("[F04][F05] staffed call, the offer to withdraw being read: the request reaches the cashier's screen, which ends the offer, then the hash key before anything is sent: the status, that the status changed and it was not withdrawn, without its sentence about the status, then the item line; 6 in the item list has no action", async () => {
  const { h } = await offerCall();
  const received = receive(h);
  h.press('#');
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, received),
    STATUS_CHANGED_ENDED,
    opened(h),
  ]);
  await noActionThere(h, '6', 'guidedItems', 'staffed');
});

it("[F04][F05] staffed call, the offer to withdraw being read: the request reaches the cashier's screen, which ends the offer, then the hash key and 0 before anything is sent: the call left and came back, so the line that the status changed is said without its sentence about the status, then the line that the menu was left; 6 then gives the status", async () => {
  const { h } = await offerCall();
  const received = receive(h);
  h.press('#0');
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, received),
    STATUS_CHANGED_ENDED,
    MENU_LEFT,
  ]);
  expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
});

it('[F05] staffed call, the offer to withdraw being read: the cashier declines the request, which ends the offer, then a spoken change opens a readback before anything is sent: the decline, that the status changed and it was not withdrawn, without its sentence about the status, then the readback', async () => {
  const c = await offerCall();
  const declined = decline(c.h);
  await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h), 'the lines sent').toEqual([
    statusOf(c.h, declined),
    STATUS_CHANGED_ENDED,
    readbackNow(c.h),
  ]);
  expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('draft');
  expect(await keyAndItsLine(c.h, '6'), '6 while the readback is read').toEqual([
    keyResultText('early', 'draft'),
  ]);
});

it('[T06][F04][F05] staffed call, the offer to withdraw being read: 2, then the cashier declines the request, then the hash key before anything is sent: the decline, that the request was not withdrawn, without its sentence about the status, then the item line; 6 in the item list has no action', async () => {
  const { h } = await offerCall();
  h.press('2');
  const declined = decline(h);
  h.press('#');
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, declined),
    CANCELLED_CLOSED,
    opened(h),
  ]);
  expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
  expect(withdrawals(h), 'withdrawals asked of the request book').toEqual([]);
  expect(h.inputMode(), 'the input mode').toBe('menu');
  await noActionThere(h, '6', 'guidedItems', 'staffed');
});

/** A move of the keypad menu from its first item in a staffed call, once the request has closed. */
const MOVES_AFTER_THE_OFFER: readonly MenuMove[] = [
  {
    key: '2',
    what: 'the next item',
    line: (h) => itemLineOf(h, 'plain', RICE),
    probe: (h) => noActionThere(h, '6', 'guidedItems', 'staffed'),
  },
  {
    key: '1',
    what: 'the action line',
    line: (h) => actionLine(lineOf(h, COFFEE).item),
    probe: (h) => noActionThere(h, '6', 'guidedAction', 'staffed'),
  },
  {
    key: '0',
    what: 'the line that the menu was left',
    line: () => MENU_LEFT,
    probe: async (h) => {
      expect(await pressKey(h, '6'), '6 in the linked call, with no request open').toEqual([
        statusOf(h, h.fakes.request.latest()),
      ]);
    },
  },
];

/** The input mode each move above leaves the call in: 2 and 1 stay in the keypad menu, 0 leaves it. */
const MODE_AFTER_THE_MOVE: Readonly<Record<MenuMove['key'], string>> = Object.freeze({
  '2': 'menu',
  '1': 'menu',
  '0': 'conversation',
});

for (const move of MOVES_AFTER_THE_OFFER) {
  it(`[T06][F04][F05] staffed call, the offer to withdraw stopped after its replays: the hash key ends it and opens the keypad menu, the cashier declines the request, then ${move.key} before anything is sent: the menu moved from where the line that ended the offer was queued, so it is said without its sentence about the status, after the decline, then ${move.what}`, async () => {
    const { h } = await offerCall();
    await stopReplays(h, () => withdrawOffer(lineOf(h, COFFEE).item));
    h.press('#');
    const declined = decline(h);
    h.press(move.key);
    expect(await heard(h), 'the lines sent').toEqual([
      statusOf(h, declined),
      CANCELLED_CLOSED,
      move.line(h),
    ]);
    expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
    expect(withdrawals(h), 'withdrawals asked of the request book').toEqual([]);
    expect(h.inputMode(), 'the input mode').toBe(MODE_AFTER_THE_MOVE[move.key]);
    await move.probe(h);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The draft dialog's lines that name 6: the call stays where they were queued
 * ------------------------------------------------------------------------------------------ */

it("[F05] staffed call, the offer to withdraw being read: the request reaches the cashier's screen, which ends the offer: the status, then that the status changed and it was not withdrawn, whole; 6 then gives the status", async () => {
  const { h } = await offerCall();
  const received = receive(h);
  // The offer ended by itself, so its line says in words how to get the status.
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, received),
    STATUS_CHANGED_IN_WORDS,
  ]);
  expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
});

it("[F05] staffed call, the offer to withdraw being read: the request reaches the cashier's screen, which ends the offer, then 6 before anything is sent: the offer to withdraw that 6 opens leaves the call where it was, so the line that the status changed is said whole while that offer waits; 6 while it is read is taken by the confirmation", async () => {
  const { h } = await offerCall();
  const received = receive(h);
  h.press('6');
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, received),
    STATUS_CHANGED_IN_WORDS,
    ...statusThenOffer(h),
  ]);
  expect(h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('withdrawal');
  expect(await keyAndItsLine(h, '6'), '6 while the offer is read').toEqual([
    keyResultText('early', 'withdrawal'),
  ]);
});

it('[T06][F04][F05] staffed call, the offer to withdraw stopped after its replays: the hash key, then the cashier declines the request before anything is sent: the hash key ended the offer and opened the keypad menu itself, so its line is said whole in the menu, naming 6, which has no action there, after the decline and before the item line', async () => {
  const { h } = await offerCall();
  const item = lineOf(h, COFFEE).item;
  await stopReplays(h, () => withdrawOffer(item));
  h.press('#');
  const declined = decline(h);
  expect(await heard(h), 'the lines sent').toEqual([
    statusOf(h, declined),
    withdrawalEndedText('cancelled', false),
    opened(h),
  ]);
  expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
  expect(withdrawals(h), 'withdrawals asked of the request book').toEqual([]);
  expect(h.inputMode(), 'the input mode').toBe('menu');
  await noActionThere(h, '6', 'guidedItems', 'staffed');
});

/* ------------------------------------------------------------------------------------------ *
 * The draft dialog's line that names 6, said again
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  const ids = repeat === BY_SEVEN ? '[T12][F05]' : '[F05]';

  const bySpeech =
    'staffed call, the offer to withdraw being read: the cashier declines the request, which ends the offer, and a spoken change opens a readback before anything is sent, so the line that the status changed is said without its sentence about the status; the new request is sent';
  const byMenu =
    'staffed call, the offer to withdraw being read: the cashier declines the request, which ends the offer, then the hash key before anything is sent, so the line that the status changed is said without its sentence about the status; a removal is sent from the keypad menu';

  /** The call up to the status of the request sent after the offer ended, by a spoken change. */
  const sentBySpeech = async (): Promise<Call> => {
    const c = await offerCall();
    const declined = decline(c.h);
    await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
    expect(await heard(c.h), 'the lines sent').toEqual([
      statusOf(c.h, declined),
      STATUS_CHANGED_ENDED,
      readbackNow(c.h),
    ]);
    await sendHeard(c.h);
    return c;
  };

  /** The call up to the status of the request sent after the offer ended, from the keypad menu. */
  const sentByMenu = async (): Promise<Call> => {
    const c = await offerCall();
    const declined: Request = decline(c.h);
    c.h.press('#');
    expect(await heard(c.h), 'the lines sent').toEqual([
      statusOf(c.h, declined),
      STATUS_CHANGED_ENDED,
      opened(c.h),
    ]);
    expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
      actionLine(lineOf(c.h, COFFEE).item),
    ]);
    isReadback(c.h, await pressKey(c.h, '2'));
    await sendHeard(c.h);
    return c;
  };

  it(`${ids} ${bySpeech}, and its status is said last: ${repeat.by} says that status again, not the line that the status changed; 6 then gives the status and the offer to withdraw`, async () => {
    const c = await sentBySpeech();
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
    expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
  });

  it(`${ids} ${bySpeech}, and the cashier's Ready refused as it is open: ${repeat.by} says the status of the new request, not the line that the status changed, as the request that line is about is no longer the open one; 6 then gives the status and the offer to withdraw`, async () => {
    const c = await sentBySpeech();
    await readyRefused(c.h);
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
    expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
  });

  it(`${ids} ${byMenu}, and its status is said last: ${repeat.by} says that status again, not the line that the status changed and not the menu's line; 6 then gives the status and the offer to withdraw`, async () => {
    const c = await sentByMenu();
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
    expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
  });

  it(`${ids} ${byMenu}, and the cashier's Ready refused as it is open: ${repeat.by} says the status of the removal sent, not the menu's line and not the line that the status changed, as the request that line is about is no longer the open one; 6 then gives the status and the offer to withdraw`, async () => {
    const c = await sentByMenu();
    await readyRefused(c.h);
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
    expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
  });

  it(`${ids} staffed call, the offer to withdraw being read: the request reaches the cashier's screen, which ends the offer, then the hash key and 0 before anything is sent, so the line that the status changed is said without its sentence about the status; with no request sent after that line, ${repeat.by} in the linked call says it again, whole; 6 then gives the status and the offer to withdraw`, async () => {
    const c = await offerCall();
    const received = receive(c.h);
    c.h.press('#0');
    expect(await heard(c.h), 'the lines sent').toEqual([
      statusOf(c.h, received),
      STATUS_CHANGED_ENDED,
      MENU_LEFT,
    ]);
    // What asks for the line again decides how its last sentence is said: 7 hears the key, and a
    // repeat asked for in speech hears what to say.
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([
      repeat === BY_SEVEN ? STATUS_CHANGED_WHOLE : STATUS_CHANGED_IN_WORDS,
    ]);
    expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
  });
}
