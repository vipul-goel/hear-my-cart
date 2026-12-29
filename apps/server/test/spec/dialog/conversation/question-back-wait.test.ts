import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import { TURN_MS, callsSince, lineOf, scriptModel, type CallModel } from './call-support.js';
import {
  CLARIFY,
  COFFEE_PRICE,
  COFFEE_REMOVAL,
  COFFEE_TO_ONE,
  COFFEE_TO_THREE,
  DO_YOU_MEAN_COFFEE,
  FAILURES,
  FILTER_COFFEE_REMOVAL,
  HOLD_WAIT_MS,
  HOW_MANY,
  KEYPAD_WITH_NOTHING_PENDING,
  LEAVE_IT,
  MAKE_IT_THREE,
  NOT_COUNTED,
  ONE_COFFEE,
  ONE_FEWER,
  RECOVERY_SECOND_IN_A_ROW,
  RECOVERY_WITH_NOTHING_PENDING,
  REMOVE_COFFEE,
  REMOVE_THE_COFFEE,
  REQUEST_CANCELLED,
  REQUEST_KEPT,
  REQUEST_OPEN,
  RICE_REMOVAL,
  TAKE_SOME_OFF,
  TEA_REMOVAL,
  THE_COFFEE,
  TOTAL,
  TWO_COFFEES,
  WHICH_COFFEE,
  arm,
  breadOfferArmed,
  breadOfferRead,
  breadRequestOpen,
  coffeeDraftArmed,
  expectHeldThenSent,
  expectHeldThenWithdrawn,
  expectKeypadThenReading,
  expectNothingSent,
  expectNothingWithdrawn,
  expectRecoveryThenReading,
  expectSentOnce,
  expectWithdrawnOnce,
  lineScene,
  modelFails,
  pendingOf,
  pressed,
  priceOf,
  readingInFlight,
  removal,
  setTo,
  stageOf,
  stopReplays,
  teaRemovalArmed,
  teaRemovalRead,
  theTotal,
  turn,
  withKeys,
  type Approach,
  type Failure,
  type Line,
  type LineScene,
  type Offer,
  type SentRequest,
  type Subject,
} from './question-back-support.js';

/*
 * The wait after speech, after a question back and after the recovery prompt (docs/TRD.md,
 * section 9.4; docs/EDGE_CASES.md, EC-CONS-25; docs/TEST_PLAN.md, T06).
 *
 * Once a readback or a withdraw offer has played to the end, a caller utterance heard in full
 * holds the confirmation: until the call has worked out the words, a 1 sends or withdraws nothing.
 * Words the call answers with a question back ("How many should remain?", "Which coffee do you
 * mean ...?", "Do you mean ...?") are not worked out yet: the caller may be answering the question
 * with that 1. After the recovery prompt, which follows a failure of the model, and after the line
 * for two questions back in a row, the request itself is read again: the wait is over, a 1 before the
 * end of that reading does not count, and the first 1 after it does. In the wait the first 1 sends
 * nothing: the caller hears that nothing was sent yet, and the request is read again as a new
 * reading. Only a 1 after the end of that reading sends. Apart from that 1, the wait ends only when
 * 7 reads the request again, when the confirmation ends, or when later words are worked out: the
 * caller's answer to the question is such words, and a new request in it replaces the earlier one
 * (EC-CONS-08). After an answer about the bill the request is read again too, and a 1 counts after
 * that. A replay after an interruption leaves the wait as it is. A yes to "Do you mean ...?" answers
 * that question, and never the waiting request.
 *
 * While a confirmation is pending, neither line names a key: the request follows it. After the line for
 * two questions back, which stands for two failed answers, the request has its keys. With nothing
 * pending, both lines and the questions are as they always were.
 *
 * Each call is a staffed call with the real call session and consent gate, the real resolver and a
 * scripted model. A request read back is the removal of the tea or instant coffee from two to one;
 * a withdraw offer is the offer to withdraw the removal of the bread, sent through the keypad menu.
 * Lines heard before the key under test are checked softly, so that a failure of the key's own
 * check is reported beside a failure of the words.
 */

/** How long the model takes to answer a question in the tests of a 1 pressed meanwhile. */
const MODEL_MS = 1_000;

const ONE = 'One.';
const ONE_MOMENT = 'One moment.';
const YES = 'Yes.';
const INSTANT_COFFEE = 'Instant coffee.';
const FILTER_ONE = 'The filter one.';
const INSTANT_ONE = 'The instant one.';
const MAKE_COFFEE_THREE = 'Ask them to make the coffee three.';
const REMOVE_RICE = 'Remove the rice.';

/** The state an approach leads to, as a test's name says it. */
function stateInWords(approach: Approach): string {
  switch (approach) {
    case 'armed':
      return 'armed, heard to the end';
    case 'stopped':
      return 'stopped after three interruptions';
    case 'replay on its way':
      return 'still to be read again';
    case 'readback playing':
      return 'being read again';
  }
}

/** The approaches that bring a request read back to each state before the caller speaks. */
const EACH_STATE = (['armed', 'stopped', 'replay on its way'] as const).map((approach) => ({
  approach,
  state: stateInWords(approach),
}));

/** A staffed call that has just heard a question back or a line, while a confirmation waits. */
interface Asked {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  /** The words of the request's reading: the readback, or the withdraw offer. */
  readonly reading: string;
  /** What the caller heard for the words that got the question or the line. */
  readonly heard: readonly string[];
}

interface OfferAsked extends Asked {
  readonly offer: Offer;
}

/** The total, as the query template words it from the bill now. */
function totalNow(h: ConversationHarness): string {
  return queryAnswer(h.fakes.query.view(), { field: 'total' });
}

/** Fails unless what was heard is the question which coffee, and nothing else. */
function expectWhichCoffee(heard: readonly string[]): void {
  expect(heard, 'one line for the words').toHaveLength(1);
  expect(WHICH_COFFEE, 'the question back, with nothing after it').toContain(heard[0]);
}

