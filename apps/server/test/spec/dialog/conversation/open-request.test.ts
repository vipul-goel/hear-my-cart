import { CommandIdSchema, type OpenRequestStatus, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { clarifyText } from '../../../../src/voice/dialog/resolve/spoken.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  TURN_MS,
  aboutItem,
  callsSince,
  lineOf,
  replyWith,
  scriptModel,
  type ModelReply,
} from './call-support.js';

/*
 * One open request per basket (docs/FEATURES.md, F05: its behaviour, acceptance criterion 17, and
 * the open states of section 7.4; docs/TRD.md, section 10; docs/EDGE_CASES.md, EC-INT-21): while a
 * request is open, a new change request is not drafted. The caller is told that a request is
 * already open and how to hear its status: in answer to speech, that they can ask for it; in answer
 * to a key, or while speech is paused, that 6 gives it. Questions still work.
 *
 * Words that would start a change but leave something to ask (which coffee is meant, how many
 * should remain) are a new change request too. They get the line at once, with no question first,
 * and the caller's next words are read on their own, never as the answer to a question the caller
 * did not hear. A question about the bill still gets its own question back, then its answer. With
 * no request open, those questions back are asked as before. While the offer to withdraw the open
 * request waits for its answer, heard to the end, the line is followed by that offer itself, read
 * once more, and the words withdraw nothing.
 *
 * Each call is a staffed call with the real resolver and a scripted model. The open request is a
 * removal of the bread, sent through the keypad menu, so no scene about coffee is about the open
 * request itself.
 */

/** The line in answer to speech, word for word. */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';

/** The line in answer to a key, and while speech is paused, word for word. */
const REQUEST_OPEN_WITH_KEY = 'A request is already open. Press 6 for its status.';

/** The offer to withdraw the bread request, as it is read. */
const BREAD_OFFER =
  'Do you want to withdraw your request for bread? Please say yes to withdraw it, or no to keep it.';

/** The question when a count is missing, said exactly so (docs/TRD.md, section 10; EC-INT-07). */
const HOW_MANY = 'How many should remain?';

/** The open states of a request (docs/FEATURES.md, section 7.4). */
const OPEN_STATES: readonly OpenRequestStatus[] = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
];

/** Two of the open states in which 6 also offers to withdraw the request: before an approval. */
const OFFERED_STATES: readonly OpenRequestStatus[] = ['QUEUED', 'DISCUSS'];

/** Both coffees on the bill. Bread comes first, so the keypad menu's first item is the bread. */
const TWO_COFFEES: readonly FakeLineSeed[] = [
  { sku: 'BRD', quantity: 1 },
  { sku: 'COF-I', quantity: 2 },
  { sku: 'COF-F', quantity: 1 },
  { sku: 'RIC', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

/** The same bill with instant coffee as its only coffee. */
const ONE_COFFEE: readonly FakeLineSeed[] = TWO_COFFEES.filter((seed) => seed.sku !== 'COF-F');

const REMOVE_COFFEE = 'Remove coffee.';
const TAKE_SOME_OFF = 'Take some of the coffee off.';
const FILTER_ONE = 'The filter one.';
const COFFEE_PRICE = 'How much is the coffee?';
const INSTANT_ONE = 'The instant one.';

/**
 * The question that asks which coffee is meant, with the two coffees in either order: no document
 * fixes the order.
 */
function whichCoffee(h: ConversationHarness): readonly string[] {
  const instant = lineOf(h, 'COF-I').item;
  const filter = lineOf(h, 'COF-F').item;
  return [
    clarifyText({ kind: 'whichItem', items: [instant, filter] }),
    clarifyText({ kind: 'whichItem', items: [filter, instant] }),
  ];
}

/** Words that would start a change but leave something to ask, with a model reply. */
interface UnfinishedChange {
  readonly words: string;
  readonly bill: readonly FakeLineSeed[];
  /** What the model replies, for the test's name. */
  readonly reply: string;
  readonly model: ModelReply;
  /** The question back the words get with no request open, in each wording allowed. */
  readonly question: (h: ConversationHarness) => readonly string[];
}

/** Each pair of words and reply that leads to a question back when no request is open. */
const UNFINISHED_CHANGES: readonly UnfinishedChange[] = [
  {
    words: REMOVE_COFFEE,
    bill: TWO_COFFEES,
    reply: 'a removal of instant coffee',
    model: aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref })),
    question: whichCoffee,
  },
  {
    words: REMOVE_COFFEE,
    bill: TWO_COFFEES,
    reply: 'a clarification',
    model: replyWith({ kind: 'clarify' }),
    question: whichCoffee,
  },
  {
    words: TAKE_SOME_OFF,
    bill: ONE_COFFEE,
    reply: 'a change by minus one',
    model: aboutItem('instant coffee', (ref) => ({
      kind: 'relativeQuantityDraft',
      ref,
      delta: -1,
    })),
    question: () => [HOW_MANY],
  },
  {
    words: TAKE_SOME_OFF,
    bill: ONE_COFFEE,
    reply: 'a clarification',
    model: replyWith({ kind: 'clarify' }),
    question: () => [HOW_MANY],
  },
];

