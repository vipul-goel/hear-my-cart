import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  FEED_LOSS,
  TURN_MS,
  aboutItem,
  callsSince,
  lineOf,
  replyWith,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';
import { NOT_COUNTED } from './question-back-support.js';

/*
 * The wait after speech (docs/TRD.md, section 9.4; docs/EDGE_CASES.md, EC-CONS-25; docs/TEST_PLAN.md,
 * T06). Once a readback has played to the end, a caller utterance heard in full starts a wait:
 * while the call is still working out the words, a 1 sends nothing. The first 1 pressed in the wait
 * ends it: the caller hears that nothing was sent yet, and the readback once more, and only a fresh 1
 * after that reading sends. Apart from that 1, the wait ends only when the call has worked out the
 * words, when 7 reads the readback again, or when the confirmation ends. The same wait applies to a
 * withdraw offer. The reason: the caller may be taking the request back.
 *
 * Here the call never works the words out. The view of the bill goes stale or comes back while the
 * model answers, and the call drops the words without a word about them; as the view goes stale it
 * says the feed-loss notice. Words dropped are not worked out, so the wait stays until one of the
 * things above ends it.
 *
 * Each call is a staffed call on the sample basket, with the real consent gate, the real resolver
 * and a scripted model.
 */

/** How long the model takes to answer the caller's later words: the view changes meanwhile. */
const MODEL_MS = 1_000;

const MAKE_COFFEE_ONE = 'Make the coffee one.';
const REMOVE_THEM = 'Actually, remove them.';
const LEAVE_IT = 'Wait, leave it.';
const TOTAL = 'What is the total?';

/** Said in place of the readback while the bill cannot be checked, after the first 1 that did not count. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';

/** The offer to withdraw the removal of instant coffee, as it is read. */
const COFFEE_OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

/** The two ways the view of the bill changes while the model answers. */
const VIEW_CHANGES = ['stale, then live', 'live, then stale'] as const;
type ViewChange = (typeof VIEW_CHANGES)[number];

type Turn = ConversationHarness['turns'][number]['turn'];

/** What the model answers to the words about the coffee, a second later. */
const removeTheCoffee = aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref }), {
  delayMs: MODEL_MS,
});

/** What the model answers to the words about the withdraw offer, a second later. */
const notUnderstood = replyWith({ kind: 'unsupported' }, { delayMs: MODEL_MS });

/**
 * The caller asks to make the coffee one, and hears the readback of that draft to the end. Returns
 * the words of the readback.
 */
async function coffeeDraftArmed(h: ConversationHarness, model: CallModel): Promise<string> {
  model.answer(
    MAKE_COFFEE_ONE,
    aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
  );
  h.speak(MAKE_COFFEE_ONE);
  await h.settle();
  const reading = h.callSession.gate.pending();
  expect(reading?.subject.kind, 'the coffee draft is read back').toBe('draft');
  const readback = h.tracker.sent().find((utterance) => utterance.id === reading?.utteranceId);
  if (readback === undefined) throw new Error('The readback was not sent.');
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe('armed');
  h.fresh();
  return readback.text;
}

/**
 * A request is open and unapproved: the removal of the first item, sent through the keypad menu.
 * The caller presses 6 and hears the offer to withdraw it to the end.
 */
async function withdrawOfferArmed(h: ConversationHarness): Promise<Request> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  const open = h.fakes.request.open();
  if (open === null) throw new Error('No request is open.');
  expect(open.status, 'the request is open and unapproved').toBe('QUEUED');
  h.press('6');
  await h.armReadback();
  const offer = h.callSession.gate.pending();
  expect(offer?.subject, 'the offer').toEqual({ kind: 'withdrawal', requestId: open.requestId });
  expect(offer?.state, 'the offer was heard to the end').toBe('armed');
  h.fresh();
  return open;
}

/**
 * The caller speaks while the confirmation waits for its key, and the view of the bill changes
 * while the model answers. The call drops the words and says nothing for them: as the view goes
 * stale, before the words or while they are worked out, it says the feed-loss notice for that, and
 * nothing else. Returns the turn of those words.
 */
async function wordsDropped(
  h: ConversationHarness,
  model: CallModel,
  words: string,
  reply: ModelReply,
  change: ViewChange,
): Promise<Turn> {
  model.answer(words, reply);
  if (change === 'stale, then live') {
    h.fakes.register.setAvailability('stale');
    await h.settle();
  }
  expect(h.fresh(), 'what the caller hears before the words').toEqual(
    change === 'stale, then live' ? [FEED_LOSS] : [],
  );
  const asked = model.contexts.length;
  h.speak(words);
  await h.settle(MODEL_MS / 2);
  expect(
    model.contexts.slice(asked).map((context) => context.utterance),
    'the words are with the model',
  ).toEqual([words]);
  h.fakes.register.setAvailability(change === 'stale, then live' ? null : 'stale');
  await h.settle(TURN_MS);
  expect(
    h.fresh(),
    'what the caller hears: the notice of a source gone stale, and nothing for the dropped words',
  ).toEqual(change === 'live, then stale' ? [FEED_LOSS] : []);
  const spoken = h.turns.at(-1);
  if (spoken?.text !== words) throw new Error('The words did not reach the call flow.');
  return spoken.turn;
}

/** The facade calls of this method since `mark`. */
function callsOf(h: ConversationHarness, mark: number, method: string): string[] {
  return callsSince(h, mark).filter((called) => called === method);
}

