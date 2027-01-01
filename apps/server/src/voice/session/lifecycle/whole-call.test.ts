import type { Request } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { describe, expect, it } from 'vitest';

import { createFakeIntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  APPLIED,
  CALL_A,
  LANE_A,
  createWiringWorld,
  type ConnectedCall,
  type WiringWorld,
} from '../../../wiring/test-support.js';
import { createCallFlow } from '../../dialog/index.js';
import { apartFromTheReading } from '../../dialog/reading/in-log/test-support.js';
import { welcome } from '../../templates/index.js';
import { messages } from '../../twilio/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import {
  SPEECH_PER_WORD_MS,
  WORDS_HANDED_OVER_MS,
  countSpokenWords,
} from '../call/certainly-after.js';
import { createCallSession, createScriptedPlaybackTracker } from '../index.js';
import { CALLER_OFF, CALLER_ON } from '../playback/test-support.js';
import type { CallSession, ScriptedPlaybackTracker } from '../types.js';

/*
 * Whole calls of a staffed checkout over the register's own services, joined through the
 * composition root: the services and the voice wiring of the wiring's test support, on one fake
 * clock and scheduler, and the call session and the conversation built over the call's facades as
 * the voice plugin builds them, with a scripted playback tracker, so that a readback can be heard
 * to the end, and a socket that records what the caller is sent.
 *
 * What the caller hears is pinned as exact lists, in order, without what the call reads of the bill
 * by itself, which is told apart by the log (`heard`). So is what the call's facades passed on
 * to the call while it handled one input, read as soon as that input has been handled: a status
 * the services announce inside that handling waits in the speech queue, and is said once the
 * handling has returned. When the lane ends, everything the call is sent is pinned: the lines, then
 * the platform's end message, and nothing after it.
 *
 * The expected lines are the templates' words for the sample basket: instant coffee, two 200 g
 * packets, is the first line on the bill.
 */

const CONNECTED = 'Connected.';
const ITEM_LINE =
  'Keypad menu. Instant coffee, two packets. Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';
const ACTION_LINE =
  'You chose instant coffee. Press 1 to change the quantity, 2 to remove it, 3 for a price review, 4 for a discount review, or 0 to go back to the item list.';
const READBACK =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const SENDING = 'Sending your request.';
const RECEIPT_OUTSTANDING =
  'The register has not yet confirmed that your request is on the cashier’s screen.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const WITHDRAW_OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const WITHDRAWN = 'You withdrew your request for instant coffee. Two packets are on the register.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';

/** The last sentence of the words for the end of the lane: how the shopper carries on. */
const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';
const RESET_WORDS = `The cashier reset this checkout, so this call will end now. ${PAIR_AGAIN}`;
const CANCELLED_WORDS = `The cashier cancelled this checkout, so this call will end now. ${PAIR_AGAIN}`;
const SESSION_ENDED_WORDS = `The checkout session has ended, so this call will end now. ${PAIR_AGAIN}`;
const UNCONFIRMED =
  'Your request for instant coffee was approved, but the register has not confirmed the change. Please check with the cashier.';
/** The platform's end message, exactly as the call is sent it. */
const END = { type: 'end' };

/** The receipt notice comes this long after a request is queued with no receipt. */
const RECEIPT_NOTICE_MS = 5_000;
/** An approved request with no verified result becomes UNCERTAIN this long after the approval. */
const UNCERTAIN_MS = 10_000;
/** Past every request deadline: the longest, the pre-approval expiry, is 120 seconds. */
const PAST_EVERY_DEADLINE_MS = 130_000;
/** How long the caller speaks: the shortest time from the first sign to the words on a live call. */
const SPEECH_MS = 500;

interface RecordingPort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
}

interface WholeCall {
  readonly world: WiringWorld;
  readonly at: BasketScope;
  readonly call: ConnectedCall;
  readonly session: CallSession;
  readonly tracker: ScriptedPlaybackTracker;
  readonly guardMs: number;
  /** Every line the caller was sent, oldest first, but for those of the reading of the bill. */
  heard(): readonly string[];
  /** Every message the call was sent, lines and controls alike, oldest first. */
  sent(): OutboundRelayMessage[];
}

type CallMessage = ReturnType<WiringWorld['callMessages']>[number];

function voiceConfig(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected the default configuration');
  return loaded.config;
}

