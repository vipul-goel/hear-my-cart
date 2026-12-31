import { afterEach, expect, it } from 'vitest';

import { withdrawOffer } from '../../templates/readback/index.js';
import { welcome } from '../../templates/welcome.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { MENU_LEFT } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { CallMode } from '../types.js';
import {
  COFFEE,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  pressKey,
  sendRemoval,
} from './key-lines-support.js';
import {
  PAUSE_NOTICE,
  SOLO_RECEIVED,
  STATUS_CHANGED_ENDED,
  STATUS_WORDS_SENTENCE,
  WELCOME_DISCLOSURE,
  firstLineAlone,
  firstLineWhole,
  heard,
  receive,
  statusOf,
} from './key-sentence-support.js';
import { MODES, noActionIn } from './menu-repeat-support.js';
import {
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * A copy of a line with a sentence that holds in one place of the call, sent again by the speech
 * queue after a platform error (docs/FEATURES.md, F08: speech that could not be sent is queued
 * again). The copy is worded as the call stands when it is sent, as a line said again is: with
 * that sentence while the call is in the place it is true for, and without it once the call has
 * left that place before the copy is sent. Every other sentence is said, in the same order.
 *
 * - The welcome names its choices while it still waits for one. A 1 that starts a solo demo, or a
 *   2 that connects a call linked to its lane, leaves it.
 * - "Connected." says what to ask in the linked call. The hash key into the keypad menu, where
 *   speech is not taken up, leaves it. The solo start line has no such sentence: its copy is the
 *   same in every place.
 * - The pause message names star while speech is paused and the call is outside the keypad menu. A
 *   second star, which turns speech on again, and the hash key into the menu leave that place.
 * - The line that an offer to withdraw ended as the request's status changed says how to get the
 *   status, outside the keypad menu and a draft's readback: in words here, as the offer ended by
 *   itself. The hash key into the menu leaves that place. The receipt of a request in a solo demo
 *   has no such sentence: its copy is the same in every place.
 *
 * Each call has sent the line last, and the line is not known to have finished or to have been
 * cut off, when the platform reports an error through the call session: the speech queue queues a
 * copy of it, which is sent when the call's timers run. The keys of a test are handled before
 * that, with nothing run between them. Then every line sent is checked, in order, word for word,
 * and what the key the copy names does at that moment. The calls are those of the conversation
 * tests: instant coffee (two packets), rice, bread and tea (one each) on the bill; the request is
 * the removal of instant coffee, sent through the keypad menu.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const records = h.capture.records();
    const empty = records.filter((record) => record.event === 'speechRenderEmpty');
    expect(empty, 'lines dropped as empty').toEqual([]);
    const logged = records.filter((record) => record.event === 'speechSent');
    expect(logged.length, 'lines logged as sent, one for each line sent').toBe(h.said().length);
  }
});

/** How each mode is taken up at the welcome: 1 on a new call, or 2 on a call linked to its lane. */
const CHOICE: Readonly<Record<CallMode, '1' | '2'>> = Object.freeze({ solo: '1', staffed: '2' });

/** A new call, unpaired for a solo demo or linked to its lane, once the welcome has been sent. */
async function welcomeSent(mode: CallMode): Promise<ConversationHarness> {
  const h = conversationHarness({ start: mode === 'solo' ? 'unpaired' : 'linked' });
  callsOfThisTest.push(h);
  expect(await heard(h), 'the welcome').toEqual([welcome()]);
  return h;
}

/** The linked call of a solo demo or of a staffed checkout, its first line sent last. */
async function linkedCall(mode: CallMode): Promise<ConversationHarness> {
  const h = mode === 'solo' ? await soloCall() : await staffedCall();
  callsOfThisTest.push(h);
  expect(h.said().at(-1), 'the line sent last').toBe(firstLineWhole(mode));
  return h;
}

