import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import { REPLAY_HOLD_LIMIT_MS, type Confirmation } from '../../session/index.js';
import type { RecoveryReason, Resolution, Resolver } from '../types.js';
import {
  QUIET_MS,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * The wait after speech while a confirmation waits for its answer (docs/TRD.md, section 9.4;
 * docs/EDGE_CASES.md, EC-CONS-25). The caller's words hold the confirmation until the call has
 * worked them out. Words answered with a question back that the call asks are not worked out: the
 * first 1 after them sends nothing and gets the line for a held 1, which names the request still
 * waiting and the keys that act on it as the confirmation stands when the line is sent, and the
 * next fresh 1 sends. Words worked out later, a refusal, an answer from the bill, and the line that
 * a request is already open, said in place of a question, end the wait as before.
 *
 * Words that asked for nothing the call can take up do not leave the confirmation as it was. They
 * get the recovery prompt, for any reason, the line after two questions back included, or the line
 * that the call cannot help. In every state each of these is said alone, naming no key, and the
 * question of the confirmation is read again right after it, the second time in a row with its
 * keys. A 1 before that reading has been heard to its end sends nothing, and one 1 after it sends.
 * While the bill cannot be checked, the line said in place of a draft's reading follows instead,
 * also once the replays have stopped.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee: the keypad
 * menu drafts its removal, or sends it, and then 6 offers to withdraw it. The resolver answers each
 * utterance as the test says, with no model.
 */

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;
/** How long a replay waits after an interrupt message, with nothing else said. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);
/** How many interrupted readbacks stop the replays. */
const INTERRUPTIONS_THAT_STOP = 3;

const JUST_SPOKEN = 'That 1 did not count, because you had just spoken. Nothing was sent.';
const HELD_DRAFT =
  'That 1 did not count, because you had just spoken. Nothing was sent. Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const HELD_OFFER =
  'That 1 did not count, because you had just spoken. Nothing was sent. The offer to withdraw your request for instant coffee is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';

/** The recovery prompt, and the line after two questions back, while a confirmation waits. */
const RECOVERY = "Sorry, I didn't catch that.";
const USE_KEYPAD = 'You can use the keypad instead.';
const RECOVERY_NOTHING_WAITING =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const KEYPAD_NOTHING_WAITING =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';
/** The line that the call cannot help, while a confirmation waits. */
const CANNOT_HELP = "I can't help with that.";
const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const HOW_MANY = 'How many should remain?';
const OFFER_QUESTION = 'Do you want to withdraw your request for instant coffee?';
/** What a question ends with once the caller was not understood twice in a row. */
const WITH_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
const TOO_EARLY =
  'That key came before the message finished, so it did not count. Nothing was sent.';
/** The line said in place of a reading while the bill cannot be checked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';
const REQUEST_CANCELLED = 'Request cancelled. Nothing was sent.';

const MODEL_FAILURES: readonly RecoveryReason[] = ['timeout', 'invalid', 'refused', 'unavailable'];

const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };
const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const TOO_MANY: Resolution = { kind: 'refuse', reason: 'quantityOutOfRange', item: null };
const KEYPAD: Resolution = { kind: 'recover', reason: 'clarificationLimit' };

/** A resolver that answers with what the test sets, and marks what the test says to mark. */
interface TestResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** From now on, the resolver marks this resolution as a question back about a change. */
  mark(resolution: Resolution): void;
  /** Every resolution the conversation had the resolver forget, in order. */
  readonly forgotten: readonly Resolution[];
}

function testResolver(): TestResolver {
  const marked = new WeakSet<Resolution>();
  const forgotten: Resolution[] = [];
  const resolver: TestResolver = {
    next: { kind: 'abandoned' },
    forgotten,
    mark(resolution) {
      marked.add(resolution);
    },
    resolve(input) {
      return Promise.resolve(input.signal.aborted ? { kind: 'abandoned' } : resolver.next);
    },
    reset: () => undefined,
    asksAboutChange: (resolution) => marked.has(resolution),
    forgetQuestion(resolution) {
      forgotten.push(resolution);
    },
  };
  return resolver;
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: TestResolver;
}

