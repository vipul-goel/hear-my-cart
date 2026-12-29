import type { LineId, Request, Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import {
  QUIET_MS,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from '../../../../src/voice/dialog/controller/test-support.js';
import type { Resolution } from '../../../../src/voice/dialog/types.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
} from '../../../../src/voice/session/index.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  TURN_MS,
  aboutItem,
  callsSince,
  lineOf,
  replyWith,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';

/*
 * What the call says when it turns the caller's words away while a request waits for its key
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05 and its acceptance criterion 17). A draft has been
 * read back, or the offer to withdraw the open request has been read, and its confirmation waits.
 * The caller then says something the call refuses, and the refusal leaves that confirmation as it
 * was.
 *
 * In the same text, right after the refusal, the call says which request is still waiting, worded
 * by the confirmation as it stands when the text is said:
 * - heard to the end: the request is still waiting, with 1 to send it (to withdraw it, for an
 *   offer), 2 and 7;
 * - read three times and cut off each time: the same first sentence, then 7, 2 and the hash key,
 *   and never 1;
 * - still being read, about to be read again, or not read because the bill could not be checked:
 *   nothing more, since a 1 would not count yet.
 * While a confirmation waits, the line that the call cannot help is said without "Press 0 for
 * help.": 0 does nothing then.
 *
 * Words that ask for nothing the call can do, and words the model fails on, are a wrong answer to
 * the waiting question: after their line there is no reminder, and the question is read again.
 *
 * There is no reminder when nothing waits, when the confirmation has ended, when the waiting request
 * could no longer be sent because the checkout is closed, or after words the call does not refuse:
 * an answer about the bill, a question back, the recovery prompt, or a new request that replaces
 * the draft.
 *
 * The reminder changes nothing. After it a fresh 1 sends the request once (withdraws it once, for an
 * offer), 2 cancels it (keeps the request), and 7 reads it again. It is never sent to the model.
 *
 * Each call is a staffed call on a bill of bread, two packets of instant coffee, rice and tea, with
 * the real call session, consent gate and resolver, and a scripted model. The open request is the
 * removal of the bread, sent through the keypad menu. The words of a refusal are checked without
 * stopping the test, so that the rest of the scene is checked too.
 */

/** Bread comes first, so the keypad menu's first item is the bread. Filter coffee is not on it. */
const BILL: readonly FakeLineSeed[] = [
  { sku: 'BRD', quantity: 1 },
  { sku: 'COF-I', quantity: 2 },
  { sku: 'RIC', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

/** How long the gate waits, at most, before it reads an interrupted reading again. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** How long the model takes when it answers after the readback has started again. */
const SLOW_MODEL_MS = 2_500;

/* The reminders, word for word. */

const SEND_KEYS = 'Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const WITHDRAW_KEYS = 'Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';
const DRAFT_STOPPED_KEYS =
  'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const OFFER_STOPPED_KEYS =
  'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

const COFFEE_WAITING = `Your request for instant coffee is still waiting. ${SEND_KEYS}`;
/** The same, as said while the bill cannot be checked: 7 then tries the readback again. */
const COFFEE_WAITING_UNCHECKED =
  'Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to try again.';
const TEA_WAITING = `Your request for tea is still waiting. ${SEND_KEYS}`;
const COFFEE_WAITING_STOPPED = `Your request for instant coffee is still waiting. ${DRAFT_STOPPED_KEYS}`;
const BREAD_OFFER_WAITING = `The offer to withdraw your request for bread is still waiting. ${WITHDRAW_KEYS}`;
const OFFER_WAITING = `The offer to withdraw your request is still waiting. ${WITHDRAW_KEYS}`;
const BREAD_OFFER_WAITING_STOPPED = `The offer to withdraw your request for bread is still waiting. ${OFFER_STOPPED_KEYS}`;

/** What every reminder says, and nothing else the call says does. */
const STILL_WAITING = 'still waiting';

/** Said in place of a readback while the bill cannot be checked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';

/* The refusals and the other lines, word for word. */

const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const NO_CHANGE_COFFEE = 'Nothing was sent. The bill shows two packets of instant coffee.';
const FILTER_NOT_ON_BILL = 'Filter coffee is not on the bill.';
const TEA_NOT_ON_BILL = 'Tea is not on the bill.';
const ONE_THING = 'Please ask for one thing at a time.';
/** While a confirmation waits. */
const CANNOT_HELP = "I can't help with that.";
/** While nothing waits. */
const CANNOT_HELP_WITH_HELP_KEY = "I can't help with that. Press 0 for help.";
const CANNOT_CHECK = 'I cannot check the bill right now.';
const REQUEST_OPEN = 'A request is already open. Press 6 for its status.';
const CHECKOUT_CLOSED = 'The checkout is closed. Nothing was sent.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';
const HOW_MANY = 'How many should remain?';
/** The recovery prompt while a confirmation waits. */
const RECOVERY_WITH_NO_KEY = "Sorry, I didn't catch that.";

/* What the caller says, and what the model answers. */

const MAKE_COFFEE_ONE = 'Make the coffee one.';
const REMOVE_TEA = 'Remove the tea.';
const TAKE_THREE_OFF = 'Take three coffees off.';
const MAKE_COFFEE_TWO = 'Make the coffee two.';
const REMOVE_FILTER_COFFEE = 'Remove the filter coffee.';
const TWO_THINGS = 'Remove the bread and make the coffee one.';
const SING = 'Sing me a song.';
const TOTAL = 'What is the total?';
const TAKE_SOME_OFF = 'Take some of the coffee off.';
const CHANGE_THE_RICE = 'Change the rice.';

const coffeeToOne = aboutItem('instant coffee', (ref) => ({
  kind: 'quantityDraft',
  ref,
  absoluteQuantity: 1,
}));
const coffeeToTwo = aboutItem('instant coffee', (ref) => ({
  kind: 'quantityDraft',
  ref,
  absoluteQuantity: 2,
}));
const threeCoffeesOff = aboutItem('instant coffee', (ref) => ({
  kind: 'relativeQuantityDraft',
  ref,
  delta: -3,
}));
const someCoffeeOff = aboutItem('instant coffee', (ref) => ({
  kind: 'relativeQuantityDraft',
  ref,
  delta: -1,
}));
const teaRemoved = aboutItem('tea', (ref) => ({ kind: 'removeDraft', ref }));
const notUnderstood = replyWith({ kind: 'clarify' });
const cannotDo = replyWith({ kind: 'unsupported' });
const totalAsked = replyWith({ kind: 'query', field: 'total' });
const modelDown: ModelReply = () => ({ kind: 'failure', failure: 'unavailable' });

/** Words the call refuses, and the refusal said while a confirmation waits. */
interface Refusal {
  /** As the test names say it. */
  readonly name: string;
  readonly words: string;
  /** The model's reply; null when the call refuses the words without asking the model. */
  readonly reply: ModelReply | null;
  readonly refusal: string;
}

/** Each refusal the resolver gives, with the bill as it is. */
const RESOLVER_REFUSALS: readonly Refusal[] = [
  {
    name: 'a quantity out of range',
    words: TAKE_THREE_OFF,
    reply: threeCoffeesOff,
    refusal: OUT_OF_RANGE,
  },
  {
    name: 'the quantity the bill already shows',
    words: MAKE_COFFEE_TWO,
    reply: coffeeToTwo,
    refusal: NO_CHANGE_COFFEE,
  },
  {
    name: 'an item that is not on the bill',
    words: REMOVE_FILTER_COFFEE,
    reply: notUnderstood,
    refusal: FILTER_NOT_ON_BILL,
  },
  { name: 'two things at once', words: TWO_THINGS, reply: null, refusal: ONE_THING },
];

/** A line that a yes or a 1 could answer: a readback, a withdraw offer, or an offer of the key 1. */
const ASKS_FOR_ONE =
  /\bpress 1\b|\bAsk the cashier (?:to|for) [^?]*\?|\bDo you want to withdraw [^?]*\?/i;

/** A request the call may send, as the test expects it. */
interface SentChange {
  readonly sku: Sku;
  readonly kind: Request['kind'];
  readonly proposedQuantity: number | null;
}

const COFFEE_TO_ONE: SentChange = { sku: 'COF-I', kind: 'setQuantity', proposedQuantity: 1 };
const TEA_OFF: SentChange = { sku: 'TEA', kind: 'remove', proposedQuantity: 0 };

/* ------------------------------------------------------------------------------------------ *
 * Scenes
 * ------------------------------------------------------------------------------------------ */

/**
 * The caller asks for a change and its readback is sent; it has not played to the end. Returns the
 * words of the readback.
 */
async function draftReading(
  h: ConversationHarness,
  model: CallModel,
  words: string,
  reply: ModelReply,
): Promise<string> {
  model.answer(words, reply);
  h.speak(words);
  await h.settle();
  const reading = h.callSession.gate.pending();
  expect(reading?.subject.kind, 'the change is read back').toBe('draft');
  const readback = h.tracker.sent().find((utterance) => utterance.id === reading?.utteranceId);
  if (readback === undefined) throw new Error('The readback was not sent.');
  h.fresh();
  return readback.text;
}

/** The caller asks for a change and hears its readback to the end. Returns its words. */
async function draftArmed(
  h: ConversationHarness,
  model: CallModel,
  words: string,
  reply: ModelReply,
): Promise<string> {
  const readback = await draftReading(h, model, words, reply);
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe('armed');
  h.fresh();
  return readback;
}

/** The caller asks to make the coffee one and hears the readback to the end. */
function coffeeDraftArmed(h: ConversationHarness, model: CallModel): Promise<string> {
  return draftArmed(h, model, MAKE_COFFEE_ONE, coffeeToOne);
}

/** The removal of the bread is sent through the keypad menu: the request is open and unapproved. */
async function breadRequestOpen(h: ConversationHarness): Promise<Request> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  const open = h.fakes.request.open();
  if (open === null) throw new Error('No request is open.');
  expect(open.lineId, 'the open request is about the bread').toBe(lineOf(h, 'BRD').lineId);
  expect(open.status, 'the request is open and unapproved').toBe('QUEUED');
  h.fresh();
  return open;
}

/**
 * The caller presses 6: the status, then the offer to withdraw the open request, which is sent and
 * has not played to the end. Returns the words of the offer.
 */
async function offerReading(h: ConversationHarness, open: Request): Promise<string> {
  h.press('6');
  await h.settle();
  const reading = h.callSession.gate.pending();
  expect(reading?.subject, 'the offer').toEqual({ kind: 'withdrawal', requestId: open.requestId });
  const offer = h.tracker.sent().find((utterance) => utterance.id === reading?.utteranceId);
  if (offer === undefined) throw new Error('The offer was not sent.');
  h.fresh();
  return offer.text;
}

/** The bread request is open, and the caller hears the offer to withdraw it to the end. */
async function breadOfferArmed(
  h: ConversationHarness,
): Promise<{ readonly open: Request; readonly offer: string }> {
  const open = await breadRequestOpen(h);
  const offer = await offerReading(h, open);
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the offer was heard to the end').toBe('armed');
  h.fresh();
  return { open, offer };
}

/** The caller cuts into each reading until the gate stops reading it again. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < MAX_INTERRUPTED_READBACKS; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle();
    await h.settle(HOLD_WAIT_MS);
  }
  const pending = h.callSession.gate.pending();
  expect(
    { state: pending?.state, interruptions: pending?.interruptions, reading: pending?.utteranceId },
    'the replays have stopped',
  ).toEqual({ state: 'reading', interruptions: MAX_INTERRUPTED_READBACKS, reading: null });
  h.fresh();
}

/** The view of the bill goes stale: the call cannot check the bill. */
async function billUnavailable(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability('stale');
  await h.settle();
  h.fresh();
}

/** The basket becomes ready and the checkout closes. */
async function checkoutClosed(h: ConversationHarness): Promise<void> {
  h.fakes.register.setState('READY');
  h.fakes.register.setState('CLOSED');
  await h.settle(TURN_MS);
  h.fresh();
}

/**
 * Speaks the words, lets the call act on them and say what it has to say, and returns what the
 * caller heard.
 */
async function turn(h: ConversationHarness, words: string): Promise<string[]> {
  h.fresh();
  h.speak(words);
  await h.settle(TURN_MS);
  return h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * Checks
 * ------------------------------------------------------------------------------------------ */

/** A copy of the confirmation that waits now. */
function pendingNow(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('No confirmation is pending.');
  return { ...pending };
}

/** Fails, without stopping the test, unless the caller heard exactly this one text. */
function expectHeard(heard: readonly string[], text: string): void {
  expect.soft(heard, 'what the caller hears for the words').toEqual([text]);
}

/** Fails unless the same confirmation is being read again, after no interruption more. */
function expectReadAgain(h: ConversationHarness, before: Confirmation): void {
  const now = pendingNow(h);
  expect(
    { id: now.id, state: now.state, interruptions: now.interruptions },
    'the confirmation, read again',
  ).toEqual({ id: before.id, state: 'reading', interruptions: before.interruptions });
  expect(now.utteranceId, 'the new reading').not.toBeNull();
  expect(now.utteranceId, 'the new reading').not.toBe(before.utteranceId);
}

/** The facade calls of this method since `mark`. */
function callsOf(h: ConversationHarness, mark: number, method: string): string[] {
  return callsSince(h, mark).filter((called) => called === method);
}

/** What the draft service answered each time it was asked since `mark`: its refusal, or `made`. */
function draftAnswers(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls
    .slice(mark)
    .flatMap((call) =>
      call.method === 'draft.create' ? [call.result.ok ? 'made' : call.result.error] : [],
    );
}

/** Fails unless one request was sent since `mark`, it is this change, and it is the call's only one. */
function expectSentOnce(h: ConversationHarness, mark: number, change: SentChange): void {
  expect(callsOf(h, mark, 'request.submit'), 'requests sent').toEqual(['request.submit']);
  const sent = h.fakes.requests.sent();
  expect(sent, 'requests the call has sent').toHaveLength(1);
  const [request] = sent;
  expect(
    { lineId: request?.lineId, kind: request?.kind, proposedQuantity: request?.proposedQuantity },
    'the request sent',
  ).toEqual({
    lineId: lineOf(h, change.sku).lineId,
    kind: change.kind,
    proposedQuantity: change.proposedQuantity,
  });
}

/** Fails unless the open request was withdrawn since `mark`, by exactly one withdrawal. */
function expectWithdrawnOnce(h: ConversationHarness, mark: number, open: Request): void {
  expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals').toEqual(['request.withdraw']);
  expect(h.fakes.request.open(), 'the open request').toBeNull();
  const latest = h.fakes.request.latest();
  expect({ requestId: latest?.requestId, status: latest?.status }, 'the request').toEqual({
    requestId: open.requestId,
    status: 'WITHDRAWN',
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A draft heard to the end
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a refusal while a draft waits for its key names the request still waiting', () => {
  it.each(RESOLVER_REFUSALS)(
    '[T06] the coffee readback heard to the end, then $name: the refusal and, in the same text, that the coffee request is still waiting with 1, 2 and 7; nothing is sent, the confirmation stays as it was, and one fresh 1 then sends exactly the coffee request',
    async ({ words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      await coffeeDraftArmed(h, model);
      const before = pendingNow(h);
      if (reply !== null) model.answer(words, reply);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), `${refusal} ${COFFEE_WAITING}`);
      expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
      expect(h.callSession.gate.pending(), 'the coffee confirmation').toEqual(before);

      h.press('1');
      await h.settle(TURN_MS);
      expectSentOnce(h, mark, COFFEE_TO_ONE);
    },
  );

  it('[T06] the coffee readback heard to the end, then something the call cannot do: the short line that the call cannot help, with no reminder, and then the readback once more; nothing is sent, also not by a 1 over it, and one fresh 1 after it sends exactly the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    const before = pendingNow(h);
    model.answer(SING, cannotDo);
    const mark = h.fakes.calls.length;

    expect(await turn(h, SING), 'what the caller hears for the words').toEqual([
      CANNOT_HELP,
      readback,
    ]);
    expectReadAgain(h, before);
    h.press('1');
    await h.settle();
    expect(callsOf(h, mark, 'request.submit'), 'requests sent before the end').toEqual([]);

    await h.armReadback();
    expect(callsOf(h, mark, 'request.submit'), 'requests sent before a fresh 1').toEqual([]);
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the tea removal heard to the end, then a quantity of coffee out of range: the reminder names the tea, whose request is the one waiting, and one fresh 1 then sends exactly the tea removal', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await draftArmed(h, model, REMOVE_TEA, teaRemoved);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TAKE_THREE_OFF), `${OUT_OF_RANGE} ${TEA_WAITING}`);
    expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
    expect(h.callSession.gate.pending(), 'the tea confirmation').toEqual(before);

    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, TEA_OFF);
  });

  it('[T06] the coffee readback heard to the end, then the bill cannot be checked and the caller asks for the total: the line that the bill cannot be checked and, in the same text, that the coffee request is still waiting', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    await billUnavailable(h);
    model.answer(TOTAL, totalAsked);

    expect(await turn(h, TOTAL), 'what the caller hears for the words').toEqual([
      `${CANNOT_CHECK} ${COFFEE_WAITING_UNCHECKED}`,
    ]);
  });
});