/** The same call once star alone has paused speech: the pause message, whole. */
async function pausedCall(mode: CallMode): Promise<ConversationHarness> {
  const h = await linkedCall(mode);
  expect(await pressKey(h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
  expect(h.callSession.paused(), 'speech is paused').toBe(true);
  return h;
}

/** A solo demo with the removal sent, then received: its receipt, whole. */
async function receiptSent(): Promise<ConversationHarness> {
  const h = await linkedCall('solo');
  await sendRemoval(h);
  const received = receive(h);
  expect(await heard(h), 'the receipt').toEqual([statusOf(h, received)]);
  return h;
}

/**
 * A staffed call with the removal sent; while the offer to withdraw it is read, the request reaches
 * the cashier's screen, which ends the offer: its status, then that the status changed, so it was
 * not withdrawn, whole.
 */
async function offerEndedSent(): Promise<ConversationHarness> {
  const h = await linkedCall('staffed');
  await sendRemoval(h);
  await offerWithdrawal(h);
  const received = receive(h);
  expect(await heard(h), 'the lines sent').toEqual([statusOf(h, received), STATUS_CHANGED_WHOLE]);
  return h;
}

/** How many records of `event` the call logged. */
function loggedCount(h: ConversationHarness, event: string): number {
  return h.capture.records().filter((record) => record.event === event).length;
}

/**
 * The platform reports an error, delivered to the call session as the relay delivers it. The
 * speech queue queues a copy of the line sent last; nothing is sent until the call's timers run.
 */
function platformError(h: ConversationHarness): void {
  const before = loggedCount(h, 'speechQueuedAgain');
  const message = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
  expect(loggedCount(h, 'speechQueuedAgain'), 'copies queued for the error').toBe(before + 1);
}

/** `keys`, handled before anything queued is sent: nothing is sent until the call's timers run. */
function pressBeforeTheCopy(h: ConversationHarness, keys: string): void {
  h.press(keys);
  expect(h.fresh(), 'what is sent before the timers run').toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** The draft dialog's line for an offer that ended as the request's status changed, whole. */
const STATUS_CHANGED_WHOLE = `${STATUS_CHANGED_ENDED} ${STATUS_WORDS_SENTENCE}`;

/** The name of the first line of a mode, as the test names say it. */
function firstLineName(mode: CallMode): string {
  return mode === 'solo' ? 'the solo start line' : '"Connected."';
}

/** Help in the linked call. */
function linkedHelp(mode: CallMode): string {
  return helpWords(keypad.table('linked', mode), false);
}

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** The status of the latest request, then the offer to withdraw it. */
function statusThenOffer(h: ConversationHarness): string[] {
  return [statusOf(h, h.fakes.request.latest()), withdrawOffer(lineOf(h, COFFEE).item)];
}

/** Star, then what it does: every line sent for it, and whether speech is paused afterwards. */
async function star(h: ConversationHarness): Promise<{ said: string[]; paused: boolean }> {
  const said = await pressKey(h, '*');
  return { said, paused: h.callSession.paused() };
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

/* ------------------------------------------------------------------------------------------ *
 * The welcome
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = CHOICE[mode];
  const at = mode === 'solo' ? 'a new call' : 'a new call linked to its lane';

  it(`[T12][F01][F08] ${at}, the welcome sent: a platform error, and nothing else before the copy is sent: the copy of the welcome, whole, as the welcome still waits for a choice; ${choice} then takes up the mode`, async () => {
    const h = await welcomeSent(mode);
    platformError(h);
    expect(await heard(h), 'the lines sent').toEqual([welcome()]);
    expect(await pressKey(h, choice), `${choice} at the welcome`).toEqual([firstLineWhole(mode)]);
  });

  it(`[T12][F01][F08] ${at}, the welcome sent: a platform error, then ${choice} before the copy is sent: the welcome no longer waits for a choice, so the copy is said without its two sentences of choices, then ${firstLineName(mode)} whole; 0 then gives help`, async () => {
    const h = await welcomeSent(mode);
    platformError(h);
    pressBeforeTheCopy(h, choice);
    expect(await heard(h), 'the lines sent').toEqual([WELCOME_DISCLOSURE, firstLineWhole(mode)]);
    expect(await pressKey(h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The solo start line and "Connected."
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const first = firstLineName(mode);

  it(`[T12][F01][F08] ${mode} call, ${first} sent: a platform error, and nothing else before the copy is sent: the copy of ${first}, whole, as the call is in the linked call; 0 then gives help`, async () => {
    const h = await linkedCall(mode);
    platformError(h);
    expect(await heard(h), 'the lines sent').toEqual([firstLineWhole(mode)]);
    expect(await pressKey(h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
  });

  it(`[T12][F01][F04][F08] ${mode} call, ${first} sent: a platform error, then the hash key before the copy is sent: the call is in the keypad menu, so the copy is said without a sentence that says what to ask, then the item line; 0 in the item list leaves the menu`, async () => {
    const h = await linkedCall(mode);
    platformError(h);
    pressBeforeTheCopy(h, '#');
    expect(await heard(h), 'the lines sent').toEqual([firstLineAlone(mode), opened(h)]);
    expect(await pressKey(h, '0'), '0 in the item list').toEqual([MENU_LEFT]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The pause message
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  it(`[T12][F03][F08] ${mode} call, the pause message sent: a platform error, and nothing else before the copy is sent: the copy of the pause message, whole, as speech is still paused outside the keypad menu; star then resumes speech`, async () => {
    const h = await pausedCall(mode);
    platformError(h);
    expect(await heard(h), 'the lines sent').toEqual([SPEECH_PAUSED]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03][F08] ${mode} call, the pause message sent: a platform error, then star before the copy is sent: speech is on again, so the copy is said without "Press star to resume.", then that speech is on again; star then pauses speech`, async () => {
    const h = await pausedCall(mode);
    platformError(h);
    pressBeforeTheCopy(h, '*');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, SPEECH_RESUMED]);
    expect(h.callSession.paused(), 'speech is paused').toBe(false);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_PAUSED], paused: true });
  });

  it(`[T12][F03][F04][F08] ${mode} call, the pause message sent: a platform error, then the hash key before the copy is sent: the call is in the keypad menu, so the copy is said without "Press star to resume.", then the item line; star in the item list has no action`, async () => {
    const h = await pausedCall(mode);
    platformError(h);
    pressBeforeTheCopy(h, '#');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, opened(h)]);
    expect(h.inputMode(), 'the input mode').toBe('menu');
    expect(await star(h), 'star in the item list').toEqual({
      said: [noActionIn('guidedItems', mode)],
      paused: true,
    });
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The receipt in a solo demo
 * ------------------------------------------------------------------------------------------ */

it('[T12][F06][F08] solo call, the receipt of its request sent: a platform error, and nothing else before the copy is sent: the copy of the receipt, whole, as the call is outside the keypad menu; 9 then reaches the simulated cashier', async () => {
  const h = await receiptSent();
  platformError(h);
  expect(await heard(h), 'the lines sent').toEqual([statusOf(h, h.fakes.request.latest())]);
  await nineActs(h);
});

it('[T12][F04][F06][F08] solo call, the receipt of its request sent: a platform error, then the hash key before the copy is sent: the call is in the keypad menu, and the copy is said whole, as it names no key, then the item line; 9 in the item list has no action', async () => {
  const h = await receiptSent();
  platformError(h);
  pressBeforeTheCopy(h, '#');
  expect(await heard(h), 'the lines sent').toEqual([SOLO_RECEIVED, opened(h)]);
  expect(await pressKey(h, '9'), '9 in the item list').toEqual([noActionIn('guidedItems', 'solo')]);
});

/* ------------------------------------------------------------------------------------------ *
 * The draft dialog's line that says how to get the status
 * ------------------------------------------------------------------------------------------ */

it("[T12][F05][F08] staffed call, the offer to withdraw ended as the request reached the cashier's screen, and that line sent: a platform error, and nothing else before the copy is sent: the copy, whole, as the call is outside the keypad menu; 6 then gives the status", async () => {
  const h = await offerEndedSent();
  platformError(h);
  expect(await heard(h), 'the lines sent').toEqual([STATUS_CHANGED_WHOLE]);
  expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
});

it('[T12][F04][F05][F08] staffed call, the offer to withdraw ended as the request reached the cashier\'s screen, and that line sent: a platform error, then the hash key before the copy is sent: the call is in the keypad menu, so the copy is said without "You can ask for its status.", then the item line; 6 in the item list has no action', async () => {
  const h = await offerEndedSent();
  platformError(h);
  pressBeforeTheCopy(h, '#');
  expect(await heard(h), 'the lines sent').toEqual([STATUS_CHANGED_ENDED, opened(h)]);
  expect(await pressKey(h, '6'), '6 in the item list').toEqual([
    noActionIn('guidedItems', 'staffed'),
  ]);
});