async function call(): Promise<Call> {
  const resolver = testResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

function itemOf(h: ConversationHarness, sku: string): SpokenItem {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

/** "How many should remain?" about the instant coffee. */
function howMany(h: ConversationHarness): Resolution {
  return { kind: 'clarify', question: { kind: 'howManyRemain', item: itemOf(h, 'COF-I') } };
}

function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('No confirmation is pending.');
  return pending;
}

/** The words of the reading in flight now. */
function readingInFlight(h: ConversationHarness): string {
  const id = pendingOf(h).utteranceId;
  const sent = h.tracker.sent().find((utterance) => utterance.id === id);
  if (sent === undefined) throw new Error('No reading is in flight.');
  return sent.text;
}

/** Lets the reading in flight play to the end and the guard window pass. */
async function arm(h: ConversationHarness): Promise<void> {
  await h.armReadback();
  expect(pendingOf(h).state, 'the reading was heard to the end').toBe('armed');
  h.fresh();
}

/** The keypad menu drafts the removal of instant coffee; its readback is sent. Returns its words. */
async function removalRead(h: ConversationHarness): Promise<string> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.settle();
  const pending = pendingOf(h);
  expect(pending.subject.kind, 'a draft waits for its key').toBe('draft');
  expect(pending.state, 'its readback is being read').toBe('reading');
  const words = readingInFlight(h);
  h.fresh();
  return words;
}

/** The removal of instant coffee, read back and heard to the end. Returns the readback's words. */
async function removalArmed(h: ConversationHarness): Promise<string> {
  const words = await removalRead(h);
  await arm(h);
  return words;
}

/** The removal of instant coffee is sent; 6 offers to withdraw it, heard to the end. */
async function offerArmed(h: ConversationHarness): Promise<Request> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  const request = h.fakes.request.open();
  if (request === null) throw new Error('No request is open.');
  h.press('6');
  await h.settle();
  expect(pendingOf(h).subject, 'the offer to withdraw waits for its key').toEqual({
    kind: 'withdrawal',
    requestId: request.requestId,
  });
  await arm(h);
  return request;
}

/** The caller cuts into the reading three times, each time once it is read again: no more replays. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < INTERRUPTIONS_THAT_STOP; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle(HOLD_WAIT_MS);
  }
  const pending = pendingOf(h);
  expect(pending.interruptions, 'the interrupted readbacks').toBe(INTERRUPTIONS_THAT_STOP);
  expect(pending.utteranceId, 'a reading in flight').toBeNull();
  h.fresh();
}

/** What one utterance led to. */
interface TurnResult {
  /** Every text the caller heard meanwhile. */
  readonly said: readonly string[];
  /** True when the gate was told the turn was worked out. */
  readonly reported: boolean;
}

async function turn(h: ConversationHarness, words: string, ms = TURN_MS): Promise<TurnResult> {
  h.fresh();
  const before = h.turns.length;
  h.speak(words);
  await h.settle(ms);
  const spoken = h.turns[before];
  if (spoken === undefined) throw new Error('The words did not reach the conversation.');
  return { said: h.fresh(), reported: h.understood.includes(spoken.turn) };
}

/** Presses keys, lets the answer be said, and returns what the caller heard meanwhile. */
async function pressed(h: ConversationHarness, keys: string): Promise<string[]> {
  h.fresh();
  h.press(keys);
  await h.settle(TURN_MS);
  return h.fresh();
}

function sends(h: ConversationHarness): number {
  return h.fakes.calls.filter((made) => made.method === 'request.submit').length;
}

function withdrawals(h: ConversationHarness): number {
  return h.fakes.calls.filter((made) => made.method === 'request.withdraw').length;
}

