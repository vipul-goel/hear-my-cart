import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import {
  TURN_MS,
  callsSince,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';
import {
  CLARIFY,
  TWO_COFFEES,
  arm,
  breadOfferArmed,
  breadRequestOpen,
  expectHeldThenWithdrawn,
  expectNothingWithdrawn,
  expectWithdrawnOnce,
  pendingOf,
  pressed,
  removal,
} from './question-back-support.js';

/*
 * While a request is open, a new change request is not drafted, and a question is still answered
 * (docs/FEATURES.md, F05: its behaviour, acceptance criterion 17, and the open states of section
 * 7.4; docs/EDGE_CASES.md, EC-INT-21).
 *
 * When the model itself asks for a clarification while a request is open, the call says that a
 * request is already open in place of its question "Which coffee do you mean ...?" only when the
 * caller's words ask for a change or a check, in whatever words ("Remove coffee.", "Remove the
 * coffee I was tracking.", "Take a look at the coffee."): only such words are a new request there.
 * Other words keep their question back, whatever verbs they use: a question, or a verb of a change
 * said in another sense ("Add up the coffees.", "Set a reminder for the coffee."). No answer to
 * such a question drafts a change. While the
 * offer to withdraw the open request waits for its answer, the question is still asked, with nothing
 * after it, and a 1 pressed after it is held as after any question back (docs/TRD.md, section 9.4;
 * docs/TEST_PLAN.md, T06): it withdraws nothing, the caller hears that the request was not withdrawn
 * yet and the offer again, and the first fresh 1 after that reading withdraws the request once. With
 * no request open, every question back is asked as before.
 *
 * Each call is a staffed call with the real call session and consent gate, the real resolver and a
 * scripted model, on a bill with both coffees. The open request is a removal of the bread, sent
 * through the keypad menu, so no words about coffee are about the open request itself.
 */

/** The question which coffee is meant, word for word: the coffees in the order of the bill. */
const WHICH_COFFEE = 'Which coffee do you mean: instant coffee or filter coffee?';

/** The line when a new change is asked for by voice while a request is open, word for word. */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';

/** The recovery prompt with nothing waiting for a key. */
const RECOVERY = "Sorry, I didn't catch that. Please say it again.";

/** The line for words that ask for nothing to be done, when the model takes them for a request. */
const NOT_A_REQUEST = 'I did not take that as a request. Nothing was sent.';

/** How the readback of the removal of the instant coffee begins. */
const INSTANT_COFFEE_READBACK = /^Instant coffee, 200 g packet\. .*Ask the cashier to remove this/;

/* Words that use a verb of a change in another sense, and ask for no change. */
const ADD_UP = 'Add up the coffees.';
const SET_A_REMINDER = 'Set a reminder for the coffee.';
const MAKE_A_NOTE = 'Make a note of the coffee.';
const PUT_TOGETHER = 'Put the coffees together.';

/** A question about the bill. */
const COFFEE_PRICE = 'How much is the coffee?';

/* Words that ask for a change or a check: a new request, with something still to ask. */
const REMOVE_COFFEE = 'Remove coffee.';
const TAKE_SOME_OFF = 'Take some of the coffee off.';
const TAKE_A_LOOK = 'Take a look at the coffee.';
/** The same with more words after it, which change nothing of what is asked for. */
const TRACKED = 'Remove the coffee I was tracking.';

/** Words that ask for no change and get their question back while a request is open. */
const ASKED_WHILE_OPEN: readonly string[] = [
  ADD_UP,
  SET_A_REMINDER,
  COFFEE_PRICE,
  MAKE_A_NOTE,
  PUT_TOGETHER,
];

/** Words of a new request, which get the open-request line in place of the question. */
const NEW_REQUESTS: readonly string[] = [REMOVE_COFFEE, TAKE_SOME_OFF, TAKE_A_LOOK, TRACKED];

/** Every set of words these tests speak before an answer. */
const EVERY_SAYING: readonly string[] = [...ASKED_WHILE_OPEN, ...NEW_REQUESTS];

/** Two open states of the request (docs/FEATURES.md, section 7.4): as sent, and on the screen. */
const OPEN_STATES = ['QUEUED', 'DELIVERED'] as const;
type OpenState = (typeof OPEN_STATES)[number];

/** Answers to the question which coffee, each with the removal a model may reply to it. */
const ANSWERS: readonly { readonly answer: string; readonly reply: ModelReply }[] = [
  { answer: 'The instant one.', reply: removal('instant coffee') },
  { answer: 'The filter one.', reply: removal('filter coffee') },
];

/** A staffed call with the bread request open, and what the test scripts the model with. */
interface Scene {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  /** The open request: the removal of the bread. */
  readonly request: Request;
}

/** The same, with the offer to withdraw that request heard to the end. */
interface OfferScene extends Scene {
  /** The words of the offer. */
  readonly text: string;
}

/**
 * A staffed call on the bill with both coffees: the removal of the bread is sent through the keypad
 * menu, then put in the open state given. What was said until then is forgotten.
 */
async function requestOpenIn(status: OpenState): Promise<Scene> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  const sent = await breadRequestOpen(h);
  if (sent.status !== status) {
    h.fakes.requests.update(sent.requestId, { status });
    await h.settle(TURN_MS);
  }
  const request = h.fakes.request.open();
  if (request === null) throw new Error('No request is open.');
  expect(request.status, 'the request is open in the state set').toBe(status);
  h.fresh();
  return { h, model, request };
}