/*
 * The draft service's own refusals of a new change that leave the earlier draft. The resolver
 * refuses these words itself, against the same bill, before the draft service is asked. So here
 * the resolver is scripted: it hands the controller a change the draft service refuses. The
 * controller, the call session, the consent gate and the draft dialog are the real ones.
 */

/** The lines the scripted changes are about, read before anything changes the bill. */
interface Lines {
  readonly coffee: LineId;
  readonly tea: LineId;
}

function setQuantity(lineId: LineId, quantity: number): Resolution {
  return { kind: 'change', change: { lineId, proposal: { kind: 'setQuantity', quantity } } };
}

function removal(lineId: LineId): Resolution {
  return { kind: 'change', change: { lineId, proposal: { kind: 'remove' } } };
}

/**
 * A staffed call whose resolver hands the controller the change the test sets, with no model.
 * After `prepare`, the caller asks to make the coffee one and hears the readback to the end.
 */
async function scriptedCoffeeDraftArmed(prepare?: (h: ConversationHarness) => void): Promise<{
  readonly h: ConversationHarness;
  readonly resolver: ScriptedResolver;
  readonly lines: Lines;
}> {
  const resolver = scriptedResolver();
  const h = await staffedCall({ lines: BILL, parts: (real) => ({ ...real, resolver }) });
  const lines: Lines = { coffee: lineOf(h, 'COF-I').lineId, tea: lineOf(h, 'TEA').lineId };
  if (prepare !== undefined) {
    prepare(h);
    await h.settle(TURN_MS);
  }
  resolver.next = setQuantity(lines.coffee, 1);
  h.speak(MAKE_COFFEE_ONE);
  await h.settle();
  expect(h.callSession.gate.pending()?.subject.kind, 'the coffee draft is read back').toBe('draft');
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe('armed');
  h.fresh();
  return { h, resolver, lines };
}