/** The first 1 sends nothing and gets `held`; the next fresh 1 sends the removal, once. */
async function expectHeldThenSent(h: ConversationHarness, held: string): Promise<void> {
  const before = sends(h);
  expect(await pressed(h, '1'), 'what the caller hears for the first 1').toEqual([held]);
  expect(sends(h) - before, 'requests sent by the first 1').toBe(0);
  expect(pendingOf(h).state, 'the request still waits, armed').toBe('armed');
  await pressed(h, '1');
  expect(sends(h) - before, 'requests sent by the next fresh 1').toBe(1);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
}

/** One 1 sends the removal at once. */
async function expectSentByOne(h: ConversationHarness): Promise<void> {
  const before = sends(h);
  await pressed(h, '1');
  expect(sends(h) - before, 'requests sent by one 1').toBe(1);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
}

/**
 * The question is being read again. A 1 now comes too early and does nothing; heard to its end, the
 * question then waits for its answer.
 */
async function expectReadAgain(h: ConversationHarness): Promise<void> {
  expect(pendingOf(h).state, 'the question is read again').toBe('reading');
  const before = [sends(h), withdrawals(h)];
  expect(await pressed(h, '1'), 'what the caller hears for a 1 while it is read').toEqual([
    TOO_EARLY,
  ]);
  expect([sends(h), withdrawals(h)], 'sent and withdrawn by that 1').toEqual(before);
  await arm(h);
}

describe('[T06] words answered with a question back, the recovery prompt or the line that the call cannot help do not end the wait', () => {
  it('[T06] a question back the call asks while the removal waits armed: the turn is not reported; the first 1 sends nothing and names the request still waiting with 1, 2 and 7; the next fresh 1 sends it once', async () => {
    const { h, resolver } = await call();
    await removalArmed(h);
    resolver.next = howMany(h);
    const asked = await turn(h, 'Take some of the coffee off.');
    expect(asked.said, 'what the caller hears').toEqual([HOW_MANY]);
    expect(asked.reported, 'the turn was reported as worked out').toBe(false);
    await expectHeldThenSent(h, HELD_DRAFT);
  });

  it('[T06] the same question back while the offer to withdraw waits armed: the first 1 withdraws nothing and names the offer still waiting with 1, 2 and 7; the next fresh 1 withdraws once', async () => {
    const { h, resolver } = await call();
    const request = await offerArmed(h);
    resolver.next = howMany(h);
    const asked = await turn(h, 'Take some of the coffee off.');
    expect(asked.said, 'what the caller hears').toEqual([HOW_MANY]);
    expect(asked.reported, 'the turn was reported as worked out').toBe(false);

    const before = withdrawals(h);
    expect(await pressed(h, '1'), 'what the caller hears for the first 1').toEqual([HELD_OFFER]);
    expect(withdrawals(h) - before, 'withdrawals by the first 1').toBe(0);
    expect(h.fakes.request.open()?.requestId, 'the request is still open').toBe(request.requestId);
    await pressed(h, '1');
    expect(withdrawals(h) - before, 'withdrawals by the next fresh 1').toBe(1);
    expect(h.fakes.request.open(), 'the open request').toBeNull();
  });

  it.each(MODEL_FAILURES)(
    '[T06] the recovery prompt after the model failure "%s" while the removal waits armed: the prompt alone, then the question again; a 1 before it has been heard sends nothing, and one 1 after it sends once',
    async (reason) => {
      const { h, resolver } = await call();
      const readback = await removalArmed(h);
      resolver.next = { kind: 'recover', reason };
      const recovery = await turn(h, 'Actually, wait.');
      expect(recovery.said, 'what the caller hears').toEqual([RECOVERY, readback]);
      await expectReadAgain(h);
      await expectSentByOne(h);
    },
  );

  it.each([
    { what: 'the line after two questions back', resolution: KEYPAD, line: USE_KEYPAD },
    { what: 'the line that the call cannot help', resolution: UNSUPPORTED, line: CANNOT_HELP },
  ])(
    '[T06] $what while the removal waits armed: the line alone, then the question again; a 1 before it has been heard sends nothing, and one 1 after it sends once',
    async ({ resolution, line }) => {
      const { h, resolver } = await call();
      const readback = await removalArmed(h);
      resolver.next = resolution;
      const answered = await turn(h, 'The coffee.');
      expect(answered.said, 'what the caller hears').toEqual([line, readback]);
      await expectReadAgain(h);
      await expectSentByOne(h);
    },
  );

  it('[T06] the offer to withdraw waits armed: after each of both lines its question again, the second time with its keys; a 1 before that has been heard withdraws nothing, and one 1 after it withdraws once', async () => {
    const { h, resolver } = await call();
    const request = await offerArmed(h);
    resolver.next = { kind: 'recover', reason: 'timeout' };
    const recovery = await turn(h, 'Wait, leave it.');
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY,
      OFFER_QUESTION,
    ]);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the next words').toEqual([
      USE_KEYPAD,
      `${OFFER_QUESTION}${WITH_KEYS}`,
    ]);

    await expectReadAgain(h);
    expect(h.fakes.request.open()?.requestId, 'the request is still open').toBe(request.requestId);
    const before = withdrawals(h);
    await pressed(h, '1');
    expect(withdrawals(h) - before, 'withdrawals by one 1').toBe(1);
    expect(h.fakes.request.open(), 'the open request').toBeNull();
  });
});