/**
 * 7 reads the request again, and a fresh 1 after that reading sends `expected` once: the request
 * read back.
 */
async function expectSevenThenSent(
  h: ConversationHarness,
  reading: string,
  expected: SentRequest,
): Promise<void> {
  expect(await pressed(h, '7', 0), 'what 7 reads').toEqual([reading]);
  await arm(h);
  const mark = h.fakes.calls.length;
  await pressed(h, '1');
  expectSentOnce(h, mark, expected);
}

/** 2 cancels the request read back, and a later 1 sends nothing. */
async function expectTwoCancels(h: ConversationHarness): Promise<void> {
  const mark = h.fakes.calls.length;
  expect(await pressed(h, '2'), 'what 2 says').toEqual([REQUEST_CANCELLED]);
  expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
  await pressed(h, '1');
  expectNothingSent(h, mark, 'what a later 1 sends');
}

/** 7 reads the offer again, and a fresh 1 after that reading withdraws the request once. */
async function expectSevenThenWithdrawn(h: ConversationHarness, offer: Offer): Promise<void> {
  expect(await pressed(h, '7', 0), 'what 7 reads').toEqual([offer.text]);
  await arm(h);
  const mark = h.fakes.calls.length;
  await pressed(h, '1');
  expectWithdrawnOnce(h, mark, offer.request);
}

/** 2 keeps the open request, and a later 1 withdraws nothing. */
async function expectTwoKeeps(h: ConversationHarness, request: Request): Promise<void> {
  const mark = h.fakes.calls.length;
  expect(await pressed(h, '2'), 'what 2 says').toEqual([REQUEST_KEPT]);
  expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
  await pressed(h, '1');
  expectNothingWithdrawn(h, mark, request, 'what a later 1 withdraws');
}

/**
 * Later words complete a new request: its readback replaces the earlier draft, a 1 while it is
 * read sends nothing, and a fresh 1 after it sends the new request once, never the earlier one.
 */
async function expectReplacedThenSent(
  asked: Asked,
  words: string,
  expected: SentRequest,
  named: RegExp,
): Promise<void> {
  const { h } = asked;
  const earlier = pendingOf(h);
  // As on a phone, with the report that the caller begins: a yes answers the question only with it.
  await h.utter(words);
  await h.settle();
  const now = pendingOf(h);
  expect(now.subject.kind, 'the new request is read back').toBe('draft');
  expect(now.subject, 'the earlier draft is replaced').not.toEqual(earlier.subject);
  expect(readingInFlight(h), 'the new readback').toMatch(named);
  const mark = h.fakes.calls.length;
  await pressed(h, '1', 0);
  expectNothingSent(h, mark, 'a 1 while the new readback is read');
  await arm(h);
  await pressed(h, '1');
  expectSentOnce(h, mark, expected);
}

/**
 * A question about the total gets its answer, and then the request again, once. A 1 over that
 * reading sends nothing, and a fresh 1 after it sends `expected` once.
 */
async function expectAnsweredThenSent(asked: Asked, expected: SentRequest): Promise<void> {
  const { h, model, reading } = asked;
  model.answer(TOTAL, theTotal());
  expect(await turn(h, TOTAL), 'the answer, and the request').toEqual([totalNow(h), reading]);
  const mark = h.fakes.calls.length;
  await pressed(h, '1', 0);
  expectNothingSent(h, mark, 'what a 1 over the reading sends');
  await arm(h);
  expectNothingSent(h, mark, 'what that 1 sends later');
  await pressed(h, '1');
  expectSentOnce(h, mark, expected);
}

/** The answer has been given: the offer is being read again, and a fresh 1 after it acts once. */
async function expectReadThenWithdrawn({ h, offer }: OfferAsked): Promise<void> {
  const mark = h.fakes.calls.length;
  await pressed(h, '1', 0);
  expectNothingWithdrawn(h, mark, offer.request, 'what a 1 over the reading withdraws');
  await arm(h);
  expectNothingWithdrawn(h, mark, offer.request, 'what that 1 withdraws later');
  await pressed(h, '1');
  expectWithdrawnOnce(h, mark, offer.request);
}

/**
 * A question about the total gets its answer, and then the offer again, once. A fresh 1 after that
 * reading withdraws the request once.
 */
async function expectAnsweredThenWithdrawn(asked: OfferAsked): Promise<void> {
  const { h, model, reading } = asked;
  model.answer(TOTAL, theTotal());
  expect(await turn(h, TOTAL), 'the answer, and the offer').toEqual([totalNow(h), reading]);
  await expectReadThenWithdrawn(asked);
}

/* ------------------------------------------------------------------------------------------ *
 * "How many should remain?"
 * ------------------------------------------------------------------------------------------ */

/** The tea removal heard to the end on the bill with one coffee, then "How many should remain?". */
async function howManyAsked(): Promise<Asked> {
  const h = await staffedCall({ lines: ONE_COFFEE });
  const model = scriptModel(h);
  const reading = await teaRemovalArmed(h, model);
  model.answer(TAKE_SOME_OFF, ONE_FEWER);
  const heard = await turn(h, TAKE_SOME_OFF);
  expect(heard, 'the question back, with nothing after it').toEqual([HOW_MANY]);
  return { h, model, reading, heard };
}