interface ServiceRefusal {
  /** As the test names say it. */
  readonly name: string;
  /** What changes on the bill before the coffee draft is made. */
  readonly prepare?: (h: ConversationHarness) => void;
  readonly words: string;
  readonly change: (lines: Lines) => Resolution;
  /** The draft service's refusal. */
  readonly reason: string;
  readonly refusal: string;
}

const SERVICE_REFUSALS: readonly ServiceRefusal[] = [
  {
    name: 'the quantity the bill already shows',
    words: MAKE_COFFEE_TWO,
    change: (lines) => setQuantity(lines.coffee, 2),
    reason: 'noChange',
    refusal: NO_CHANGE_COFFEE,
  },
  {
    name: 'a quantity out of range',
    words: 'Make the coffee a hundred.',
    change: (lines) => setQuantity(lines.coffee, 100),
    reason: 'quantityOutOfRange',
    refusal: OUT_OF_RANGE,
  },
  {
    name: 'an item taken off the bill before',
    prepare: (h) => {
      h.fakes.register.setQuantity('TEA', 0);
    },
    words: REMOVE_TEA,
    change: (lines) => removal(lines.tea),
    reason: 'notOnBill',
    refusal: TEA_NOT_ON_BILL,
  },
];

describe('[T06] a refusal by the draft service while a draft waits for its key names the request still waiting', () => {
  it.each(SERVICE_REFUSALS)(
    '[T06] the coffee readback heard to the end, then a change the draft service refuses for $name: the refusal and, in the same text, that the coffee request is still waiting; the coffee draft and its confirmation stay, and one fresh 1 then sends exactly the coffee request',
    async ({ prepare, words, change, reason, refusal }) => {
      const { h, resolver, lines } = await scriptedCoffeeDraftArmed(prepare);
      const before = pendingNow(h);
      const draft = h.fakes.draft.current()?.draft.draftId;
      resolver.next = change(lines);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), `${refusal} ${COFFEE_WAITING}`);
      expect(draftAnswers(h, mark), 'what the draft service answered').toEqual([reason]);
      expect(h.fakes.draft.current()?.draft.draftId, 'the current draft').toBe(draft);
      expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
      expect(h.callSession.gate.pending(), 'the coffee confirmation').toEqual(before);

      h.press('1');
      await h.settle(TURN_MS);
      expectSentOnce(h, mark, COFFEE_TO_ONE);
    },
  );

  it('[T06] the coffee readback heard to the end, then the bill cannot be checked when the draft service is asked for a new change: the line that the bill cannot be checked and, in the same text, that the coffee request is still waiting', async () => {
    const { h, resolver, lines } = await scriptedCoffeeDraftArmed();
    await billUnavailable(h);
    resolver.next = setQuantity(lines.coffee, 3);
    const mark = h.fakes.calls.length;

    const heard = await turn(h, 'Make the coffee three.');
    expect(draftAnswers(h, mark), 'what the draft service answered').toEqual(['unavailable']);
    expect(heard, 'what the caller hears for the words').toEqual([
      `${CANNOT_CHECK} ${COFFEE_WAITING_UNCHECKED}`,
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An offer to withdraw heard to the end
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a refusal while the offer to withdraw waits for its key names the offer still waiting', () => {
  const OFFER_REFUSALS: readonly Refusal[] = [
    { name: 'a new change', words: REMOVE_TEA, reply: teaRemoved, refusal: REQUEST_OPEN },
    {
      name: 'a new change with no count, which would need a question back',
      words: TAKE_SOME_OFF,
      reply: someCoffeeOff,
      refusal: REQUEST_OPEN,
    },
    ...RESOLVER_REFUSALS,
  ];

  it.each(OFFER_REFUSALS)(
    '[T06] the offer to withdraw the bread request heard to the end, then $name: the refusal and, in the same text, that the offer is still waiting with 1, 2 and 7; nothing is withdrawn, the offer stays as it was, and one fresh 1 then withdraws the request once',
    async ({ words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      const { open } = await breadOfferArmed(h);
      const before = pendingNow(h);
      if (reply !== null) model.answer(words, reply);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), `${refusal} ${BREAD_OFFER_WAITING}`);
      expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
      expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
      expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);
      expect(h.callSession.gate.pending(), 'the offer').toEqual(before);

      h.press('1');
      await h.settle(TURN_MS);
      expectWithdrawnOnce(h, mark, open);
    },
  );

  it('[T06] the offer to withdraw the bread request heard to the end, then something the call cannot do: the short line that the call cannot help, with no reminder, and then the offer once more; nothing is withdrawn, also not by a 1 over it, and one fresh 1 after it withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open, offer } = await breadOfferArmed(h);
    const before = pendingNow(h);
    model.answer(SING, cannotDo);
    const mark = h.fakes.calls.length;

    expect(await turn(h, SING), 'what the caller hears for the words').toEqual([
      CANNOT_HELP,
      offer,
    ]);
    expectReadAgain(h, before);
    h.press('1');
    await h.settle();
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals before the end').toEqual([]);
    expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);

    await h.armReadback();
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals before a fresh 1').toEqual([]);
    h.press('1');
    await h.settle(TURN_MS);
    expectWithdrawnOnce(h, mark, open);
  });

  it('[T06] an offer made while the bill could not be checked names no item; then a question about the total: the line that the bill cannot be checked and, in the same text, that the offer to withdraw the request is still waiting, with no item named', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const open = await breadRequestOpen(h);
    await billUnavailable(h);
    const offer = await offerReading(h, open);
    expect(offer, 'the offer names no item').not.toMatch(/\bbread\b/i);
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state, 'the offer was heard to the end').toBe('armed');
    h.fresh();
    const before = pendingNow(h);
    model.answer(TOTAL, totalAsked);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TOTAL), `${CANNOT_CHECK} ${OFFER_WAITING}`);
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
    expect(h.callSession.gate.pending(), 'the offer').toEqual(before);
  });

  it('[T06] the offer to withdraw the bread request heard to the end, then the bill cannot be checked and the caller asks for the total: the line that the bill cannot be checked and, in the same text, that the offer is still waiting with 1, 2 and 7; nothing is withdrawn, the offer stays as it was, and one fresh 1 then withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open } = await breadOfferArmed(h);
    await billUnavailable(h);
    const before = pendingNow(h);
    expect(before.state, 'the offer, once the bill cannot be checked').toBe('armed');
    model.answer(TOTAL, totalAsked);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TOTAL), `${CANNOT_CHECK} ${BREAD_OFFER_WAITING}`);
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
    expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);
    expect(h.callSession.gate.pending(), 'the offer').toEqual(before);

    h.press('1');
    await h.settle(TURN_MS);
    expectWithdrawnOnce(h, mark, open);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * After the replays stopped
 * ------------------------------------------------------------------------------------------ */

