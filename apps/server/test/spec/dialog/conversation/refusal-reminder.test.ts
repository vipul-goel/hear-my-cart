import type { LineId, Request, Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import { lineChange } from '../../../../src/services/requests/test-support.js';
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
  refsNaming,
  replyWith,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';

/*
 * What the call says when it turns the caller's words away while a request waits for its answer
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, section 6.5, F05 and its acceptance criterion 17). A
 * draft has been read back, or the offer to withdraw the open request has been read, and its
 * confirmation waits. The caller then says something the call refuses, and the refusal leaves that
 * confirmation waiting.
 *
 * The refusal is said alone, in full and with no key. Right after it the call reads the question
 * that waits again, once, as a new reading: whether the last reading was heard to its end, was cut
 * off once or three times, or is still playing. No line says that the request is still waiting.
 * While the bill cannot be checked, a draft gets the line in place of a reading. An answer about the
 * bill is followed by the question in the same way.
 *
 * Words that ask for nothing the call can do, and words the model fails on, are a wrong answer to
 * the waiting question. After their line the question is read again too.
 *
 * The question is not read when nothing waits, when the confirmation has ended, when the waiting
 * request could no longer be sent because the checkout is closed, after a question back, or when a
 * new request replaces the draft.
 *
 * Only an answer after the new reading counts: then a fresh 1 sends the request once (withdraws it
 * once, for an offer). 2 cancels it (keeps the request) at any time, and 7 reads it again. The
 * reading is never sent to the model.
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

/** What no line says any more: the question itself comes in its place. */
const STILL_WAITING = 'still waiting';

/** Said in place of a readback while the bill cannot be checked, in answer to 7 and to speech alike. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';

/* The refusals and the other lines, word for word. */

const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const NO_CHANGE_COFFEE = 'Nothing was sent. The bill shows two packets of instant coffee.';
const FILTER_NOT_ON_BILL = 'Filter coffee is not on the bill.';
const TEA_NOT_ON_BILL = 'Tea is not on the bill.';
/** While a confirmation waits. */
const CANNOT_HELP = "I can't help with that.";
/** While nothing waits, the first time, and from the second failure in a row on. */
const CANNOT_HELP_SAY_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
const CANNOT_HELP_WITH_HELP_KEY = "I can't help with that. Press 0 for help.";
const CANNOT_CHECK = 'I cannot check the bill right now.';
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
const CHECKOUT_CLOSED = 'The checkout is closed. Nothing was sent.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Your request was not withdrawn and is still open.';
/** Said before the readback of a request that takes the place of the coffee request. */
const COFFEE_CANCELLED = 'Your request for instant coffee was cancelled. Nothing was sent.';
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
/** Two things at once, the first of them about an item that is not on the bill. */
const FILTER_AND_COFFEE = 'Remove the filter coffee and make the coffee one.';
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

/** Both requests of a sentence: the removal of an item, on the bill or not, then the coffee to one. */
const removedAndCoffeeToOne =
  (item: string): ModelReply =>
  (context) => {
    const other = (context.storeItems ?? []).find(({ label }) =>
      label.toLowerCase().startsWith(item),
    );
    const [ref = other?.ref] = refsNaming(context, item);
    const [coffee] = refsNaming(context, 'instant coffee');
    if (ref === undefined || coffee === undefined) throw new Error('Both items are sent.');
    return replyWith({
      kind: 'several',
      questions: [],
      requests: [
        { kind: 'removeDraft', ref },
        { kind: 'quantityDraft', ref: coffee, absoluteQuantity: 1 },
      ],
    })(context);
  };
const notUnderstood = replyWith({ kind: 'clarify' });
const cannotDo = replyWith({ kind: 'unsupported' });
const totalAsked = replyWith({ kind: 'query', field: 'total' });
const modelDown: ModelReply = () => ({ kind: 'failure', failure: 'unavailable' });

/** Words the call refuses, and the refusal said while a confirmation waits. */
interface Refusal {
  /** As the test names say it. */
  readonly name: string;
  readonly words: string;
  /** The model's reply. */
  readonly reply: ModelReply;
  /** What is said before the refusal, of the requests that the call does not take up now. */
  readonly left?: string;
  readonly refusal: string;
}

/** The request for the coffee, named as the one that is still to be asked. */
const COFFEE_LEFT =
  'I take one request at a time. Please ask again afterwards about the quantity of instant coffee.';

/** The lines of a refusal: the requests that were left, if any, and the refusal itself. */
const linesOf = ({ left, refusal }: Pick<Refusal, 'left' | 'refusal'>): readonly string[] =>
  left === undefined ? [refusal] : [left, refusal];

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
  {
    name: 'two things at once, the first about an item that is not on the bill',
    words: FILTER_AND_COFFEE,
    reply: removedAndCoffeeToOne('filter coffee'),
    left: COFFEE_LEFT,
    refusal: FILTER_NOT_ON_BILL,
  },
];