function recordingPort(): RecordingPort {
  const sent: OutboundRelayMessage[] = [];
  let open = true;
  return {
    sent,
    get open(): boolean {
      return open;
    },
    send(message: OutboundRelayMessage): boolean {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    close(): void {
      open = false;
    },
  };
}

/** Lets due timers and pending promise work run, then moves time on by `ms`. */
function flush(call: WholeCall, ms = 0): Promise<void> {
  return call.world.scheduler.advanceByAsync(ms);
}

function deliver(call: WholeCall, wire: Record<string, unknown>): void {
  const message = messages.relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  call.session.onMessage(message);
}

function press(call: WholeCall, key: string): void {
  deliver(call, { type: 'dtmf', digit: key });
}

/**
 * A final caller utterance, spoken as on a phone: the platform's event that the caller began to
 * speak, and the words once they have been spoken. They come so long after everything before that
 * they were certainly begun after it.
 */
function speak(call: WholeCall, text: string): void {
  const { scheduler } = call.world;
  const wordsInMs = WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * countSpokenWords(text);
  scheduler.advanceBy(wordsInMs - SPEECH_MS);
  deliver(call, CALLER_ON);
  scheduler.advanceBy(SPEECH_MS);
  deliver(call, CALLER_OFF);
  deliver(call, { type: 'prompt', voicePrompt: text, last: true });
}

function heardSince(call: WholeCall, from: number): string[] {
  return call.heard().slice(from);
}

/** What the call was sent from that message on: a line as its words, any other message as sent. */
function sentSince(call: WholeCall, from: number): (string | OutboundRelayMessage)[] {
  return call
    .sent()
    .slice(from)
    .map((message) => (message.type === 'text' ? message.token : message));
}

/** What one message the call's facades passed on to the call was about. */
function about(message: CallMessage): string {
  if (message.kind === 'link') return 'link';
  const { announcement } = message;
  if (announcement.kind === 'laneEnded') return `laneEnded ${announcement.reason}`;
  return announcement.kind === 'requestStatus'
    ? `requestStatus ${announcement.request.status}`
    : announcement.kind;
}

/** What the call's facades passed on to the call since that point of the timeline. */
function toldSince(call: WholeCall, from: number): string[] {
  return call.world.callMessages(call.call.handle, 'heard', from).map(about);
}

/** Every card the lane was sent as new. */
function newCards(call: WholeCall): number {
  return call.world
    .laneMessages(LANE_A)
    .filter((message) => message.kind === 'card' && message.delivery === 'new').length;
}

/** A staffed call linked to lane A, with the sample on the bill: the welcome, then 2. */
async function linkedCall(): Promise<WholeCall> {
  const world = createWiringWorld();
  const at = world.openLane(LANE_A);
  const call = world.connect(CALL_A, 'a');
  const config = voiceConfig();
  const logger = world.deps.logger.child({ call: call.handle });
  const { scheduler } = world;
  const port = recordingPort();
  const tracker = createScriptedPlaybackTracker();
  const session = createCallSession({
    call: { handle: call.handle, callSid: call.callSid },
    port,
    messages: messages.relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker,
    flow: createCallFlow({
      call: call.handle,
      config,
      logger,
      clock: scheduler,
      scheduler,
      intents: createFakeIntentProvider({
        clock: scheduler,
        scheduler,
        logger,
        timeoutMs: config.timing.modelTimeoutMs,
      }),
      facades: call.facades,
    }),
  });
  const whole: WholeCall = {
    world,
    at,
    call,
    session,
    tracker,
    guardMs: config.timing.consentGuardMs,
    heard: () => {
      const lines = port.sent.flatMap((message) =>
        message.type === 'text' ? [message.token] : [],
      );
      return apartFromTheReading(world.capture.records(), call.handle, lines).said;
    },
    sent: () => [...port.sent],
  };
  session.start();
  await flush(whole);

  // This links the call through the register's pairing service directly, not by keying the code:
  // the cashier issues a code, the code and the shopper's confirmation go to pairing for this
  // call, and the cashier accepts. 2 at the welcome then connects the call.
  const { generation } = at;
  expect(await world.act(LANE_A, { type: 'IssueCode', generation })).toEqual(APPLIED);
  const code = world.services.pairing.laneView(LANE_A)?.state.code;
  if (code === null || code === undefined) throw new Error('expected an issued code');
  expect(world.services.pairing.enterCode(call.handle, code, null).ok).toBe(true);
  expect(world.services.pairing.shopperConfirm(call.handle).ok).toBe(true);
  const offer = world.services.pairing.laneView(LANE_A)?.offer;
  if (offer === null || offer === undefined) throw new Error('expected an offer');
  expect(
    await world.act(LANE_A, { type: 'AcceptPair', generation, offerId: offer.offerId }),
  ).toEqual(APPLIED);
  await world.loadSample(LANE_A);
  await flush(whole);
  press(whole, '2');
  await flush(whole);
  return whole;
}

/** # to the item list, 1 for its first item, 2 to remove it: each line sent before the next key. */
async function removeFirstItemByKeypad(call: WholeCall): Promise<void> {
  for (const key of ['#', '1', '2']) {
    press(call, key);
    await flush(call);
  }
}

/** The tracker reports the readback in flight finished, and the guard window passes. */
async function hearReadbackToTheEnd(call: WholeCall): Promise<void> {
  const id = call.session.gate.pending()?.utteranceId ?? null;
  if (id === null) throw new Error('expected a readback in flight');
  call.tracker.finish(id);
  await flush(call, call.guardMs);
}

/**
 * Sends the removal of the first item by keypad: its readback heard to the end, then 1. Gives the
 * number of lines the caller had heard before the 1.
 */
async function sendByKeypad(call: WholeCall): Promise<number> {
  await removeFirstItemByKeypad(call);
  await hearReadbackToTheEnd(call);
  const from = call.heard().length;
  press(call, '1');
  await flush(call);
  return from;
}

/** Sends the removal by keypad, and the cashier's register renders its card: it is DELIVERED. */
async function deliveredRequest(call: WholeCall): Promise<Request> {
  const from = await sendByKeypad(call);
  const queued = call.world.services.requests.openRequest(call.at);
  if (queued === null) throw new Error('expected an open request');
  expect(await call.world.onCard(LANE_A, 'CardRendered', queued)).toEqual(APPLIED);
  await flush(call);
  expect(heardSince(call, from)).toEqual([SENDING, ON_SCREEN]);
  const delivered = call.world.services.requests.openRequest(call.at);
  if (delivered?.status !== 'DELIVERED') throw new Error('expected a delivered request');
  return delivered;
}

/**
 * The end message was the last thing the call was sent, and nothing follows it: not as time passes
 * every request deadline, and not for a 6 pressed before the platform hangs up. Nothing was logged
 * at warn or above.
 */
async function expectNothingAfterTheEnd(call: WholeCall): Promise<void> {
  const sent = call.sent();
  expect(sent.at(-1)).toEqual(END);
  await flush(call, PAST_EVERY_DEADLINE_MS);
  press(call, '6');
  await flush(call);
  expect(call.sent()).toEqual(sent);
  expect(call.world.problems()).toEqual([]);
}

describe('[T06] whole calls of a staffed checkout over the register’s own services', () => {
  it('[T06] a linked call sends a request by keypad at a readback heard to the end: the status the services announce inside the consent is said once the consent has been handled, and one request is in the book', async () => {
    const call = await linkedCall();
    expect(call.heard()).toEqual([welcome(), CONNECTED]);

    let from = call.heard().length;
    let told = call.world.timeline.length;
    await removeFirstItemByKeypad(call);
    expect(heardSince(call, from)).toEqual([ITEM_LINE, ACTION_LINE, READBACK]);
    // The menu keys, and the draft the last of them makes, tell the call nothing.
    expect(toldSince(call, told)).toEqual([]);

    await hearReadbackToTheEnd(call);
    expect(call.session.gate.pending()?.state).toBe('armed');
    from = call.heard().length;
    told = call.world.timeline.length;
    press(call, '1');
    // Inside the consent's handling the request was queued and its status announced to the call;
    // nothing was sent to the caller yet: the status line waits in the speech queue.
    expect(toldSince(call, told)).toEqual(['requestStatus QUEUED']);
    expect(heardSince(call, from)).toEqual([]);
    expect(call.session.speech.waiting()).toBe(1);
    await flush(call);
    expect(heardSince(call, from)).toEqual([SENDING]);

    expect(call.world.services.requests.openRequest(call.at)?.status).toBe('QUEUED');
    expect(newCards(call)).toBe(1);
    expect(call.world.problems()).toEqual([]);
  });

  it('[T06] the spoken route: a removal said in speech is read back, and 1 after the readback heard to the end sends it; its status is said once the consent has been handled', async () => {
    const call = await linkedCall();
    let from = call.heard().length;
    let told = call.world.timeline.length;
    speak(call, 'Remove the instant coffee.');
    await flush(call);
    expect(heardSince(call, from)).toEqual([READBACK]);
    expect(toldSince(call, told)).toEqual([]);

    await hearReadbackToTheEnd(call);
    expect(call.session.gate.pending()?.state).toBe('armed');
    from = call.heard().length;
    told = call.world.timeline.length;
    press(call, '1');
    expect(toldSince(call, told)).toEqual(['requestStatus QUEUED']);
    expect(heardSince(call, from)).toEqual([]);
    await flush(call);
    expect(heardSince(call, from)).toEqual([SENDING]);

    expect(call.world.services.requests.openRequest(call.at)?.status).toBe('QUEUED');
    expect(newCards(call)).toBe(1);
    expect(call.world.problems()).toEqual([]);
  });
});

describe('[T07] the receipt of a request sent from a whole call', () => {
  it('[T07] with no receipt five seconds after the consent the caller hears that the screen has not confirmed it, and hears that it is on the cashier’s screen only once the register renders its card, which the cashier’s step announces', async () => {
    const call = await linkedCall();
    const from = await sendByKeypad(call);
    expect(heardSince(call, from)).toEqual([SENDING]);

    await flush(call, RECEIPT_NOTICE_MS);
    expect(heardSince(call, from)).toEqual([SENDING, RECEIPT_OUTSTANDING]);

    const request = call.world.services.requests.openRequest(call.at);
    if (request === null) throw new Error('expected an open request');
    const told = call.world.timeline.length;
    expect(await call.world.onCard(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    expect(toldSince(call, told)).toEqual(['requestStatus DELIVERED']);
    await flush(call);
    expect(heardSince(call, from)).toEqual([SENDING, RECEIPT_OUTSTANDING, ON_SCREEN]);
    expect(newCards(call)).toBe(1);
    expect(call.world.problems()).toEqual([]);
  });
});

describe('[F06] a request withdrawn from a whole call', () => {
  it('[F06] 6 while the request is open gives its status and the offer to withdraw it; the 1 that withdraws it announces nothing while it is handled, and the caller hears that it was withdrawn once its status comes', async () => {
    const call = await linkedCall();
    const from = await sendByKeypad(call);
    const request = call.world.services.requests.openRequest(call.at);
    if (request === null) throw new Error('expected an open request');
    expect(await call.world.onCard(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    await flush(call);
    expect(heardSince(call, from)).toEqual([SENDING, ON_SCREEN]);

    let heardFrom = call.heard().length;
    let told = call.world.timeline.length;
    press(call, '6');
    expect(toldSince(call, told)).toEqual([]);
    await flush(call);
    expect(heardSince(call, heardFrom)).toEqual([ON_SCREEN, WITHDRAW_OFFER]);

    await hearReadbackToTheEnd(call);
    expect(call.session.gate.pending()?.state).toBe('armed');
    heardFrom = call.heard().length;
    told = call.world.timeline.length;
    press(call, '1');
    // The withdrawal waits for its turn in the basket's serial queue: nothing was announced to the
    // call inside the 1, and nothing waits to be said.
    expect(toldSince(call, told)).toEqual([]);
    expect(call.session.speech.waiting()).toBe(0);
    await flush(call);
    expect(toldSince(call, told)).toEqual(['requestStatus WITHDRAWN']);
    expect(heardSince(call, heardFrom)).toEqual([WITHDRAWN]);

    expect(call.world.services.requests.openRequest(call.at)).toBeNull();
    expect(call.world.status(call.at, request.requestId)).toBe('WITHDRAWN');
    expect(call.world.problems()).toEqual([]);
  });
});

describe('[T14] the end of the lane on a whole call: the words to pair again, then the end of the call', () => {
  it.each([
    { type: 'Reset', reason: 'laneReset', words: RESET_WORDS },
    { type: 'End', reason: 'laneCancelled', words: CANCELLED_WORDS },
  ] as const)(
    '[T14] $type on a linked call with no request open ($reason): the caller hears the words to pair again, then the call is sent its end, and nothing after it',
    async ({ type, reason, words }) => {
      const call = await linkedCall();
      const told = call.world.timeline.length;
      const from = call.sent().length;

      const action = type === 'End' ? ({ type, state: 'SCANNING' } as const) : { type };
      expect(await call.world.actNow(LANE_A, action)).toEqual(APPLIED);

      expect(toldSince(call, told)).toEqual([`laneEnded ${reason}`, 'link']);
      // The words wait in the speech queue until the cashier's step has returned.
      expect(sentSince(call, from)).toEqual([]);
      expect(call.session.speech.waiting()).toBe(1);
      await flush(call);
      expect(sentSince(call, from)).toEqual([words, END]);
      await expectNothingAfterTheEnd(call);
    },
  );

  it('[T14] the end of the lane’s session: the link ends first, then the caller hears that the session ended and the words to pair again, then the call is sent its end, and nothing after it', async () => {
    const call = await linkedCall();
    const told = call.world.timeline.length;
    const from = call.sent().length;

    call.world.services.closeLane(LANE_A);

    expect(toldSince(call, told)).toEqual(['link', 'laneEnded sessionEnded']);
    expect(sentSince(call, from)).toEqual([]);
    expect(call.session.speech.waiting()).toBe(1);
    await flush(call);
    expect(sentSince(call, from)).toEqual([SESSION_ENDED_WORDS, END]);
    await expectNothingAfterTheEnd(call);
  });

  it.each([
    {
      status: 'APPROVED_PENDING',
      // The register applies the write, but its result is lost.
      fault: { kind: 'appliedUnconfirmed' },
      waitMs: 0,
      toldBefore: [],
      heardBefore: [],
    },
    {
      status: 'UNCERTAIN',
      // The write's result is lost, and nothing was written.
      fault: { kind: 'lost' },
      waitMs: UNCERTAIN_MS,
      toldBefore: ['approvedWaiting', 'requestStatus UNCERTAIN'],
      heardBefore: [APPROVED_WAITING, UNCERTAIN],
    },
  ] as const)(
    '[T14] Reset while the request the cashier approved is $status: the caller hears that the register has not confirmed the approved change, then the words to pair again, then the call is sent its end, and nothing after it',
    async ({ status, fault, waitMs, toldBefore, heardBefore }) => {
      const call = await linkedCall();
      const delivered = await deliveredRequest(call);
      let told = call.world.timeline.length;
      let from = call.sent().length;
      call.world.faults.setCommitFault(LANE_A, fault);
      expect(await call.world.onCard(LANE_A, 'ApplyRequest', delivered)).toEqual(APPLIED);
      await flush(call, waitMs);
      call.world.faults.clear(LANE_A);
      expect(call.world.status(call.at, delivered.requestId)).toBe(status);
      expect(toldSince(call, told)).toEqual(toldBefore);
      expect(sentSince(call, from)).toEqual(heardBefore);

      told = call.world.timeline.length;
      from = call.sent().length;
      expect(await call.world.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);

      expect(toldSince(call, told)).toEqual(['laneEnded laneReset', 'link']);
      expect(sentSince(call, from)).toEqual([]);
      expect(call.session.speech.waiting()).toBe(2);
      await flush(call);
      expect(sentSince(call, from)).toEqual([UNCONFIRMED, RESET_WORDS, END]);
      // The Reset left the approved request open, for the cashier's register to settle.
      expect(call.world.status(call.at, delivered.requestId)).toBe(status);
      await expectNothingAfterTheEnd(call);
    },
  );

  it.each([
    {
      type: 'Reset',
      reason: 'laneReset',
      expired: 'Your request was cancelled, because the checkout was reset.',
      words: RESET_WORDS,
    },
    {
      type: 'End',
      reason: 'laneCancelled',
      expired: 'Your request was cancelled, because the checkout was cancelled.',
      words: CANCELLED_WORDS,
    },
  ] as const)(
    '[T14] $type while the request is DELIVERED ($reason): the caller hears that the request was cancelled and why, then the words to pair again, then the call is sent its end, and nothing after it',
    async ({ type, reason, expired, words }) => {
      const call = await linkedCall();
      const delivered = await deliveredRequest(call);
      const told = call.world.timeline.length;
      const from = call.sent().length;

      const action = type === 'End' ? ({ type, state: 'SCANNING' } as const) : { type };
      expect(await call.world.actNow(LANE_A, action)).toEqual(APPLIED);

      expect(toldSince(call, told)).toEqual([
        `laneEnded ${reason}`,
        'requestStatus EXPIRED',
        'link',
      ]);
      expect(sentSince(call, from)).toEqual([]);
      expect(call.session.speech.waiting()).toBe(2);
      await flush(call);
      expect(sentSince(call, from)).toEqual([expired, words, END]);
      expect(call.world.services.requests.request(call.at, delivered.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
      });
      await expectNothingAfterTheEnd(call);
    },
  );
});