/** Fails unless one request was sent since `mark`, and it is the coffee from two to one. */
function expectCoffeeSentOnce(h: ConversationHarness, mark: number): void {
  expect(callsOf(h, mark, 'request.submit'), 'requests sent').toEqual(['request.submit']);
  const sent = h.fakes.requests.sent();
  expect(sent, 'requests the call has sent').toHaveLength(1);
  const [request] = sent.map(lineChange);
  expect({
    lineId: request?.lineId,
    kind: request?.kind,
    proposedQuantity: request?.proposedQuantity,
  }).toEqual({ lineId: lineOf(h, 'COF-I').lineId, kind: 'setQuantity', proposedQuantity: 1 });
}

describe('[T06] words the call dropped while the model answered do not end the wait after a readback', () => {
  it('[T06] a draft heard to the end; the view of the bill goes stale, the caller speaks, and the view comes back while the model answers: the first 1 sends nothing and brings the readback once more, a 1 over that sends nothing either, and the first fresh 1 after it sends one request', async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    await wordsDropped(h, model, REMOVE_THEM, removeTheCoffee, 'stale, then live');

    const mark = h.fakes.calls.length;
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'what the first 1 sends').toEqual([]);
    expect(h.fresh(), 'what the caller hears for the first 1').toEqual([
      NOT_COUNTED.draft,
      readback,
    ]);
    h.press('1');
    await h.settle();
    await h.armReadback();
    expect(callsOf(h, mark, 'request.submit'), 'what a 1 over the readback sends').toEqual([]);

    h.press('1');
    await h.settle(TURN_MS);
    expectCoffeeSentOnce(h, mark);
  });

  it('[T06] a draft heard to the end; the caller speaks, and the view of the bill goes stale while the model answers: the first 1 sends nothing, and the caller hears so and that the request cannot be read back now; a second 1 sends nothing either', async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    await coffeeDraftArmed(h, model);
    await wordsDropped(h, model, REMOVE_THEM, removeTheCoffee, 'live, then stale');

    const mark = h.fakes.calls.length;
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'what the first 1 sends').toEqual([]);
    expect(h.fresh(), 'what the caller hears for the first 1').toEqual([
      NOT_COUNTED.draft,
      WITHHELD,
    ]);
    h.press('1');
    await h.settle(TURN_MS);
    expect(callsOf(h, mark, 'request.submit'), 'what a second 1 sends').toEqual([]);
  });

  it.each(VIEW_CHANGES)(
    '[T06] a withdraw offer heard to the end; the caller speaks, and the view of the bill goes %s while the model answers: the first 1 withdraws nothing and brings the offer once more, and with the view whole the first fresh 1 after that reading withdraws once',
    async (change) => {
      const h = await staffedCall();
      const model = scriptModel(h);
      const open = await withdrawOfferArmed(h);
      await wordsDropped(h, model, LEAVE_IT, notUnderstood, change);

      const mark = h.fakes.calls.length;
      h.press('1');
      await h.settle(TURN_MS);
      expect(callsOf(h, mark, 'request.withdraw'), 'what the first 1 withdraws').toEqual([]);
      expect(h.fresh(), 'what the caller hears for the first 1').toEqual([
        NOT_COUNTED.offer,
        COFFEE_OFFER,
      ]);
      expect(h.fakes.request.open()?.requestId, 'the request is still open').toBe(open.requestId);

      if (change === 'live, then stale') {
        h.fakes.register.setAvailability(null);
        await h.settle();
      }
      await h.armReadback();
      expect(callsOf(h, mark, 'request.withdraw'), 'before a fresh 1').toEqual([]);
      h.press('1');
      await h.settle(TURN_MS);
      expect(callsOf(h, mark, 'request.withdraw'), 'withdrawals').toEqual(['request.withdraw']);
      expect(h.fakes.request.open(), 'the open request').toBeNull();
      expect(h.fakes.request.latest()?.status, 'the request').toBe('WITHDRAWN');
    },
  );

  it('[T06] after the dropped words, 7 reads the request back again, and a fresh 1 after that reading sends one request', async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    const dropped = await wordsDropped(h, model, REMOVE_THEM, removeTheCoffee, 'stale, then live');
    // The call has not worked out the words: the wait is still on when 7 is pressed.
    expect(h.understood.includes(dropped), 'the dropped words were reported as worked out').toBe(
      false,
    );

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 reads').toEqual([readback]);
    await h.armReadback();
    const mark = h.fakes.calls.length;
    h.press('1');
    await h.settle(TURN_MS);
    expectCoffeeSentOnce(h, mark);
  });

  it('[T06] after the dropped words, a later question about the total is answered and the readback comes once more; a fresh 1 after that reading sends one request', async () => {
    const h = await staffedCall();
    const model = scriptModel(h);
    const readback = await coffeeDraftArmed(h, model);
    const dropped = await wordsDropped(h, model, REMOVE_THEM, removeTheCoffee, 'stale, then live');
    // The call has not worked out the words: the wait is still on when the question comes.
    expect(h.understood.includes(dropped), 'the dropped words were reported as worked out').toBe(
      false,
    );

    model.answer(TOTAL, replyWith({ kind: 'query', field: 'total' }));
    h.speak(TOTAL);
    await h.settle(TURN_MS);
    expect(h.fresh(), 'the answer, and the readback').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      readback,
    ]);
    await h.armReadback();
    const mark = h.fakes.calls.length;
    h.press('1');
    await h.settle(TURN_MS);
    expectCoffeeSentOnce(h, mark);
  });
});