/** A request the call may send, as the test expects it. */
interface SentChange {
  readonly sku: Sku;
  readonly kind: Request['kind'];
  readonly proposedQuantity: number | null;
}

const COFFEE_TO_ONE: SentChange = { sku: 'COF-I', kind: 'setQuantity', proposedQuantity: 1 };
const TEA_OFF: SentChange = { sku: 'TEA', kind: 'remove', proposedQuantity: 0 };
const BREAD_OFF: SentChange = { sku: 'BRD', kind: 'remove', proposedQuantity: 0 };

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
  const { lineId } = lineChange(open);
  expect(lineId, 'the open request is about the bread').toBe(lineOf(h, 'BRD').lineId);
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
 * caller heard. Nothing the call says to it is a reminder.
 */
async function turn(h: ConversationHarness, words: string): Promise<string[]> {
  h.fresh();
  h.speak(words);
  await h.settle(TURN_MS);
  const heard = h.fresh();
  expect(heard.join(' '), 'a reminder').not.toContain(STILL_WAITING);
  return heard;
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

/** Fails, without stopping the test, unless the caller heard exactly these texts. */
function expectHeard(heard: readonly string[], ...texts: readonly string[]): void {
  expect.soft(heard, 'what the caller hears for the words').toEqual(texts);
}

/**
 * Fails unless the same confirmation is being read again: it is as it was `before` in everything but
 * its state and the reading, so no interruption more was counted either.
 */
function expectReadAgain(h: ConversationHarness, before: Confirmation): void {
  const now = pendingNow(h);
  expect(now, 'the confirmation, read again').toEqual({
    ...before,
    state: 'reading',
    utteranceId: now.utteranceId,
  });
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
  const [request] = sent.map(lineChange);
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

/**
 * The question is being read again. A 1 over that reading does nothing, then or later, and the first
 * fresh 1 after it acts. Returns once that 1 has been acted on.
 */
async function oneAfterReading(
  h: ConversationHarness,
  mark: number,
  method: 'request.submit' | 'request.withdraw',
): Promise<void> {
  h.press('1');
  await h.settle();
  expect(callsOf(h, mark, method), 'what a 1 over the reading does').toEqual([]);
  await h.armReadback();
  expect(callsOf(h, mark, method), 'what is done before a fresh 1').toEqual([]);
  h.press('1');
  await h.settle(TURN_MS);
}

/** Fails unless the first fresh 1 after the reading sends this request, once. */
async function expectSentAfterReading(
  h: ConversationHarness,
  mark: number,
  change: SentChange,
): Promise<void> {
  await oneAfterReading(h, mark, 'request.submit');
  expectSentOnce(h, mark, change);
}

/** Fails unless the first fresh 1 after the reading withdraws the open request, once. */
async function expectWithdrawnAfterReading(
  h: ConversationHarness,
  mark: number,
  open: Request,
): Promise<void> {
  expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
  expect(callsOf(h, mark, 'request.submit'), 'requests sent by the words').toEqual([]);
  expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);
  await oneAfterReading(h, mark, 'request.withdraw');
  expectWithdrawnOnce(h, mark, open);
}

/* ------------------------------------------------------------------------------------------ *
 * A draft heard to the end
 * ------------------------------------------------------------------------------------------ */

describe('[T06] after a refusal while a draft waits for its answer, the draft is read again', () => {
  it.each(RESOLVER_REFUSALS)(
    '[T06] the coffee readback heard to the end, then $name: the refusal alone, and then the readback once more; nothing is sent, also not by a 1 over it, and one fresh 1 after it sends exactly the coffee request',
    async ({ words, reply, left, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      const readback = await coffeeDraftArmed(h, model);
      const before = pendingNow(h);
      model.answer(words, reply);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), ...linesOf({ left, refusal }), readback);
      expectReadAgain(h, before);
      await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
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
    await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the tea removal heard to the end, then a quantity of coffee out of range: the refusal, and then the readback of the tea, whose request is the one waiting; one fresh 1 after it sends exactly the tea removal', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftArmed(h, model, REMOVE_TEA, teaRemoved);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TAKE_THREE_OFF), OUT_OF_RANGE, readback);
    expectReadAgain(h, before);
    await expectSentAfterReading(h, mark, TEA_OFF);
  });

  it('[T06] the coffee readback heard to the end, then the bill cannot be checked and the caller asks for the total: the line that the bill cannot be checked, and then the line in place of a reading; a 1 after it sends nothing', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    await billUnavailable(h);
    model.answer(TOTAL, totalAsked);
    const mark = h.fakes.calls.length;

    expect(await turn(h, TOTAL), 'what the caller hears for the words').toEqual([
      CANNOT_CHECK,
      WITHHELD,
    ]);
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'requests sent').toEqual([]);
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
  /** The words of the readback. */
  readonly readback: string;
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
  const readback = h.fresh().at(-1) ?? '';
  expect(readback, 'the readback').toMatch(
    /^Instant coffee, .*\? Please say yes to send it, or no to cancel it\.$/,
  );
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe('armed');
  h.fresh();
  return { h, resolver, lines, readback };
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

describe('[T06] after a refusal by the draft service while a draft waits for its answer, the draft is read again', () => {
  it.each(SERVICE_REFUSALS)(
    '[T06] the coffee readback heard to the end, then a change the draft service refuses for $name: the refusal alone, and then the readback once more; the coffee draft and its confirmation stay, and one fresh 1 after the reading sends exactly the coffee request',
    async ({ prepare, words, change, reason, refusal }) => {
      const { h, resolver, lines, readback } = await scriptedCoffeeDraftArmed(prepare);
      const before = pendingNow(h);
      const draft = h.fakes.draft.current()?.draft.draftId;
      resolver.next = change(lines);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), refusal, readback);
      expect(draftAnswers(h, mark), 'what the draft service answered').toEqual([reason]);
      expect(h.fakes.draft.current()?.draft.draftId, 'the current draft').toBe(draft);
      expectReadAgain(h, before);
      await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
    },
  );

  it('[T06] the coffee readback heard to the end, then the bill cannot be checked when the draft service is asked for a new change: the line that the bill cannot be checked, and then the line in place of a reading', async () => {
    const { h, resolver, lines } = await scriptedCoffeeDraftArmed();
    await billUnavailable(h);
    resolver.next = setQuantity(lines.coffee, 3);
    const mark = h.fakes.calls.length;

    const heard = await turn(h, 'Make the coffee three.');
    expect(draftAnswers(h, mark), 'what the draft service answered').toEqual(['unavailable']);
    expect(heard, 'what the caller hears for the words').toEqual([CANNOT_CHECK, WITHHELD]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An offer to withdraw heard to the end
 * ------------------------------------------------------------------------------------------ */

describe('[T06] after a refusal while the offer to withdraw waits for its answer, the offer is read again', () => {
  const OFFER_REFUSALS: readonly Refusal[] = [
    { name: 'a new change', words: REMOVE_TEA, reply: teaRemoved, refusal: REQUEST_OPEN },
    {
      name: 'a new change with no count, which would need a question back',
      words: TAKE_SOME_OFF,
      reply: someCoffeeOff,
      refusal: REQUEST_OPEN,
    },
    {
      name: 'two things at once',
      words: TWO_THINGS,
      reply: removedAndCoffeeToOne('bread'),
      left: COFFEE_LEFT,
      refusal: REQUEST_OPEN,
    },
    ...RESOLVER_REFUSALS,
  ];

  it.each(OFFER_REFUSALS)(
    '[T06] the offer to withdraw the bread request heard to the end, then $name: the refusal alone, and then the offer once more; nothing is withdrawn, also not by a 1 over it, and one fresh 1 after it withdraws the request once',
    async ({ words, reply, left, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      const { open, offer } = await breadOfferArmed(h);
      const before = pendingNow(h);
      model.answer(words, reply);
      const mark = h.fakes.calls.length;

      expectHeard(await turn(h, words), ...linesOf({ left, refusal }), offer);
      expectReadAgain(h, before);
      await expectWithdrawnAfterReading(h, mark, open);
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
    await expectWithdrawnAfterReading(h, mark, open);
  });

  it('[T06] an offer made while the bill could not be checked names no item; then a question about the total: the line that the bill cannot be checked, and then the offer once more, with no item named; one fresh 1 after it withdraws the request once', async () => {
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

    expectHeard(await turn(h, TOTAL), CANNOT_CHECK, offer);
    expectReadAgain(h, before);
    await expectWithdrawnAfterReading(h, mark, open);
  });

  it('[T06] the offer to withdraw the bread request heard to the end, then the bill cannot be checked and the caller asks for the total: the line that the bill cannot be checked, and then the offer once more; nothing is withdrawn, also not by a 1 over it, and one fresh 1 after it withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open, offer } = await breadOfferArmed(h);
    await billUnavailable(h);
    const before = pendingNow(h);
    expect(before.state, 'the offer, once the bill cannot be checked').toBe('armed');
    model.answer(TOTAL, totalAsked);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TOTAL), CANNOT_CHECK, offer);
    expectReadAgain(h, before);
    await expectWithdrawnAfterReading(h, mark, open);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * After the replays stopped
 * ------------------------------------------------------------------------------------------ */

describe('[T06] after the replays stopped, a refusal is followed by the question too, with no key', () => {
  it('[T06] the coffee readback cut off three times, then a quantity out of range: the refusal alone, and then the readback once more; a 1 over it sends nothing, and one fresh 1 after it sends exactly the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
    await stopReplays(h);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, TAKE_THREE_OFF), OUT_OF_RANGE, readback);
    expectReadAgain(h, before);
    await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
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

  it('[T06] the offer to withdraw the bread request cut off three times, then a new change: the open-request line alone, and then the offer once more; a 1 over it withdraws nothing, and one fresh 1 after it withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const open = await breadRequestOpen(h);
    const offer = await offerReading(h, open);
    await stopReplays(h);
    const before = pendingNow(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;

    expectHeard(await turn(h, REMOVE_TEA), REQUEST_OPEN, offer);
    expectReadAgain(h, before);
    await expectWithdrawnAfterReading(h, mark, open);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * While the request is being read, or its reading was withheld
 * ------------------------------------------------------------------------------------------ */

describe('[T06] while the request is still being read, or its reading was withheld, a refusal is followed by one reading', () => {
  const OVER_THE_READBACK: readonly Refusal[] = [
    {
      name: 'a quantity out of range',
      words: TAKE_THREE_OFF,
      reply: threeCoffeesOff,
      refusal: OUT_OF_RANGE,
    },
    { name: 'something the call cannot do', words: SING, reply: cannotDo, refusal: CANNOT_HELP },
  ];

  it.each(OVER_THE_READBACK)(
    '[T06] the caller speaks over the coffee readback with $name: the refusal and the readback at once, and the readback that was cut off does not come as well',
    async ({ words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      const readback = await draftReading(h, model, MAKE_COFFEE_ONE, coffeeToOne);
      model.answer(words, reply);
      const mark = h.fakes.calls.length;

      h.speak(words);
      await h.settle();
      expect(h.fresh(), 'what the caller hears for the words').toEqual([refusal, readback]);
      const reading = pendingNow(h);
      expect(reading.state, 'the confirmation').toBe('reading');
      expect(reading.utteranceId, 'the readback being read').not.toBeNull();

      await h.settle(HOLD_WAIT_MS);
      expect(h.fresh(), 'what follows').toEqual([]);
      await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
    },
  );

  it('[T06] the caller speaks over the offer to withdraw with a new change: the open-request line and the offer at once, and the offer that was cut off does not come as well', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const open = await breadRequestOpen(h);
    const offer = await offerReading(h, open);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;

    h.speak(REMOVE_TEA);
    await h.settle();
    expect(h.fresh(), 'what the caller hears for the words').toEqual([REQUEST_OPEN, offer]);
    await h.settle(HOLD_WAIT_MS);
    expect(h.fresh(), 'what follows').toEqual([]);
    await expectWithdrawnAfterReading(h, mark, open);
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

  const AFTER_WITHHELD: readonly Refusal[] = [
    { name: 'something the call cannot do', words: SING, reply: cannotDo, refusal: CANNOT_HELP },
    {
      name: 'a question about the total',
      words: TOTAL,
      reply: totalAsked,
      refusal: CANNOT_CHECK,
    },
  ];

  it.each(AFTER_WITHHELD)(
    '[T06] the coffee readback heard to the end; the bill cannot be checked, and 7 gets the line that the request cannot be read back; then $name: the refusal, then the same line once more, and no reminder',
    async ({ words, reply, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      await coffeeDraftArmed(h, model);
      await billUnavailable(h);

      h.press('7');
      await h.settle();
      expect(h.fresh(), 'what 7 gets while the bill cannot be checked').toEqual([WITHHELD]);
      expect(h.callSession.gate.pending()?.state, 'the confirmation').toBe('reading');

      model.answer(words, reply);
      h.speak(words);
      await h.settle();
      expect(h.fresh(), 'what the caller hears for the words').toEqual([refusal, WITHHELD]);
      await h.settle(TURN_MS);
      expect(
        h.fresh().filter((text) => text.includes(STILL_WAITING)),
        'a reminder said later',
      ).toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * No reading
 * ------------------------------------------------------------------------------------------ */

describe('[T06] no reading where nothing waits, where the request cannot be sent, or after a question back; one after an answer', () => {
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
    {
      name: 'two things at once, the first about an item that is not on the bill',
      words: FILTER_AND_COFFEE,
      reply: removedAndCoffeeToOne('filter coffee'),
      left: COFFEE_LEFT,
      refusal: FILTER_NOT_ON_BILL,
    },
    {
      name: 'something the call cannot do',
      words: SING,
      reply: cannotDo,
      refusal: CANNOT_HELP_SAY_HELP,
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
    '[T06] nothing waits for an answer, then $name: the refusal alone, in full',
    async ({ prepare, words, reply, left, refusal }) => {
      const h = await staffedCall({ lines: BILL });
      const model = scriptModel(h);
      if (prepare !== undefined) await prepare(h);
      expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
      model.answer(words, reply);

      expect(await turn(h, words), 'what the caller hears for the words').toEqual(
        linesOf({ left, refusal }),
      );
    },
  );

  it('[T06] the coffee readback heard to the end and cancelled with 2, then something the call cannot do: the whole line with help by voice, and with 0 for help at the second time in a row; no reminder and no reading', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([CANCELLED]);
    model.answer(SING, cannotDo);

    expect(await turn(h, SING), 'what the caller hears for the words').toEqual([
      CANNOT_HELP_SAY_HELP,
    ]);
    expect(await turn(h, SING), 'and the second time in a row').toEqual([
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

  it('[T06] the coffee readback heard to the end, then a question about the total: the answer, and then the readback once more; one fresh 1 after it sends exactly the coffee request', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    model.answer(TOTAL, totalAsked);
    const mark = h.fakes.calls.length;

    expect(await turn(h, TOTAL), 'what the caller hears for the words').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      readback,
    ]);
    await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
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

  it('[T06] the coffee readback heard to the end, then a new change the call can read back: only that the coffee request was cancelled, and the new readback, which replaces it', async () => {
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
    expect(heard, 'what the caller hears for the words').toEqual([
      COFFEE_CANCELLED,
      readback?.text,
    ]);
    expect(heard.join(' '), 'a reminder').not.toContain(STILL_WAITING);
  });

  it('[T06] the coffee readback heard to the end, then two things at once: the first of them alone takes its place; nothing is sent, also not by a 1 over its readback, and one fresh 1 after it sends exactly that one', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    model.answer(TWO_THINGS, removedAndCoffeeToOne('bread'));
    const mark = h.fakes.calls.length;

    const heard = await turn(h, TWO_THINGS);
    expect(heard[0], 'the request that is still to be asked').toBe(COFFEE_LEFT);
    expect(heard[1], 'the coffee request ends').toBe(COFFEE_CANCELLED);
    expect(heard[2], 'the new readback').toMatch(/^Bread\b/);
    expect(heard, 'nothing else is read back').toHaveLength(3);
    expect(draftAnswers(h, mark), 'one draft').toEqual(['made']);
    await expectSentAfterReading(h, mark, BREAD_OFF);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The keys after a refusal
 * ------------------------------------------------------------------------------------------ */

describe('[T06] after the refusal and the new reading, 2, 7 and a fresh 1 act on the waiting request as before', () => {
  it('[T06] after the refusal, 2 over the new reading cancels the coffee request: the line that it was cancelled, and nothing is sent, also by a 1 after it', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), OUT_OF_RANGE, readback);

    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([CANCELLED]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'requests sent').toEqual([]);
    expect(h.fakes.requests.sent(), 'requests the call has sent').toEqual([]);
  });

  it('[T06] after the refusal and the new reading, 7 reads the same coffee request again, and one fresh 1 after that reading sends it once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    const before = pendingNow(h);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), OUT_OF_RANGE, readback);
    expectReadAgain(h, before);
    await h.armReadback();
    h.fresh();

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([readback]);
    expect(h.callSession.gate.pending()?.id, 'the confirmation read again').toBe(before.id);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectSentOnce(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] after the open-request line, 2 over the new reading keeps the bread request: nothing is withdrawn, and the caller hears that the request is still open', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open, offer } = await breadOfferArmed(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, REMOVE_TEA), REQUEST_OPEN, offer);

    h.press('2');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what 2 gets').toEqual([KEPT]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals').toEqual([]);
    expect(h.fakes.request.open(), 'the bread request, as it was').toEqual(open);
  });

  it('[T06] after the open-request line and the new reading, 7 reads the same offer again, and one fresh 1 after that reading withdraws the request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const { open, offer } = await breadOfferArmed(h);
    const before = pendingNow(h);
    model.answer(REMOVE_TEA, teaRemoved);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, REMOVE_TEA), REQUEST_OPEN, offer);
    expectReadAgain(h, before);
    await h.armReadback();
    h.fresh();

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([offer]);
    expect(h.callSession.gate.pending()?.id, 'the offer read again').toBe(before.id);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expectWithdrawnOnce(h, mark, open);
  });

  it('[T06] a 1 pressed as soon as the refusal is said sends nothing: the question was sent with it and has not been heard; the first 1 after that reading sends the coffee request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;

    h.speak(TAKE_THREE_OFF);
    await h.settle();
    expectHeard(h.fresh(), OUT_OF_RANGE, readback);
    await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
  });

  it('[T06] the new reading is never sent to the model: the next words reach the model without it, and one fresh 1 after their answer and the reading after that sends the coffee request once', async () => {
    const h = await staffedCall({ lines: BILL });
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    model.answer(TAKE_THREE_OFF, threeCoffeesOff);
    const mark = h.fakes.calls.length;
    expectHeard(await turn(h, TAKE_THREE_OFF), OUT_OF_RANGE, readback);
    await h.armReadback();
    h.fresh();

    const asked = model.contexts.length;
    model.answer(TOTAL, totalAsked);
    expectHeard(
      await turn(h, TOTAL),
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      readback,
    );
    const sent = model.contexts.slice(asked);
    expect(
      sent.map((context) => context.utterance),
      'what the model was asked about',
    ).toEqual([TOTAL]);
    expect(JSON.stringify(sent), 'what the model was sent').not.toContain('Ask the cashier');

    await expectSentAfterReading(h, mark, COFFEE_TO_ONE);
  });
});