/** The cashier moves the request into an open state, as the request book would announce it. */
function moveTo(h: ConversationHarness, request: Request, status: OpenRequestStatus): void {
  const { requestId } = request;
  const approve = (): void => {
    const now = h.scheduler.now();
    h.fakes.requests.update(requestId, {
      status: 'APPROVED_PENDING',
      decision: 'approved',
      commandId: CommandIdSchema.parse('fake-approved-command'),
      timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
    });
  };
  switch (status) {
    case 'QUEUED':
      return;
    case 'DELIVERED':
      h.fakes.requests.update(requestId, { status: 'DELIVERED' });
      return;
    case 'DISCUSS':
      h.fakes.requests.update(requestId, { status: 'DISCUSS', decision: 'discuss' });
      return;
    case 'APPROVED_PENDING':
      approve();
      return;
    case 'UNCERTAIN':
      approve();
      h.fakes.requests.update(requestId, { status: 'UNCERTAIN' });
      return;
  }
}

/**
 * Sends the removal of the bread through the keypad menu, then the cashier moves it into an open
 * state. What was said until then is forgotten.
 */
async function openBreadRequest(
  h: ConversationHarness,
  status: OpenRequestStatus,
): Promise<Request> {
  await sendRemovalOfFirstItem(h);
  const [sent] = h.fakes.requests.sent();
  if (sent === undefined) throw new Error('The bread request was not sent.');
  const { lineId } = lineChange(sent);
  expect(lineId, 'the open request is about the bread').toBe(lineOf(h, 'BRD').lineId);
  moveTo(h, sent, status);
  await h.settle(TURN_MS);
  const open = h.fakes.request.open();
  if (open === null) throw new Error('No request is open.');
  expect(open.status, 'the request is open in the state set').toBe(status);
  h.fresh();
  return open;
}