describe('[T06] after the replays stopped, the reminder offers 7, 2 and the hash key, and never 1', () => {
  it('[T06] the coffee readback cut off three times, then a quantity out of range: the refusal and, in the same text, that the coffee request is still waiting with 7, 2 and the hash key; a 1 then sends nothing, 7 reads the request again, and one fresh 1 after that reading sends exactly the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
    await stopReplays(h);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    const heard = await turn(h, TAKE_THREE_OFF);
    expectHeard(heard, `${OUT_OF_RANGE} ${COFFEE_WAITING_STOPPED}`);
    expect(heard.join(' '), 'what the caller hears asks for an answer').not.toMatch(ASKS_FOR_ONE);
    expect(h.callSession.gate.pending(), 'the coffee confirmation').toEqual(before);

    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'what a 1 sends now').toEqual([]);
    h.fresh();
    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([readback]);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the coffee readback cut off three times, then something the call cannot do: the short line that the call cannot help, with no reminder, and then the readback once more; one fresh 1 after it sends exactly the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
    await stopReplays(h);
    const before = pendingNow(h);
    model.answer(SING, cannotDo);
    const mark = h.fakes.calls.length;

    expect(await turn(h, SING), 'what the caller hears for the words').toEqual([
      CANNOT_HELP,
      readback,
    ]);
    expectReadAgain(h, before);
    expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the offer to withdraw the bread request cut off three times, then a new change: the open-request line and, in the same text, that the offer is still waiting with 7, 2 and the hash key; 7 reads the offer again, and one fresh 1 after that reading withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const open = await breadRequestOpen(h);
    const offer = await offerReading(h, open);
    await stopReplays(h);
    const before = pendingNow(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;

    const heard = await turn(h, REMOVE_TEA);
    expectHeard(heard, `${REQUEST_OPEN} ${BREAD_OFFER_WAITING_STOPPED}`);
    expect(heard.join(' '), 'what the caller hears asks for an answer').not.toMatch(ASKS_FOR_ONE);
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
    expect(h.callSession.gate.pending(), 'the offer').toEqual(before);

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([offer]);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectWithdrawnOnce(h, mark, open);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * While the request is being read, or its reading was withheld
 * ------------------------------------------------------------------------------------------ */

describe('[T06] while the request is still being read, or its reading was withheld, a refusal has no reminder', () => {
  const OVER_THE_READBACK: readonly Refusal[] = [
    {
      name: 'a quantity out of range',
      words: TAKE_THREE_OFF,
      reply: threeCoffeesOff,
      refusal: OUT_OF_RANGE,
    },
  ];

  it.each(OVER_THE_READBACK)(
    '[T06] the caller speaks over the coffee readback with $name: only the refusal, while the readback waits to be read again, and then the readback',
    async ({ words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
      if (reply !== null) model.answer(words, reply);

      h.speak(words);
      await h.settle();
      expect(h.fresh(), 'what the caller hears for the words').toEqual([refusal]);
      const pending = h.callSession.gate.pending();
      expect(
        {
          state: pending?.state,
          reading: pending?.utteranceId,
          interruptions: pending?.interruptions,
        },
        'the readback waits to be read again',
      ).toEqual({ state: 'reading', reading: null, interruptions: 1 });

      await h.settle(TURN_MS);
      expect(h.fresh(), 'what follows').toEqual([readback]);
    },
  );

  it('[T06] the caller speaks over the coffee readback with something the call cannot do: the refusal and the readback at once, and the readback that was cut off does not come as well', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
    model.answer(SING, cannotDo);
    const mark = h.fakes.calls.length;

    h.speak(SING);
    await h.settle();
    expect(h.fresh(), 'what the caller hears for the words').toEqual([CANNOT_HELP, readback]);
    const reading = pendingNow(h);
    expect(reading.state, 'the confirmation').toBe('reading');
    expect(reading.utteranceId, 'the readback being read').not.toBeNull();

    await h.settle(HOLD_WAIT_MS);
    expect(h.fresh(), 'what follows').toEqual([]);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the caller speaks over the offer to withdraw with a new change: only the open-request line, while the offer waits to be read again, and then the offer', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const open = await breadRequestOpen(h);
    const offer = await offerReading(h, open);
    model.answer(REMOVE_TEA, teaRemoved);

    h.speak(REMOVE_TEA);
    await h.settle();
    expect(h.fresh(), 'what the caller hears for the words').toEqual([REQUEST_OPEN]);
    const pending = h.callSession.gate.pending();
    expect(
      {
        state: pending?.state,
        reading: pending?.utteranceId,
        interruptions: pending?.interruptions,
      },
      'the offer waits to be read again',
    ).toEqual({ state: 'reading', reading: null, interruptions: 1 });

    await h.settle(TURN_MS);
    expect(h.fresh(), 'what follows').toEqual([offer]);
  });

  it('[T06] the model answers while the coffee readback is being read again: the short line that the call cannot help, and then the readback once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
    model.answer(SING, replyWith({ kind: 'unsupported' }, { delayMs: SLOW_MODEL_MS }));

    h.speak(SING);
    await h.settle(QUIET_MS + 500);
    expect(h.fresh(), 'what is read while the model answers').toEqual([readback]);
    const reading = h.callSession.gate.pending();
    expect(reading?.state, 'the confirmation').toBe('reading');
    expect(reading?.utteranceId, 'the readback being read').not.toBeNull();

    await h.settle(SLOW_MODEL_MS);
    expect(h.fresh(), 'what the caller hears for the words').toEqual([CANNOT_HELP, readback]);
  });

  interface AfterWithheld extends Refusal {
    /** What is said after the refusal, as the test names say it, and the line. */
    readonly after: string;
    readonly then: readonly string[];
  }

  const AFTER_WITHHELD: readonly AfterWithheld[] = [
    {
      name: 'something the call cannot do',
      words: SING,
      reply: cannotDo,
      refusal: CANNOT_HELP,
      after: 'the line in place of a reading',
      then: [WITHHELD],
    },
    {
      after: 'nothing',
      then: [],
      name: 'a question about the total',
      words: TOTAL,
      reply: totalAsked,
      refusal: CANNOT_CHECK,
    },
  ];

  it.each(AFTER_WITHHELD)(
    '[T06] the coffee readback heard to the end; the bill cannot be checked, and 7 gets the line that the request cannot be read back; then $name: the refusal, then $after, and no reminder',
    async ({ words, reply, refusal, then }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      await coffeeDraftArmed(h, model);
      await billUnavailable(h);

      h.press('7');
      await h.settle();
      expect(h.fresh(), 'what 7 gets while the bill cannot be checked').toEqual([WITHHELD]);
      expect(h.callSession.gate.pending()?.state, 'the confirmation').toBe('reading');

      if (reply !== null) model.answer(words, reply);
      h.speak(words);
      await h.settle();
      expect(h.fresh(), 'what the caller hears for the words').toEqual([refusal, ...then]);
      await h.settle(TURN_MS);
      expect(
        h.fresh().filter((text) => text.includes(STILL_WAITING)),
        'a reminder said later',
      ).toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * No reminder
 * ------------------------------------------------------------------------------------------ */

describe('[T06] no reminder where nothing waits, where the request cannot be sent, or after words that are not refused', () => {
  it('[T06] the coffee readback heard to the end, then the checkout closes and the caller asks for a new change: the line that the checkout is closed, alone', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    await checkoutClosed(h);
    expect(h.callSession.gate.pending()?.state, 'the coffee confirmation').toBe('armed');
    model.answer(REMOVE_TEA, teaRemoved);

    expect(await turn(h, REMOVE_TEA), 'what the caller hears for the words').toEqual([
      CHECKOUT_CLOSED,
    ]);
  });

  it('[T06] the coffee readback heard to the end, then the lane ends: the confirmation ends with it, the call says the words to pair again and ends, with nothing sent, and the words after the end get nothing said and reach no model', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    h.fakes.pairing.endLink('laneCancelled');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what the caller hears as the lane ends').toEqual([
      'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.',
    ]);
    expect(
      h.types().filter((type) => type === 'end'),
      'the end of the call',
    ).toHaveLength(1);
    expect(h.types().at(-1), 'the last message').toBe('end');
    expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    model.answer(REMOVE_TEA, teaRemoved);
    const modelCalls = h.intents.calls;

    expect(await turn(h, REMOVE_TEA), 'what the caller hears for the words').toEqual([]);
    expect(h.intents.calls, 'the model calls for the words').toBe(modelCalls);
  });

  interface NothingPending extends Refusal {
    readonly prepare?: (h: ConversationHarness) => Promise<void>;
  }

  const NOTHING_PENDING: readonly NothingPending[] = [
    {
      name: 'a quantity out of range',
      words: TAKE_THREE_OFF,
      reply: threeCoffeesOff,
      refusal: OUT_OF_RANGE,
    },
    {
      name: 'the quantity the bill already shows',
      words: MAKE_COFFEE_TWO,
      reply: coffeeToTwo,
      refusal: NO_CHANGE_COFFEE,
    },
    {
      name: 'an item that is not on the bill',
      words: REMOVE_FILTER_COFFEE,
      reply: notUnderstood,
      refusal: FILTER_NOT_ON_BILL,
    },
    { name: 'two things at once', words: TWO_THINGS, reply: null, refusal: ONE_THING },
    {
      name: 'something the call cannot do',
      words: SING,
      reply: cannotDo,
      refusal: CANNOT_HELP_WITH_HELP_KEY,
    },
    {
      name: 'a question while the bill cannot be checked',
      prepare: billUnavailable,
      words: TOTAL,
      reply: totalAsked,
      refusal: CANNOT_CHECK,
    },
    {
      name: 'a new change while a request is open',
      prepare: async (h) => {
        await breadRequestOpen(h);
      },
      words: REMOVE_TEA,
      reply: teaRemoved,
      refusal: REQUEST_OPEN,
    },
    {
      name: 'a new change after the checkout closed',
      prepare: checkoutClosed,
      words: REMOVE_TEA,
      reply: teaRemoved,
      refusal: CHECKOUT_CLOSED,
    },
  ];

  it.each(NOTHING_PENDING)(
    '[T06] nothing waits for a key, then $name: the refusal alone, in full',
    async ({ prepare, words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      if (prepare !== undefined) await prepare(h);
      expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
      if (reply !== null) model.answer(words, reply);

      expect(await turn(h, words), 'what the caller hears for the words').toEqual([refusal]);
    },
  );

  it('[T06] the coffee readback heard to the end and cancelled with 2, then something the call cannot do: the whole line with 0 for help, and no reminder', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([CANCELLED]);
    model.answer(SING, cannotDo);

    expect(await turn(h, SING), 'what the caller hears for the words').toEqual([
      CANNOT_HELP_WITH_HELP_KEY,
    ]);
  });

  it('[T06] the offer to withdraw the bread request answered with 2, then a new change: the open-request line, alone', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await breadOfferArmed(h);
    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([KEPT]);
    model.answer(REMOVE_TEA, teaRemoved);

    expect(await turn(h, REMOVE_TEA), 'what the caller hears for the words').toEqual([
      REQUEST_OPEN,
    ]);
  });

  it('[T06] the coffee readback heard to the end, then a question about the total: the answer alone', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TOTAL, totalAsked);

    expect(await turn(h, TOTAL), 'what the caller hears for the words').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
  });

  it('[T06] the coffee readback heard to the end, then a change with no count: the question back alone', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TAKE_SOME_OFF, someCoffeeOff);

    expect(await turn(h, TAKE_SOME_OFF), 'what the caller hears for the words').toEqual([HOW_MANY]);
  });

  it('[T06] the coffee readback heard to the end, then the model fails: the recovery prompt, with no reminder, and then the readback once more', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    model.answer(CHANGE_THE_RICE, modelDown);

    expect(await turn(h, CHANGE_THE_RICE), 'what the caller hears for the words').toEqual([
      RECOVERY_WITH_NO_KEY,
      readback,
    ]);
  });

  it('[T06] the coffee readback heard to the end, then a new change the call can read back: only the new readback, which replaces the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    const before = pendingNow(h);
    model.answer(REMOVE_TEA, teaRemoved);

    const heard = await turn(h, REMOVE_TEA);
    const now = h.callSession.gate.pending();
    expect(now?.subject.kind, 'what waits now').toBe('draft');
    expect(now?.id, 'the confirmation that waits now').not.toBe(before.id);
    const readback = h.tracker.sent().find((utterance) => utterance.id === now?.utteranceId);
    expect(readback?.text, 'the new readback').toMatch(/\btea\b/i);
    expect(heard, 'what the caller hears for the words').toEqual([readback?.text]);
    expect(heard.join(' '), 'a reminder').not.toContain(STILL_WAITING);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The reminder changes nothing
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the reminder changes nothing: 2, 7 and a fresh 1 act on the waiting request as before', () => {
  it('[T06] after the refusal and its reminder, 2 cancels the coffee request: the line that it was cancelled, and nothing is sent, also by a 1 after it', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), `${OUT_OF_RANGE} ${COFFEE_WAITING}`);

    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([CANCELLED]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'requests sent').toEqual([]);
    expect(h.fakes.requests.sent(), 'requests the call has sent').toEqual([]);
  });

  it('[T06] after the refusal and its reminder, 7 reads the same coffee request again, and one fresh 1 after that reading sends it once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), `${OUT_OF_RANGE} ${COFFEE_WAITING}`);
    expect(h.callSession.gate.pending(), 'the coffee confirmation').toEqual(before);

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([readback]);
    expect(h.callSession.gate.pending()?.id, 'the confirmation read again').toBe(before.id);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] after the open-request line and its reminder, 2 keeps the bread request: nothing is withdrawn, and the caller hears that the request is still open', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open } = await breadOfferArmed(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, REMOVE_TEA), `${REQUEST_OPEN} ${BREAD_OFFER_WAITING}`);

    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([KEPT]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals').toEqual([]);
    expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);
  });

  it('[T06] after the open-request line and its reminder, 7 reads the same offer again, and one fresh 1 after that reading withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open, offer } = await breadOfferArmed(h);
    const before = pendingNow(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, REMOVE_TEA), `${REQUEST_OPEN} ${BREAD_OFFER_WAITING}`);
    expect(h.callSession.gate.pending(), 'the offer').toEqual(before);

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([offer]);
    expect(h.callSession.gate.pending()?.id, 'the offer read again').toBe(before.id);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectWithdrawnOnce(h, mark, open);
  });

  it('[T06] a 1 pressed as soon as the refusal and its reminder are said sends the coffee request once: the refusal ended the wait after speech', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    h.speak(TAKE_THREE_OFF);
    await h.settle();
    expectHeard(h.fresh(), `${OUT_OF_RANGE} ${COFFEE_WAITING}`);
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the reminder is never sent to the model: the next words reach the model without it, and one fresh 1 after their answer sends the coffee request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), `${OUT_OF_RANGE} ${COFFEE_WAITING}`);

    const asked = model.contexts.length;
    model.answer(TOTAL, totalAsked);
    expect(await turn(h, TOTAL), 'the answer').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
    const sent = model.contexts.slice(asked);
    expect(
      sent.map((context) => context.utterance),
      'what the model was asked about',
    ).toEqual([TOTAL]);
    expect(JSON.stringify(sent), 'what the model was sent').not.toContain(STILL_WAITING);

    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });
});