/** A staffed call on the bill with both coffees, the offer to withdraw the bread request armed. */
async function offerArmed(): Promise<OfferScene> {
  const h = await staffedCall({ lines: TWO_COFFEES });
  const model = scriptModel(h);
  return { h, model, ...(await breadOfferArmed(h)) };
}

/** What one utterance led to. */
interface TurnResult {
  /** Every text the caller heard for it. */
  readonly said: readonly string[];
  /** The facade calls it led to: drafts, cards and withdrawals, in order. */
  readonly calls: readonly string[];
}

/** Speaks one utterance and lets its answer be acted on and said. */
async function turn(h: ConversationHarness, words: string): Promise<TurnResult> {
  h.fresh();
  const mark = h.fakes.calls.length;
  h.speak(words);
  await h.settle(TURN_MS);
  return { said: h.fresh(), calls: callsSince(h, mark) };
}

/**
 * Fails unless the caller heard exactly `heard` for the words, and the words drafted, sent and
 * withdrew nothing: the open request is as it was.
 */
function expectOnly(scene: Scene, result: TurnResult, ...heard: readonly string[]): void {
  const { h, request } = scene;
  expect(result.said, 'what the caller heard for the words').toEqual(heard);
  expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
  expect(h.fakes.request.open(), 'the open request is as it was').toEqual(request);
}

describe('[F05] while a request is open, words that ask for no change keep their question back', () => {
  const cases = OPEN_STATES.flatMap((status) =>
    ASKED_WHILE_OPEN.map((words) => ({ status, words })),
  );

  it.each(cases)(
    '[F05] request $status: "$words" with a clarification from the model gets exactly the question which coffee, not the open-request line; nothing is drafted or sent',
    async ({ status, words }) => {
      const scene = await requestOpenIn(status);
      scene.model.answer(words, CLARIFY);

      expectOnly(scene, await turn(scene.h, words), WHICH_COFFEE);
    },
  );

  it.each(ASKED_WHILE_OPEN)(
    '[F05] with the offer to withdraw the bread request heard to the end, "%s" with a clarification gets exactly the question which coffee, with no open-request line and no reminder of the offer; nothing is withdrawn, and the offer still waits, armed',
    async (words) => {
      const scene = await offerArmed();
      const { h, model } = scene;
      const offer = pendingOf(h);
      model.answer(words, CLARIFY);

      expectOnly(scene, await turn(h, words), WHICH_COFFEE);
      expect(pendingOf(h).id, 'the offer still waiting').toBe(offer.id);
      expect(pendingOf(h).state, 'its state').toBe('armed');
    },
  );

  it('[F05] [T06] with the offer to withdraw the bread request heard to the end, "Add up the coffees." gets the question which coffee; a 1 withdraws nothing and brings the offer again; the first fresh 1 after that reading withdraws the request once', async () => {
    const scene = await offerArmed();
    const { h, model } = scene;
    model.answer(ADD_UP, CLARIFY);

    expectOnly(scene, await turn(h, ADD_UP), WHICH_COFFEE);
    await expectHeldThenWithdrawn(h, scene);
  });
});

describe('[F05] while a request is open, words that ask for a change get the open-request line at once', () => {
  const cases = OPEN_STATES.flatMap((status) => NEW_REQUESTS.map((words) => ({ status, words })));

  it.each(cases)(
    '[F05] request $status: "$words" with a clarification from the model gets exactly the open-request line, with no question; nothing is drafted or sent',
    async ({ status, words }) => {
      const scene = await requestOpenIn(status);
      scene.model.answer(words, CLARIFY);

      expectOnly(scene, await turn(scene.h, words), REQUEST_OPEN);
    },
  );

  it.each(NEW_REQUESTS)(
    '[F05] with the offer to withdraw the bread request heard to the end, "%s" with a clarification gets exactly the open-request line and then the offer itself, once; nothing is withdrawn, and the same offer is being read again',
    async (words) => {
      const scene = await offerArmed();
      const { h, model } = scene;
      const offer = pendingOf(h);
      model.answer(words, CLARIFY);

      expectOnly(scene, await turn(h, words), REQUEST_OPEN, scene.text);
      expect(pendingOf(h).id, 'the offer still waiting').toBe(offer.id);
      expect(pendingOf(h).state, 'its state').toBe('reading');
    },
  );
});