/** What one utterance led to. */
interface TurnResult {
  /** Every text the caller heard for it. */
  readonly said: readonly string[];
  /** The facade calls it led to, in order. */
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
 * Fails unless the caller heard exactly these texts, the line and nothing else unless they say so,
 * and nothing was drafted or sent.
 */
function expectOnlyTheLine(
  h: ConversationHarness,
  result: TurnResult,
  said: readonly string[] = [REQUEST_OPEN],
): void {
  expect(result.said, 'what the caller heard').toEqual(said);
  expect(
    result.calls.filter((method) => method === 'draft.create'),
    'drafts made',
  ).toEqual([]);
  expect(
    result.calls.filter((method) => method === 'request.submit'),
    'cards sent',
  ).toEqual([]);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
}

describe('[F05] while a request is open, words that would start a change get the line at once', () => {
  const cases = OPEN_STATES.flatMap((status) =>
    UNFINISHED_CHANGES.map((change) => ({ status, ...change })),
  );

  it.each(cases)(
    '[F05] request $status: "$words" with $reply gets only the open-request line, with no question first; nothing is drafted or sent',
    async ({ status, words, bill, model: reply }) => {
      const h = await staffedCall({ lines: bill });
      const model = scriptModel(h);
      await openBreadRequest(h, status);
      model.answer(words, reply);

      expectOnlyTheLine(h, await turn(h, words));
      expect(h.fakes.request.open()?.status, 'the open request is as it was').toBe(status);
    },
  );
});

describe('[F05] while a request is open, a change chosen with the keys gets the line that names 6', () => {
  it.each(
    OPEN_STATES.flatMap((status) => [
      { status, speech: 'on', paused: false },
      { status, speech: 'paused', paused: true },
    ]),
  )(
    '[F05] request $status, speech $speech: the removal of the rice chosen in the keypad menu gets exactly the open-request line with 6, no draft is made, and no further card is sent',
    async ({ status, paused }) => {
      const h = await staffedCall({ lines: ONE_COFFEE });
      const open = await openBreadRequest(h, status);
      if (paused) {
        h.press('*');
        await h.settle(TURN_MS);
        expect(h.callSession.paused(), 'speech is paused').toBe(true);
      }
      // The menu, past the bread and the coffee, then the rice.
      h.press('#');
      h.press('2');
      h.press('2');
      h.press('1');
      await h.settle(TURN_MS);
      expect(h.fresh().at(-1), 'the item chosen').toMatch(/\brice\b/i);

      const mark = h.fakes.calls.length;
      h.press('2');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller heard').toEqual([REQUEST_OPEN_WITH_KEY]);
      expect(callsSince(h, mark), 'cards and withdrawals').not.toContain('request.submit');
      expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
      expect(h.fakes.draft.current(), 'a draft').toBeNull();
      expect(h.callSession.gate.pending(), 'a confirmation').toBeNull();
      expect(h.fakes.request.open(), 'the open request is as it was').toEqual(open);
    },
  );
});

describe('[F05] after the line, the next words are read on their own', () => {
  const removals = UNFINISHED_CHANGES.filter((change) => change.words === REMOVE_COFFEE);
  const cases = OPEN_STATES.flatMap((status) =>
    removals.map((change) => ({ status, reply: change.reply, model: change.model })),
  );
  /** What a model answers to the words as the answer to "which coffee": a removal of it. */
  const removeFilterCoffee = aboutItem('filter coffee', (ref) => ({ kind: 'removeDraft', ref }));

  it.each(cases)(
    '[F05] request $status: after "Remove coffee." with $reply and the line, "The filter one." gets exactly what it gets in a call where nothing was asked',
    async ({ status, model: firstReply }) => {
      const asked = await staffedCall({ lines: TWO_COFFEES });
      const askedModel = scriptModel(asked);
      await openBreadRequest(asked, status);
      askedModel.answer(REMOVE_COFFEE, firstReply);
      askedModel.answer(FILTER_ONE, removeFilterCoffee);
      expectOnlyTheLine(asked, await turn(asked, REMOVE_COFFEE));
      const after = await turn(asked, FILTER_ONE);

      // The same bill and the same open request, and nothing said before the words.
      const unasked = await staffedCall({ lines: TWO_COFFEES });
      const unaskedModel = scriptModel(unasked);
      await openBreadRequest(unasked, status);
      unaskedModel.answer(FILTER_ONE, removeFilterCoffee);
      const alone = await turn(unasked, FILTER_ONE);

      expect(alone.said.length, 'the words get an answer').toBeGreaterThan(0);
      expect(after.said, 'what the caller hears for the words').toEqual(alone.said);
      expect(after.calls, 'what the words lead to').toEqual(alone.calls);
      // The words reached the model with no question pending, so not as the answer to one.
      const sent = askedModel.contexts.at(-1);
      expect(sent?.utterance, 'the last words sent to the model').toBe(FILTER_ONE);
      expect(sent?.pendingClarification, 'a question pending with the words').toBeNull();
      const which = whichCoffee(asked);
      expect(
        sent?.recentTurns.filter(
          (earlier) => earlier.speaker === 'service' && which.includes(earlier.text),
        ),
        'the question which coffee, sent with the words',
      ).toEqual([]);
    },
  );
});

describe('[F05] while a request is open, a question still gets its question back, then its answer', () => {
  const replies: readonly { readonly reply: string; readonly model: ModelReply }[] = [
    { reply: 'a clarification', model: replyWith({ kind: 'clarify' }) },
    {
      reply: 'a price question about instant coffee',
      model: aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'linePrice', ref })),
    },
  ];
  const cases = OPEN_STATES.flatMap((status) => replies.map((reply) => ({ status, ...reply })));

  it.each(cases)(
    '[F05] request $status: "How much is the coffee?" with $reply asks which coffee, and "The instant one." is then answered from the bill',
    async ({ status, model: questionReply }) => {
      const h = await staffedCall({ lines: TWO_COFFEES });
      const model = scriptModel(h);
      await openBreadRequest(h, status);
      model.answer(COFFEE_PRICE, questionReply);
      model.answer(
        INSTANT_ONE,
        aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'linePrice', ref })),
      );

      const asked = await turn(h, COFFEE_PRICE);
      expect(asked.said, 'what the caller heard for the question').toHaveLength(1);
      expect(whichCoffee(h), 'the question back').toContain(asked.said[0]);

      const answered = await turn(h, INSTANT_ONE);
      expect(answered.said, 'the answer').toEqual([
        queryAnswer(h.fakes.query.view(), {
          field: 'linePrice',
          lineId: lineOf(h, 'COF-I').lineId,
        }),
      ]);
      expect([...asked.calls, ...answered.calls], 'drafts, cards and withdrawals').toEqual([]);
    },
  );
});