describe('[T06] words that end the wait as before', () => {
  it('[T06] words worked out after the question back end the wait: once the next words are answered from the bill, one 1 sends the removal', async () => {
    const { h, resolver } = await call();
    await removalArmed(h);
    resolver.next = howMany(h);
    const asked = await turn(h, 'Take some of the coffee off.');
    expect(asked.reported, 'the question back was reported as worked out').toBe(false);
    resolver.next = TOTAL;
    const answered = await turn(h, 'What is the total?');
    expect(answered.reported, 'the next words were reported as worked out').toBe(true);
    await expectSentByOne(h);
  });

  it('[T06] a refusal of something the call understood, and an answer from the bill, are reported as worked out, and one 1 after either sends the removal', async () => {
    for (const resolution of [TOO_MANY, TOTAL]) {
      const { h, resolver } = await call();
      await removalArmed(h);
      resolver.next = resolution;
      const answered = await turn(h, 'Something else.');
      expect(answered.reported, `${resolution.kind}: reported as worked out`).toBe(true);
      await expectSentByOne(h);
    }
  });

  it('[T06] a question back not asked, because a request is open: the line that a request is already open is said in its place, the question is forgotten, the turn is reported, and one 1 withdraws the request', async () => {
    const { h, resolver } = await call();
    await offerArmed(h);
    const question = howMany(h);
    resolver.mark(question);
    resolver.next = question;
    const result = await turn(h, 'Take some of the coffee off.');
    expect(result.said, 'what the caller hears').toHaveLength(1);
    expect(result.said[0], 'the line said in place of the question').toMatch(
      /^A request is already open\. Press 6 for its status\./,
    );
    expect(result.said.join(' '), 'the question').not.toContain(HOW_MANY);
    expect(resolver.forgotten, 'the questions forgotten').toEqual([question]);
    expect(result.reported, 'the turn was reported as worked out').toBe(true);

    const before = withdrawals(h);
    await pressed(h, '1');
    expect(withdrawals(h) - before, 'withdrawals by one 1').toBe(1);
    expect(h.fakes.request.open(), 'the open request').toBeNull();
  });
});

describe('[T06] the line for a held 1 is worded when it is sent', () => {
  it('[T06] a 7 pressed before the line is sent: the line names no request and no key, the removal is read again, and once that reading is heard to the end one 1 sends it', async () => {
    const { h, resolver } = await call();
    const readback = await removalArmed(h);
    resolver.next = howMany(h);
    await turn(h, 'Take some of the coffee off.');
    h.press('1');
    h.press('7');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what the caller hears for 1 and then 7').toEqual([JUST_SPOKEN, readback]);
    expect(sends(h), 'requests sent').toBe(0);
    await arm(h);
    await expectSentByOne(h);
  });
});