describe('[F05] while a request is open, no answer drafts anything after the open-request line or after a question back', () => {
  it.each(ANSWERS)(
    '[F05] request QUEUED: after the open-request line for "Remove the coffee I was tracking.", "$answer" with a removal from the model answers no question, for none was asked: nothing is drafted, the caller hears the recovery prompt, and nothing waits for a key',
    async ({ answer, reply }) => {
      const scene = await requestOpenIn('QUEUED');
      const { h, model } = scene;
      model.answer(TRACKED, CLARIFY);
      model.answer(answer, reply);
      expectOnly(scene, await turn(h, TRACKED), REQUEST_OPEN);

      const result = await turn(h, answer);
      expect(
        model.contexts.at(-1)?.pendingClarification,
        'the question that was not asked is not pending',
      ).toBeNull();
      expectOnly(scene, result, RECOVERY);
      expect(h.callSession.gate.pending(), 'a confirmation waiting for a key').toBeNull();
    },
  );

  it.each(ANSWERS)(
    '[F05] request QUEUED: after the question for "Add up the coffees.", "$answer" with a removal from the model drafts nothing: the caller hears that it was not taken as a request, and nothing waits for a key',
    async ({ answer, reply }) => {
      const scene = await requestOpenIn('QUEUED');
      const { h, model } = scene;
      model.answer(ADD_UP, CLARIFY);
      model.answer(answer, reply);
      expectOnly(scene, await turn(h, ADD_UP), WHICH_COFFEE);

      const result = await turn(h, answer);
      expect(
        model.contexts.at(-1)?.pendingClarification,
        'the answer reached the model with the question pending',
      ).not.toBeNull();
      expectOnly(scene, result, NOT_A_REQUEST);
      expect(h.callSession.gate.pending(), 'a confirmation waiting for a key').toBeNull();
    },
  );

  it('[F05] [T06] with the offer to withdraw the bread request heard to the end, "Remove the coffee I was tracking." gets the open-request line and the offer again; a 1 over that reading withdraws nothing, then or later; the first fresh 1 after it withdraws the request once', async () => {
    const scene = await offerArmed();
    const { h, model, request } = scene;
    model.answer(TRACKED, CLARIFY);
    const mark = h.fakes.calls.length;

    expectOnly(scene, await turn(h, TRACKED), REQUEST_OPEN, scene.text);
    await pressed(h, '1', 0);
    expectNothingWithdrawn(h, mark, request, 'what a 1 over the reading does');
    await arm(h);
    expectNothingWithdrawn(h, mark, request, 'what that 1 does later');
    await pressed(h, '1');
    expectWithdrawnOnce(h, mark, request);
  });
});

describe('[F05] with no request open, every question back is asked as before', () => {
  it.each(EVERY_SAYING)(
    '[F05] no request open: "%s" with a clarification from the model gets exactly the question which coffee; nothing is drafted, and nothing waits for a key',
    async (words) => {
      const h = await staffedCall({ lines: TWO_COFFEES });
      const model = scriptModel(h);
      expect(h.fakes.request.open(), 'an open request').toBeNull();
      model.answer(words, CLARIFY);

      const result = await turn(h, words);
      expect(result.said, 'what the caller heard for the words').toEqual([WHICH_COFFEE]);
      expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
      expect(h.callSession.gate.pending(), 'a confirmation waiting for a key').toBeNull();
    },
  );

  it.each([ADD_UP, SET_A_REMINDER, MAKE_A_NOTE, PUT_TOGETHER, COFFEE_PRICE])(
    '[F05] no request open: after the question for "%s", "The instant one." with a removal from the model drafts nothing: the caller hears that it was not taken as a request, and nothing waits for a key',
    async (words) => {
      const h = await staffedCall({ lines: TWO_COFFEES });
      const model = scriptModel(h);
      model.answer(words, CLARIFY);
      model.answer('The instant one.', removal('instant coffee'));
      expect((await turn(h, words)).said, 'the question back').toEqual([WHICH_COFFEE]);

      const result = await turn(h, 'The instant one.');
      expect(
        model.contexts.at(-1)?.pendingClarification,
        'the answer reached the model with the question pending',
      ).not.toBeNull();
      expect(result.said, 'what the caller heard for the answer').toEqual([NOT_A_REQUEST]);
      expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
      expect(h.callSession.gate.pending(), 'a confirmation waiting for a key').toBeNull();
    },
  );

  it('[F05] no request open: after the question for "Remove the coffee I was tracking.", "The instant one." with a removal from the model reads that removal back; nothing is sent', async () => {
    const h = await staffedCall({ lines: TWO_COFFEES });
    const model = scriptModel(h);
    model.answer(TRACKED, CLARIFY);
    model.answer('The instant one.', removal('instant coffee'));
    expect((await turn(h, TRACKED)).said, 'the question back').toEqual([WHICH_COFFEE]);

    const result = await turn(h, 'The instant one.');
    expect(result.said, 'what the caller heard for the answer').toHaveLength(1);
    expect(result.said[0], 'the readback').toMatch(INSTANT_COFFEE_READBACK);
    expect(h.fakes.requests.sent(), 'requests the call has sent').toEqual([]);
  });
});