describe('[F05] with no request open, the same words get their question back', () => {
  it.each(UNFINISHED_CHANGES)(
    '[F05] no request open: "$words" with $reply gets its question back, and nothing is drafted',
    async ({ words, bill, model: reply, question }) => {
      const h = await staffedCall({ lines: bill });
      const model = scriptModel(h);
      expect(h.fakes.request.open(), 'an open request').toBeNull();
      model.answer(words, reply);

      const asked = await turn(h, words);
      expect(asked.said, 'what the caller heard for the words').toHaveLength(1);
      expect(question(h), 'the question back').toContain(asked.said[0]);
      expect(asked.calls, 'drafts, cards and withdrawals').toEqual([]);
    },
  );
});

describe('[F05] with the offer to withdraw the open request heard to the end, the same words get the line, then the offer once more, and withdraw nothing', () => {
  const cases = OFFERED_STATES.flatMap((status) =>
    UNFINISHED_CHANGES.map((change) => ({ status, ...change })),
  );

  it.each(cases)(
    '[F05] request $status with its withdraw offer armed: "$words" with $reply gets only the open-request line and then the offer itself, once, with no key; nothing is withdrawn, drafted or sent',
    async ({ status, words, bill, model: reply }) => {
      const h = await staffedCall({ lines: bill });
      const model = scriptModel(h);
      const open = await openBreadRequest(h, status);
      h.press('6');
      await h.armReadback();
      const offer = h.callSession.gate.pending();
      expect(offer?.subject, 'the offer').toEqual({
        kind: 'withdrawal',
        requestId: open.requestId,
      });
      expect(offer?.state, 'the offer was heard to the end').toBe('armed');
      model.answer(words, reply);

      const result = await turn(h, words);
      expectOnlyTheLine(h, result, [REQUEST_OPEN, BREAD_OFFER]);
      expect(h.callSession.gate.pending()?.state, 'the offer is being read again').toBe('reading');
      expect(
        result.calls.filter((method) => method === 'request.withdraw'),
        'withdrawals',
      ).toEqual([]);
      expect(h.fakes.request.open()?.status, 'the request is still open as it was').toBe(status);
      expect(h.callSession.gate.pending()?.id, 'the offer still waits').toBe(offer?.id);
    },
  );
});