describe('[T06] while a confirmation waits, the recovery prompt is worded when it is said', () => {
  it('[T06] after the replays stopped: each of both lines alone, then the question again, the second time with its keys; a 1 before that has been heard sends nothing, and one 1 after it sends once', async () => {
    const { h, resolver } = await call();
    const readback = await removalRead(h);
    await stopReplays(h);
    resolver.next = { kind: 'recover', reason: 'unavailable' };
    const recovery = await turn(h, 'Actually, wait.');
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY,
      readback,
    ]);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the next words').toEqual([
      USE_KEYPAD,
      `${readback}${WITH_KEYS}`,
    ]);
    await expectReadAgain(h);
    await expectSentByOne(h);
  });

  it('[T06] while the removal is being read: each of both lines alone, then the question again at once, the second time with its keys, and nothing after it by itself', async () => {
    const { h, resolver } = await call();
    const readback = await removalRead(h);
    resolver.next = { kind: 'recover', reason: 'invalid' };
    const recovery = await turn(h, 'Actually, wait.', 0);
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY,
      readback,
    ]);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.', 0);
    expect(keypad.said, 'what the caller hears for the next words').toEqual([
      USE_KEYPAD,
      `${readback}${WITH_KEYS}`,
    ]);
    await h.settle(HOLD_WAIT_MS);
    expect(h.fresh(), 'what the caller hears by itself after that').toEqual([]);
    await expectReadAgain(h);
    await expectSentByOne(h);
  });

  it('[T06] a refusal queued behind the line for a held 1, with a 7 pressed before either is sent: both lines are worded as the request is read again, naming no key', async () => {
    const { h, resolver } = await call();
    const readback = await removalArmed(h);
    resolver.next = howMany(h);
    const asked = await turn(h, 'Take some of the coffee off.');
    expect(asked.said, 'what the caller hears for the first words').toEqual([HOW_MANY]);
    // The 1 is held, and its line waits out the coalescing window. More words come meanwhile, and
    // their answer, the refusal, waits behind that line. The 7 then has the request read again,
    // before either line is sent.
    h.press('1');
    resolver.next = TOO_MANY;
    h.speak('Make it a hundred.');
    await h.settle();
    h.press('7');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what the caller hears').toEqual([JUST_SPOKEN, OUT_OF_RANGE, readback]);
    expect(sends(h), 'requests sent').toBe(0);
  });

  it('[T06] the recovery prompt queued behind the line for a held 1: the question is already to be read again, so a 7 pressed before anything is sent comes too early; its line takes the place of the line for the 1, and nothing is sent', async () => {
    const { h, resolver } = await call();
    const readback = await removalArmed(h);
    resolver.next = howMany(h);
    await turn(h, 'Take some of the coffee off.');
    h.press('1');
    resolver.next = { kind: 'recover', reason: 'timeout' };
    h.speak('Actually, wait.');
    await h.settle();
    h.press('7');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what the caller hears').toEqual([RECOVERY, readback, TOO_EARLY]);
    expect(sends(h), 'requests sent').toBe(0);
  });

  it('[T06] with nothing waiting for a key: both lines as before, with the keypad menu and help; neither turn is reported', async () => {
    const { h, resolver } = await call();
    expect(h.callSession.gate.pending(), 'a confirmation').toBeNull();
    resolver.next = { kind: 'recover', reason: 'timeout' };
    const recovery = await turn(h, 'Actually, wait.');
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY_NOTHING_WAITING,
    ]);
    expect(recovery.reported, 'the first turn was reported as worked out').toBe(false);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the next words').toEqual([
      KEYPAD_NOTHING_WAITING,
    ]);
    expect(keypad.reported, 'the next turn was reported as worked out').toBe(false);
  });
});