describe('[T06] after "How many should remain?", a 1 waits for the answer', () => {
  it('[T06] the tea removal heard to the end; "Take some of the coffee off." gets "How many should remain?"; a 1 sends nothing and brings the request for tea again; the first fresh 1 after that reading sends the tea removal once', async () => {
    const { h, reading } = await howManyAsked();
    await expectHeldThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after "How many should remain?", "One." completes a new request: its readback replaces the tea removal, a 1 while it is read sends nothing, and a fresh 1 after it sends instant coffee from two to one, never the tea', async () => {
    const asked = await howManyAsked();
    asked.model.answer(ONE, setTo('instant coffee', 1));
    await expectReplacedThenSent(asked, ONE, COFFEE_TO_ONE, /\binstant coffee\b/i);
  });

  it('[T06] after "How many should remain?", a question about the total is answered from the bill and the request is read again, and a fresh 1 after that reading sends the tea removal once', async () => {
    await expectAnsweredThenSent(await howManyAsked(), TEA_REMOVAL);
  });

  it('[T06] after "How many should remain?", 7 reads the tea removal again, and a fresh 1 after that reading sends it once', async () => {
    const { h, reading } = await howManyAsked();
    await expectSevenThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after "How many should remain?", 2 cancels the tea removal, and a later 1 sends nothing', async () => {
    const { h } = await howManyAsked();
    await expectTwoCancels(h);
  });

  it.each(EACH_STATE)(
    '[T06] with the tea removal $state, "Take some of the coffee off." gets "How many should remain?" as always, and "One moment." then gets the line after two questions back, with no key, and the request again with its keys',
    async ({ approach }) => {
      const h = await staffedCall({ lines: ONE_COFFEE });
      const model = scriptModel(h);
      const reading = await teaRemovalRead(h, model);
      if (approach === 'armed') await arm(h);
      if (approach === 'stopped') await stopReplays(h);
      const wait = approach === 'replay on its way' ? 0 : TURN_MS;
      model.answer(TAKE_SOME_OFF, ONE_FEWER);
      model.answer(ONE_MOMENT, setTo('instant coffee', 1));

      expect(await turn(h, TAKE_SOME_OFF, wait), 'the question back').toEqual([HOW_MANY]);
      expectKeypadThenReading(await turn(h, ONE_MOMENT, wait), reading);
      expect(stageOf(pendingOf(h)), 'the request is being read again').toBe('reading');
    },
  );

  it('[T06] with the offer to withdraw the bread request heard to the end, "Take some of the coffee off." asks no question: the open-request line comes, then the offer again, and a fresh 1 after that reading withdraws the request once', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    const offer = await breadOfferArmed(h);
    model.answer(TAKE_SOME_OFF, ONE_FEWER);

    const heard = await turn(h, TAKE_SOME_OFF);
    expect(heard, 'the open-request line, and the offer').toEqual([REQUEST_OPEN, offer.text]);
    expect(pendingOf(h).state, 'the offer is being read again').toBe('reading');
    await expectReadThenWithdrawn({ h, model, reading: offer.text, heard, offer });
  });
});

/* ------------------------------------------------------------------------------------------ *
 * "Do you mean ...?"
 * ------------------------------------------------------------------------------------------ */

/** The tea removal heard to the end on the bill with one coffee, then "Do you mean ...?". */
async function doYouMeanAsked(): Promise<Asked> {
  const h = await staffedCall({ lines: ONE_COFFEE });
  const model = scriptModel(h);
  const reading = await teaRemovalArmed(h, model);
  model.answer(REMOVE_THE_COFFEE, CLARIFY);
  const heard = await turn(h, REMOVE_THE_COFFEE);
  expect(heard, 'the question back, with nothing after it').toEqual([DO_YOU_MEAN_COFFEE]);
  return { h, model, reading, heard };
}