/** The bill cannot be checked from now on, and 7 gets the line said in place of its reading. */
async function readingWithheldBySeven(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability('stale');
  await h.settle();
  expect(await pressed(h, '7'), 'what 7 says while the bill cannot be checked').toEqual([WITHHELD]);
  expect(pendingOf(h).utteranceId, 'a reading in flight').toBeNull();
}

/**
 * The bill can be checked again: nothing is said by itself, and the request waits with its replays
 * stopped and no reading in flight.
 */
async function billBackWithReplaysStopped(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability(null);
  await h.settle();
  expect(h.fresh(), 'what is said once the bill can be checked').toEqual([]);
  const pending = pendingOf(h);
  expect(pending.interruptions, 'the interrupted readbacks').toBe(INTERRUPTIONS_THAT_STOP);
  expect(pending.utteranceId, 'a reading in flight').toBeNull();
}

/** What the keypad menu says as it opens on the sample basket, on a call with nothing pending. */
async function menuOpening(): Promise<string[]> {
  const { h } = await call();
  return pressed(h, '#');
}

describe('[T06] while the reading a 7 asked for is withheld, as the bill cannot be checked, the recovery prompt is followed by the line said in place of the reading', () => {
  it('[T06] before the replays stop: the recovery prompt alone, and the line after two questions back alone; each followed by the line in place of the reading tried again, and nothing is sent', async () => {
    const { h, resolver } = await call();
    await removalArmed(h);
    await readingWithheldBySeven(h);
    expect(pendingOf(h).interruptions, 'the interrupted readbacks').toBe(0);

    resolver.next = { kind: 'recover', reason: 'timeout' };
    const recovery = await turn(h, 'Actually, wait.');
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY,
      WITHHELD,
    ]);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the next words').toEqual([USE_KEYPAD, WITHHELD]);
    expect(sends(h), 'requests sent').toBe(0);
    expect(h.fakes.requests.sent(), 'requests the call has sent').toEqual([]);
  });

  it('[T06] after three interrupted readbacks: each of both lines alone, followed by the line in place of the reading tried again; once the bill can be checked again, 7 reads the request again, with its keys', async () => {
    const { h, resolver } = await call();
    const readback = await removalRead(h);
    await stopReplays(h);
    await readingWithheldBySeven(h);
    expect(pendingOf(h).interruptions, 'the interrupted readbacks').toBe(INTERRUPTIONS_THAT_STOP);

    resolver.next = { kind: 'recover', reason: 'refused' };
    const recovery = await turn(h, 'Actually, wait.');
    expect(recovery.said, 'what the caller hears for the first words').toEqual([
      RECOVERY,
      WITHHELD,
    ]);
    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the next words').toEqual([USE_KEYPAD, WITHHELD]);

    await billBackWithReplaysStopped(h);
    expect(await pressed(h, '7'), 'what 7 says once the bill can be checked').toEqual([
      `${readback}${WITH_KEYS}`,
    ]);
    expect(sends(h), 'requests sent').toBe(0);
  });

  it('[T06] after three interrupted readbacks: the line after two questions back alone, then the line in place of the reading, and once the bill can be checked again, the hash key ends the request as cancelled and opens the keypad menu', async () => {
    const opening = await menuOpening();
    const { h, resolver } = await call();
    await removalRead(h);
    await stopReplays(h);
    await readingWithheldBySeven(h);

    resolver.next = KEYPAD;
    const keypad = await turn(h, 'The coffee.');
    expect(keypad.said, 'what the caller hears for the words').toEqual([USE_KEYPAD, WITHHELD]);

    await billBackWithReplaysStopped(h);
    expect(await pressed(h, '#'), 'what the hash key says').toEqual([
      REQUEST_CANCELLED,
      ...opening,
    ]);
    expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
    expect(h.fakes.draft.current(), 'the draft').toBeNull();
    expect(sends(h), 'requests sent').toBe(0);
  });
});