describe('[T06] after "Do you mean ...?", a 1 waits for the answer', () => {
  it('[T06] the tea removal heard to the end; "Remove the coffee." gets "Do you mean instant coffee?"; a 1 sends nothing and brings the request for tea again; the first fresh 1 after that reading sends the tea removal once', async () => {
    const { h, reading } = await doYouMeanAsked();
    await expectHeldThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after "Do you mean instant coffee?", "Instant coffee." completes a new request: its readback replaces the tea removal, and a fresh 1 after it sends the removal of instant coffee, never the tea', async () => {
    const asked = await doYouMeanAsked();
    asked.model.answer(INSTANT_COFFEE, removal('instant coffee'));
    await expectReplacedThenSent(asked, INSTANT_COFFEE, COFFEE_REMOVAL, /\binstant coffee\b/i);
  });

  it('[T06] after "Do you mean instant coffee?", "Yes." completes a new request: its readback replaces the tea removal, and a fresh 1 after it sends the removal of instant coffee, never the tea', async () => {
    const asked = await doYouMeanAsked();
    asked.model.answer(YES, removal('instant coffee'));
    await expectReplacedThenSent(asked, YES, COFFEE_REMOVAL, /\binstant coffee\b/i);
  });

  it('[T06] after "Do you mean instant coffee?", a question about the total is answered and the request is read again, and a fresh 1 after that reading sends the tea removal once', async () => {
    await expectAnsweredThenSent(await doYouMeanAsked(), TEA_REMOVAL);
  });

  it('[T06] after "Do you mean instant coffee?", 7 reads the tea removal again, and a fresh 1 after that reading sends it once', async () => {
    const { h, reading } = await doYouMeanAsked();
    await expectSevenThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after "Do you mean instant coffee?", 2 cancels the tea removal, and a later 1 sends nothing', async () => {
    const { h } = await doYouMeanAsked();
    await expectTwoCancels(h);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * "Which ... do you mean?" for a request read back
 * ------------------------------------------------------------------------------------------ */

/** The tea removal heard to the end on the bill with both coffees, then "Remove coffee.". */
async function whichCoffeeAsked(): Promise<Asked> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const reading = await teaRemovalArmed(h, model);
  model.answer(REMOVE_COFFEE, removal('instant coffee'));
  const heard = await turn(h, REMOVE_COFFEE);
  expectWhichCoffee(heard);
  return { h, model, reading, heard };
}

describe('[T06] after "Which coffee do you mean ...?" while a request read back waits, a 1 waits for the answer', () => {
  it('[T06] the tea removal heard to the end; "Remove coffee." with both coffees on the bill gets the question which coffee; a 1 sends nothing and brings the request for tea again; the first fresh 1 after that reading sends the tea removal once', async () => {
    const { h, reading } = await whichCoffeeAsked();
    await expectHeldThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after the question which coffee, "The filter one." completes a new request: its readback replaces the tea removal, and a fresh 1 after it sends the removal of filter coffee, never the tea', async () => {
    const asked = await whichCoffeeAsked();
    asked.model.answer(FILTER_ONE, removal('filter coffee'));
    await expectReplacedThenSent(asked, FILTER_ONE, FILTER_COFFEE_REMOVAL, /\bfilter coffee\b/i);
  });

  it('[T06] after the question which coffee, a question about the total is answered and the request is read again, and a fresh 1 after that reading sends the tea removal once', async () => {
    await expectAnsweredThenSent(await whichCoffeeAsked(), TEA_REMOVAL);
  });

  it('[T06] after the question which coffee, 7 reads the tea removal again, and a fresh 1 after that reading sends it once', async () => {
    const { h, reading } = await whichCoffeeAsked();
    await expectSevenThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] after the question which coffee, 2 cancels the tea removal, and a later 1 sends nothing', async () => {
    const { h } = await whichCoffeeAsked();
    await expectTwoCancels(h);
  });

  it.each(EACH_STATE)(
    '[T06] with the tea removal $state, "Remove coffee." gets the question which coffee as always, and "The coffee." then gets the line after two questions back, with no key, and the request again with its keys',
    async ({ approach }) => {
      const h = await staffedCall({ lines: TWO_COFFEES });
      const model = scriptModel(h);
      const reading = await teaRemovalRead(h, model);
      if (approach === 'armed') await arm(h);
      if (approach === 'stopped') await stopReplays(h);
      const wait = approach === 'replay on its way' ? 0 : TURN_MS;
      model.answer(REMOVE_COFFEE, removal('instant coffee'));
      model.answer(THE_COFFEE, CLARIFY);

      expectWhichCoffee(await turn(h, REMOVE_COFFEE, wait));
      expectKeypadThenReading(await turn(h, THE_COFFEE, wait), reading);
      expect(stageOf(pendingOf(h)), 'the request is being read again').toBe('reading');
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * "Which ... do you mean?" for a withdraw offer
 * ------------------------------------------------------------------------------------------ */

/** The offer to withdraw the bread request heard to the end, then "How much is the coffee?". */
async function offerWhichCoffeeAsked(): Promise<OfferAsked> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const offer = await breadOfferArmed(h);
  model.answer(COFFEE_PRICE, priceOf('instant coffee'));
  const heard = await turn(h, COFFEE_PRICE);
  expectWhichCoffee(heard);
  return { h, model, reading: offer.text, heard, offer };
}

describe('[T06] after "Which coffee do you mean ...?" while a withdraw offer waits, a 1 waits for the answer', () => {
  it('[T06] the offer to withdraw the bread request heard to the end; "How much is the coffee?" gets the question which coffee; a 1 withdraws nothing and brings the offer again; the first fresh 1 after that reading withdraws the request once', async () => {
    const { h, offer } = await offerWhichCoffeeAsked();
    await expectHeldThenWithdrawn(h, offer);
  });

  it('[T06] after the question which coffee, "The instant one." is answered with the price from the bill and the offer is read again, and a fresh 1 after that reading withdraws the request once', async () => {
    const asked = await offerWhichCoffeeAsked();
    const { h, model, reading } = asked;
    model.answer(INSTANT_ONE, priceOf('instant coffee'));
    expect(await turn(h, INSTANT_ONE), 'the answer, and the offer').toEqual([
      queryAnswer(h.fakes.query.view(), {
        field: 'linePrice',
        lineId: lineOf(h, 'COF-I').lineId,
      }),
      reading,
    ]);
    await expectReadThenWithdrawn(asked);
  });

  it('[T06] after the question which coffee, 7 reads the offer again, and a fresh 1 after that reading withdraws the request once', async () => {
    const { h, offer } = await offerWhichCoffeeAsked();
    await expectSevenThenWithdrawn(h, offer);
  });

  it('[T06] after the question which coffee, 2 keeps the request, and a later 1 withdraws nothing', async () => {
    const { h, offer } = await offerWhichCoffeeAsked();
    await expectTwoKeeps(h, offer.request);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The recovery prompt after a failure of the model
 * ------------------------------------------------------------------------------------------ */

/** Instant coffee from two to one heard to the end, then words the model fails on. */
async function coffeeRecovered(how: Failure): Promise<Asked> {
  const h = await staffedCall({ lines: ONE_COFFEE });
  const model = scriptModel(h);
  const reading = await coffeeDraftArmed(h, model);
  model.answer(MAKE_IT_THREE, modelFails(h, how));
  const heard = await turn(h, MAKE_IT_THREE);
  expectRecoveryThenReading(heard, reading);
  return { h, model, reading, heard };
}

describe('[T06] after the recovery prompt while a request read back waits, the request is read again', () => {
  it.each(FAILURES)(
    `[T06] instant coffee from two to one heard to the end; "Actually, make it three." and the model %s: the caller hears "Sorry, I didn't catch that." and the request again; a 1 while it is read sends nothing, then or later; a fresh 1 after it sends coffee two to one once`,
    async (how) => {
      const { h } = await coffeeRecovered(how);
      const mark = h.fakes.calls.length;
      await pressed(h, '1', 0);
      expectNothingSent(h, mark, 'what a 1 over the new reading sends');
      await arm(h);
      expectNothingSent(h, mark, 'what that 1 sends later');
      await pressed(h, '1');
      expectSentOnce(h, mark, COFFEE_TO_ONE);
    },
  );

  it('[T06] after the recovery prompt, "Ask them to make the coffee three." completes a new request: its readback replaces the earlier one, and a fresh 1 after it sends instant coffee from two to three, never two to one', async () => {
    const asked = await coffeeRecovered('is unavailable');
    asked.model.answer(MAKE_COFFEE_THREE, setTo('instant coffee', 3));
    await expectReplacedThenSent(asked, MAKE_COFFEE_THREE, COFFEE_TO_THREE, /\bthree\b/i);
  });

  it('[T06] after the recovery prompt and the new reading, a question about the total is answered and the request is read again, and a fresh 1 after that reading sends coffee two to one once', async () => {
    const asked = await coffeeRecovered('is unavailable');
    await arm(asked.h);
    await expectAnsweredThenSent(asked, COFFEE_TO_ONE);
  });

  it('[T06] after the recovery prompt and the new reading, 7 reads the coffee request again, and a fresh 1 after that reading sends it once', async () => {
    const { h, reading } = await coffeeRecovered('is unavailable');
    await arm(h);
    await expectSevenThenSent(h, reading, COFFEE_TO_ONE);
  });

  it('[T06] after the recovery prompt, 2 cancels the coffee request, and a later 1 sends nothing', async () => {
    const { h } = await coffeeRecovered('is unavailable');
    await expectTwoCancels(h);
  });
});

/** The offer to withdraw the bread request heard to the end, then words the model fails on. */
async function offerRecovered(how: Failure): Promise<OfferAsked> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const offer = await breadOfferArmed(h);
  model.answer(LEAVE_IT, modelFails(h, how));
  const heard = await turn(h, LEAVE_IT);
  expectRecoveryThenReading(heard, offer.text);
  return { h, model, reading: offer.text, heard, offer };
}

describe('[T06] after the recovery prompt while a withdraw offer waits, the offer is read again', () => {
  it.each(FAILURES)(
    `[T06] the offer to withdraw the bread request heard to the end; "Wait, leave it." and the model %s: the caller hears "Sorry, I didn't catch that." and the offer again; a 1 while it is read withdraws nothing, then or later; a fresh 1 after it withdraws the request once`,
    async (how) => {
      const { h, offer } = await offerRecovered(how);
      const mark = h.fakes.calls.length;
      await pressed(h, '1', 0);
      expectNothingWithdrawn(h, mark, offer.request, 'what a 1 over the new reading withdraws');
      await arm(h);
      expectNothingWithdrawn(h, mark, offer.request, 'what that 1 withdraws later');
      await pressed(h, '1');
      expectWithdrawnOnce(h, mark, offer.request);
    },
  );

  it('[T06] after the recovery prompt and the new reading, a question about the total is answered and the offer is read again, and a fresh 1 after that reading withdraws the request once', async () => {
    const asked = await offerRecovered('is unavailable');
    await arm(asked.h);
    await expectAnsweredThenWithdrawn(asked);
  });

  it('[T06] after the recovery prompt and the new reading, 7 reads the offer again, and a fresh 1 after that reading withdraws the request once', async () => {
    const { h, offer } = await offerRecovered('is unavailable');
    await arm(h);
    await expectSevenThenWithdrawn(h, offer);
  });

  it('[T06] after the recovery prompt, 2 keeps the request, and a later 1 withdraws nothing', async () => {
    const { h, offer } = await offerRecovered('is unavailable');
    await expectTwoKeeps(h, offer.request);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The line after two questions back
 * ------------------------------------------------------------------------------------------ */

/**
 * Two questions back in a row on the bill with both coffees: "How much is the coffee?" gets the
 * question which coffee, and "The coffee." then gets the line that offers the keypad.
 */
async function twoQuestionsBack(h: ConversationHarness, model: CallModel): Promise<string[]> {
  model.answer(COFFEE_PRICE, priceOf('instant coffee'));
  model.answer(THE_COFFEE, CLARIFY);
  expectWhichCoffee(await turn(h, COFFEE_PRICE));
  return turn(h, THE_COFFEE);
}

/** The tea removal heard to the end, then two questions back. */
async function teaKeypadLine(): Promise<Asked> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const reading = await teaRemovalArmed(h, model);
  const heard = await twoQuestionsBack(h, model);
  expectKeypadThenReading(heard, reading);
  return { h, model, reading, heard };
}

describe('[T06] after the line after two questions back while a request read back waits, the request is read again', () => {
  it('[T06] the tea removal heard to the end; after two questions back the caller hears that the keypad can be used, with no key, and the request again with its keys; a 1 while it is read sends nothing, then or later; the first fresh 1 after it sends the tea removal once', async () => {
    const { h } = await teaKeypadLine();
    const mark = h.fakes.calls.length;
    await pressed(h, '1', 0);
    expectNothingSent(h, mark, 'what a 1 over the new reading sends');
    await arm(h);
    expectNothingSent(h, mark, 'what that 1 sends later');
    await pressed(h, '1');
    expectSentOnce(h, mark, TEA_REMOVAL);
  });

  it('[T06] after the line after two questions back, "Remove the rice." is a new request: its readback replaces the tea removal, and a fresh 1 after it sends the removal of rice, never the tea', async () => {
    const asked = await teaKeypadLine();
    asked.model.answer(REMOVE_RICE, removal('rice'));
    await expectReplacedThenSent(asked, REMOVE_RICE, RICE_REMOVAL, /\brice\b/i);
  });

  it('[T06] after the line after two questions back and the new reading, a question about the total is answered and the request is read again, and a fresh 1 after that reading sends the tea removal once', async () => {
    const asked = await teaKeypadLine();
    await arm(asked.h);
    await expectAnsweredThenSent(asked, TEA_REMOVAL);
  });

  it('[T06] after the line after two questions back and the new reading, 7 reads the tea removal again, and a fresh 1 after that reading sends it once', async () => {
    const { h, reading } = await teaKeypadLine();
    await arm(h);
    await expectSevenThenSent(h, withKeys(reading), TEA_REMOVAL);
  });

  it('[T06] after the line after two questions back, 2 cancels the tea removal, and a later 1 sends nothing', async () => {
    const { h } = await teaKeypadLine();
    await expectTwoCancels(h);
  });
});

/** The offer to withdraw the bread request heard to the end, then two questions back. */
async function offerKeypadLine(): Promise<OfferAsked> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const offer = await breadOfferArmed(h);
  const heard = await twoQuestionsBack(h, model);
  expectKeypadThenReading(heard, offer.text);
  return { h, model, reading: offer.text, heard, offer };
}

describe('[T06] after the line after two questions back while a withdraw offer waits, the offer is read again', () => {
  it('[T06] the offer to withdraw the bread request heard to the end; after two questions back the caller hears that the keypad can be used, with no key, and the offer again with its keys; a 1 while it is read withdraws nothing, then or later; the first fresh 1 after it withdraws the request once', async () => {
    const { h, offer } = await offerKeypadLine();
    const mark = h.fakes.calls.length;
    await pressed(h, '1', 0);
    expectNothingWithdrawn(h, mark, offer.request, 'what a 1 over the new reading withdraws');
    await arm(h);
    expectNothingWithdrawn(h, mark, offer.request, 'what that 1 withdraws later');
    await pressed(h, '1');
    expectWithdrawnOnce(h, mark, offer.request);
  });

  it('[T06] after the line after two questions back and the new reading, a question about the total is answered and the offer is read again, and a fresh 1 after that reading withdraws the request once', async () => {
    const asked = await offerKeypadLine();
    await arm(asked.h);
    await expectAnsweredThenWithdrawn(asked);
  });

  it('[T06] after the line after two questions back and the new reading, 7 reads the offer again, and a fresh 1 after that reading withdraws the request once', async () => {
    const { h, offer } = await offerKeypadLine();
    await arm(h);
    await expectSevenThenWithdrawn(h, { ...offer, text: withKeys(offer.text) });
  });

  it('[T06] after the line after two questions back, 2 keeps the request, and a later 1 withdraws nothing', async () => {
    const { h, offer } = await offerKeypadLine();
    await expectTwoKeeps(h, offer.request);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Both lines, in each state of the waiting confirmation
 * ------------------------------------------------------------------------------------------ */

const LINES: readonly Line[] = ['recovery prompt', 'keypad line'];
const SUBJECTS: readonly Subject[] = ['draft', 'offer'];
const APPROACHES: readonly Approach[] = [
  'armed',
  'stopped',
  'replay on its way',
  'readback playing',
];

/** What waits, and what the keys do to it, as a test's name says them. */
interface SubjectWords {
  readonly subject: Subject;
  readonly waits: string;
  /** What a fresh 1 does to it. */
  readonly once: string;
  /** What a 1 that does not count does to it. */
  readonly nothing: string;
  /** What 2 does to it. */
  readonly two: string;
}

function wordsFor(subject: Subject): SubjectWords {
  return subject === 'draft'
    ? {
        subject,
        waits: 'a request read back',
        once: 'sends it once',
        nothing: 'sends nothing',
        two: 'cancels it',
      }
    : {
        subject,
        waits: 'a withdraw offer',
        once: 'withdraws the request once',
        nothing: 'withdraws nothing',
        two: 'keeps the open request',
      };
}

interface LineCase extends SubjectWords {
  readonly line: Line;
  readonly approach: Approach;
  readonly state: string;
  /** The keys that must do nothing in this state, as a test's name says them. */
  readonly idle: string;
}

function lineCases(approaches: readonly Approach[]): LineCase[] {
  return LINES.flatMap((line) =>
    SUBJECTS.flatMap((subject) =>
      approaches.map((approach) => ({
        ...wordsFor(subject),
        line,
        approach,
        state: stateInWords(approach),
        idle: approach === 'stopped' ? '0 does nothing' : '0 and the hash key do nothing',
      })),
    ),
  );
}

/** The open request of an offer scene; fails the test for a request read back. */
function offeredRequest(scene: LineScene): Request {
  if (scene.request === null) throw new Error('The scene has no withdraw offer.');
  return scene.request;
}

/** Fails unless the scene's request was sent or withdrawn once since `mark`. */
function expectActedOnce(scene: LineScene, mark: number): void {
  if (scene.subject === 'draft') expectSentOnce(scene.h, mark, TEA_REMOVAL);
  else expectWithdrawnOnce(scene.h, mark, offeredRequest(scene));
}

/** The line the caller hears when 2 answers the confirmation. */
function answeredByTwo(subject: Subject): string {
  return subject === 'draft' ? REQUEST_CANCELLED : REQUEST_KEPT;
}

/** Fails unless what was heard is the line of the scene, and then the question, once. */
function expectLineThenReading(line: Line, heard: readonly string[], reading: string): void {
  if (line === 'recovery prompt') expectRecoveryThenReading(heard, reading);
  else expectKeypadThenReading(heard, reading);
}

describe('[T06] while a confirmation waits, in any state, the recovery prompt and the line after two questions back name no key, and the question is read again', () => {
  it.each(lineCases(APPROACHES))(
    '[T06] the $line, said while $waits is $state: no key, then the question once, with its keys only after two questions back',
    async ({ line, subject, approach }) => {
      const scene = await lineScene(line, subject, approach);
      const heard = [...scene.heard];
      if (approach === 'readback playing') {
        expect(heard.shift(), 'the reading that played before the line').toBe(scene.reading);
      }
      expectLineThenReading(line, heard, scene.reading);
    },
  );

  it.each(lineCases(['armed', 'stopped']))(
    '[T06] the $line, said while $waits is $state: 7 reads it again, and a fresh 1 after that reading $once',
    async ({ line, subject, approach }) => {
      const scene = await lineScene(line, subject, approach);
      const { h } = scene;
      // The question is being read again: it is heard to its end first.
      await arm(h);
      const again = line === 'keypad line' ? withKeys(scene.reading) : scene.reading;
      expect(await pressed(h, '7', 0), 'what 7 reads').toEqual([again]);
      await arm(h);
      const mark = h.fakes.calls.length;
      await pressed(h, '1');
      expectActedOnce(scene, mark);
    },
  );

  it.each(lineCases(['armed', 'stopped']))(
    '[T06] the $line, said while $waits is $state: 2 $two, and a later 1 $nothing',
    async ({ line, subject, approach }) => {
      const scene = await lineScene(line, subject, approach);
      const { h } = scene;
      const mark = h.fakes.calls.length;
      expect(await pressed(h, '2'), 'what 2 says').toEqual([answeredByTwo(subject)]);
      expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
      await pressed(h, '1');
      if (subject === 'draft') expectNothingSent(h, mark, 'what a later 1 sends');
      else expectNothingWithdrawn(h, mark, offeredRequest(scene), 'what a later 1 withdraws');
    },
  );

  it.each(SUBJECTS.map(wordsFor))(
    '[T06] with neither line said, while $waits is stopped after three interruptions: the hash key ends it as 2 does, $nothing, and opens the keypad menu',
    async ({ subject }) => {
      const h = await staffedCall({ lines: TWO_COFFEES });
      const model = scriptModel(h);
      const offer = subject === 'offer' ? await breadOfferRead(h) : null;
      if (offer === null) await teaRemovalRead(h, model);
      await stopReplays(h);
      const mark = h.fakes.calls.length;
      const heard = await pressed(h, '#');
      expect(heard[0], 'what the hash key says first').toBe(answeredByTwo(subject));
      expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
      expect(h.inputMode(), 'the keypad menu is open').toBe('menu');
      if (offer === null) expectNothingSent(h, mark, 'what the hash key sends');
      else expectNothingWithdrawn(h, mark, offer.request, 'what the hash key withdraws');
    },
  );

  // The question is being read again after the line, also when the replays had stopped before it.
  it.each(
    lineCases(['armed', 'stopped', 'replay on its way']).filter((c) => c.line === 'keypad line'),
  )(
    '[T06] the $line, said while $waits is $state: the hash key does nothing until 2 has answered it, and then opens the keypad menu',
    async ({ subject, approach }) => {
      const scene = await lineScene('keypad line', subject, approach);
      const { h } = scene;
      const before = pendingOf(h);
      h.freshCalls();
      h.press('#');
      await h.settle();
      expect(h.freshCalls(), 'where the hash key went').toEqual(['draft.gateKey']);
      expect(pendingOf(h).id, 'the confirmation still waits').toBe(before.id);
      expect(h.inputMode(), 'no menu opens').toBe('conversation');

      expect(await pressed(h, '2'), 'what 2 says').toEqual([answeredByTwo(subject)]);
      h.press('#');
      await h.settle();
      expect(h.inputMode(), 'the keypad menu is open').toBe('menu');
    },
  );

  it.each(lineCases(['armed', 'stopped', 'replay on its way']))(
    '[T06] the $line, said while $waits is $state: $idle',
    async ({ line, subject, approach }) => {
      const scene = await lineScene(line, subject, approach);
      const { h } = scene;
      const before = pendingOf(h);
      const mark = h.fakes.calls.length;
      h.fresh();
      h.freshCalls();
      for (const key of approach === 'stopped' ? ['0'] : ['0', '#']) {
        h.press(key);
        await h.settle();
        expect(h.freshCalls(), `where ${key} went`).toEqual(['draft.gateKey']);
        const now = pendingOf(h);
        expect({ id: now.id, state: now.state }, `the confirmation after ${key}`).toEqual({
          id: before.id,
          state: before.state,
        });
        expect(h.inputMode(), `no menu opens for ${key}`).toBe('conversation');
      }
      await h.settle(h.config.timing.coalesceMs);
      expect(callsSince(h, mark), 'what the keys sent, withdrew or drafted').toEqual([]);
      const said = h.fresh();
      if (before.state === 'armed') expect(said, 'what the keys said').toEqual([]);
      for (const text of said) expect(text, 'what the keys said').toMatch(/\bdid not count\b/);
    },
  );

  it.each(lineCases(['replay on its way']))(
    '[T06] the $line, said while $waits is $state: the question comes with the line and not once more by itself, the first fresh 1 after it $once, and the hash key then opens the keypad menu',
    async ({ line, subject }) => {
      const scene = await lineScene(line, subject, 'replay on its way');
      const { h } = scene;
      expectLineThenReading(line, scene.heard, scene.reading);
      const mark = h.fakes.calls.length;
      await h.settle(HOLD_WAIT_MS);
      expect(h.fresh(), 'a second reading for the same words').toEqual([]);
      await arm(h);
      await pressed(h, '1');
      expectActedOnce(scene, mark);
      h.press('#');
      await h.settle();
      expect(h.inputMode(), 'the keypad menu is open').toBe('menu');
    },
  );

  it.each(lineCases(['replay on its way']))(
    '[T06] the $line, said while $waits is $state: a 1 before the reading has played $nothing and is not answered as held, and the first fresh 1 after the reading $once',
    async ({ line, subject }) => {
      const scene = await lineScene(line, subject, 'replay on its way');
      const { h } = scene;
      const mark = h.fakes.calls.length;
      h.press('1');
      await h.settle(h.config.timing.coalesceMs);
      expect(callsSince(h, mark), 'what the early 1 sent or withdrew').toEqual([]);
      const told = h.fresh();
      for (const text of told) {
        expect(text, 'what the early 1 says').toMatch(/\bdid not count\b/);
        expect(text, 'what the early 1 says').not.toBe(NOT_COUNTED[subject]);
        expect(text, 'no second reading for it').not.toContain(scene.reading);
      }
      await arm(h);
      expect(callsSince(h, mark), 'what the early 1 did later').toEqual([]);
      await pressed(h, '1');
      expectActedOnce(scene, mark);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * With no confirmation pending
 * ------------------------------------------------------------------------------------------ */

describe('[T06] with no confirmation pending, the questions and both lines are as they always were', () => {
  it('[T06] nothing pending: "Take some of the coffee off." gets exactly "How many should remain?"', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    model.answer(TAKE_SOME_OFF, ONE_FEWER);
    expect(await turn(h, TAKE_SOME_OFF)).toEqual([HOW_MANY]);
  });

  it('[T06] nothing pending: "Remove coffee." with both coffees on the bill gets exactly the question which coffee', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    model.answer(REMOVE_COFFEE, removal('instant coffee'));
    expectWhichCoffee(await turn(h, REMOVE_COFFEE));
  });

  it('[T06] nothing pending: "How much is the coffee?" with both coffees on the bill gets exactly the question which coffee', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    model.answer(COFFEE_PRICE, priceOf('instant coffee'));
    expectWhichCoffee(await turn(h, COFFEE_PRICE));
  });

  it('[T06] nothing pending: "Remove the coffee." gets exactly "Do you mean instant coffee?"', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    model.answer(REMOVE_THE_COFFEE, CLARIFY);
    expect(await turn(h, REMOVE_THE_COFFEE)).toEqual([DO_YOU_MEAN_COFFEE]);
  });

  it.each(FAILURES)(
    '[T06] nothing pending: when the model %s, the recovery prompt asks to say it again and names no key, and the second one in a row gives the keypad options',
    async (how) => {
      const h = await staffedCall({ lines: ONE_COFFEE });
      const model = scriptModel(h);
      model.answer(MAKE_IT_THREE, modelFails(h, how));
      if (how === 'times out') {
        // 1.5 seconds without an answer, and "One moment." is said once. The prompt comes at the limit.
        const bound = 1_500;
        const limit = h.config.timing.modelTimeoutMs;
        expect(await turn(h, MAKE_IT_THREE, bound - 1), 'just before the bound').toEqual([]);
        await h.settle(1);
        expect(h.fresh(), 'at the bound').toEqual(['One moment.']);
        await h.settle(limit - bound - 1);
        expect(h.fresh(), 'just before the time limit').toEqual([]);
        await h.settle(1);
        expect(h.fresh(), 'at the time limit').toEqual([RECOVERY_WITH_NOTHING_PENDING]);
        await h.settle(TURN_MS);
        expect(h.fresh(), 'after it').toEqual([]);
        expect(await turn(h, MAKE_IT_THREE), 'the second in a row').toEqual([
          'One moment.',
          RECOVERY_SECOND_IN_A_ROW,
        ]);
        return;
      }
      expect(await turn(h, MAKE_IT_THREE)).toEqual([RECOVERY_WITH_NOTHING_PENDING]);
      expect(await turn(h, MAKE_IT_THREE), 'the second in a row').toEqual([
        RECOVERY_SECOND_IN_A_ROW,
      ]);
    },
  );

  it('[T06] nothing pending: after the question which coffee, "The coffee." gets exactly the line after two questions back as before', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    expect(await twoQuestionsBack(h, model)).toEqual([KEYPAD_WITH_NOTHING_PENDING]);
  });

  it('[T06] nothing pending: after "How many should remain?", "One moment." gets exactly the line after two questions back as before', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    model.answer(TAKE_SOME_OFF, ONE_FEWER);
    model.answer(ONE_MOMENT, setTo('instant coffee', 1));
    expect(await turn(h, TAKE_SOME_OFF)).toEqual([HOW_MANY]);
    expect(await turn(h, ONE_MOMENT)).toEqual([KEYPAD_WITH_NOTHING_PENDING]);
  });

  it('[T06] a request open and no offer to withdraw it waiting: the recovery prompt asks to say it again, and the line after two questions back is exactly as before', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    await breadRequestOpen(h);
    expect(h.callSession.gate.pending(), 'a confirmation').toBeNull();
    model.answer(LEAVE_IT, modelFails(h, 'is unavailable'));
    expect(await turn(h, LEAVE_IT)).toEqual([RECOVERY_WITH_NOTHING_PENDING]);
    expect(await twoQuestionsBack(h, model)).toEqual([KEYPAD_WITH_NOTHING_PENDING]);
  });

  it('[T06] once 2 has cancelled the request read back, the recovery prompt is that of a first failure', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    expect(await pressed(h, '2'), 'what 2 says').toEqual([REQUEST_CANCELLED]);
    model.answer(MAKE_IT_THREE, modelFails(h, 'is unavailable'));
    expect(await turn(h, MAKE_IT_THREE)).toEqual([RECOVERY_WITH_NOTHING_PENDING]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Every held 1
 * ------------------------------------------------------------------------------------------ */

/** Asks about the total, and leaves the question with the model, which answers in a second. */
async function totalAskedNotAnswered(h: ConversationHarness, model: CallModel): Promise<void> {
  model.answer(TOTAL, theTotal(MODEL_MS));
  h.fresh();
  h.speak(TOTAL);
  await h.settle();
  expect(model.contexts.at(-1)?.utterance, 'the question is with the model').toBe(TOTAL);
  expect(h.fresh(), 'what the caller has heard so far').toEqual([]);
}

describe('[T06] every 1 the call holds, after any words, brings the waiting request again', () => {
  it('[T06] the tea removal heard to the end; a question about the total, and a 1 before the model has answered: nothing is sent and the caller hears the request for tea again; the first fresh 1 after that reading sends the tea removal once', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    const reading = await teaRemovalArmed(h, model);
    await totalAskedNotAnswered(h, model);
    await expectHeldThenSent(h, reading, TEA_REMOVAL);
  });

  it('[T06] instant coffee from two to one heard to the end; a question about the total, and a 1 before the model has answered: nothing is sent and the caller hears the request for instant coffee again; the first fresh 1 after that reading sends it once', async () => {
    const h = await staffedCall({ lines: ONE_COFFEE });
    const model = scriptModel(h);
    const reading = await coffeeDraftArmed(h, model);
    await totalAskedNotAnswered(h, model);
    await expectHeldThenSent(h, reading, COFFEE_TO_ONE);
  });

  it('[T06] the offer to withdraw the bread request heard to the end; a question about the total, and a 1 before the model has answered: nothing is withdrawn and the caller hears the offer again; the first fresh 1 after that reading withdraws the request once', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    const offer = await breadOfferArmed(h);
    await totalAskedNotAnswered(h, model);
    await expectHeldThenWithdrawn(h, offer);
  });
});
