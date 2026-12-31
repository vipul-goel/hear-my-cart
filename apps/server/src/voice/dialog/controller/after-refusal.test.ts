import { VersionSchema, type Intent, type LineId } from '@hear-my-cart/contracts';
import { err } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/index.js';
import type { DraftRefusal, VoiceFacades } from '../../../services/facade.js';
import { SILENCE_MS } from '../../session/call/silence.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type CallFlow,
  type Confirmation,
  type FlowSession,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { createDraftDialog } from '../draft/index.js';
import type { Resolution, Resolver } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  STOPPED_REQUEST,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * What follows a refusal while a confirmation waits for its answer (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05): the refusal alone, without a word about what waits and without its keys,
 * and then the question of the confirmation, read again. So it is for the resolver's refusals, for
 * the draft dialog's refusal of a new change and for the open-request line said in place of a
 * question back. Two refusals of a new change have no question after them: that the checkout is
 * closed, and that the call is not connected to one, since what waits could not be sent then either.
 * Each line is queued once, with one render function, and worded when it is sent: the
 * line that the call cannot help says how to ask for help once the confirmation has ended.
 *
 * What must hold:
 * - worded again, a refusal asks the call's session only whether speech is paused, changes nothing
 *   through a facade, and leaves the confirmation as it was;
 * - a refusal counts as worked out, and the question is read again after it, once, but for those two;
 * - a 1 counts only once that reading was heard to its end, and then once;
 * - neither the refusal nor the question is ever sent to the model.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee: the keypad
 * menu drafts its removal, or sends it, and then 6 offers to withdraw it. The resolver answers each
 * utterance as the test says, with no model, unless a test says otherwise.
 */

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;

const CANNOT_HELP = "I can't help with that.";
/** The same line with nothing waiting, the first time the call could not take the words up. */
const CANNOT_HELP_SAY_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const NO_CHANGE = 'Nothing was sent. The bill shows two packets of instant coffee.';
/** In answer to speech: the status is asked for in words. */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
const OFFER_TOO_EARLY =
  'That key came too early, so it did not count. Your request was not withdrawn.';
const FILTER_NOT_ON_BILL = 'Filter coffee is not on the bill.';
/** The question of the removal, as the gate reads it. */
const REMOVAL_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
/** The question of the offer to withdraw that removal. */
const OFFER_QUESTION =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const OUT_OF_RANGE_REFUSAL: Resolution = {
  kind: 'refuse',
  reason: 'quantityOutOfRange',
  item: null,
};

/** A resolver that answers with what the test sets, and marks what the test says to mark. */
interface TestResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** From now on, the resolver marks this resolution as a question back about a change. */
  mark(resolution: Resolution): void;
}

function testResolver(): TestResolver {
  const marked = new WeakSet<Resolution>();
  const resolver: TestResolver = {
    next: { kind: 'abandoned' },
    mark(resolution) {
      marked.add(resolution);
    },
    resolve(input) {
      return Promise.resolve(input.signal.aborted ? { kind: 'abandoned' } : resolver.next);
    },
    reset: () => undefined,
    asksAboutChange: (resolution) => marked.has(resolution),
    forgetQuestion: () => undefined,
  };
  return resolver;
}

/** A copy of the object whose methods write `<name>.<method>` to `calls`, then pass the call on. */
function recording<T extends object>(name: string, target: T, calls: string[]): T {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(target)) {
    const value: unknown = Reflect.get(target, key);
    copy[key] =
      typeof value === 'function'
        ? (...args: unknown[]): unknown => {
            calls.push(`${name}.${key}`);
            return Reflect.apply(value, target, args) as unknown;
          }
        : value;
  }
  return copy as T;
}

/** The conversation over a view of the session that writes every call made through it to `calls`. */
function recordingSession(flow: CallFlow, calls: string[]): CallFlow {
  let wrapped: FlowSession | null = null;
  const view = (session: FlowSession): FlowSession => {
    wrapped ??= Object.freeze({
      handle: session.handle,
      turns: recording('turns', session.turns, calls),
      input: recording('input', session.input, calls),
      speech: recording('speech', session.speech, calls),
      playback: recording('playback', session.playback, calls),
      gate: recording('gate', session.gate, calls),
      get ended(): boolean {
        calls.push('ended');
        return session.ended;
      },
      paused: () => {
        calls.push('paused');
        return session.paused();
      },
      setPaused: (next: boolean) => {
        calls.push('setPaused');
        session.setPaused(next);
      },
      end: () => {
        calls.push('end');
        session.end();
      },
    });
    return wrapped;
  };
  return {
    prompts: flow.prompts,
    started(session) {
      flow.started(view(session));
    },
    key(key, session) {
      flow.key(key, view(session));
    },
    digitsCollected(entry, session) {
      flow.digitsCollected(entry, view(session));
    },
    speech(spoken, session) {
      flow.speech(spoken, view(session));
    },
    consented(confirmation, session) {
      flow.consented(confirmation, view(session));
    },
    confirmationEnded(confirmation, reason, session) {
      flow.confirmationEnded(confirmation, reason, view(session));
    },
    gateKey(result, pending, session) {
      flow.gateKey?.(result, pending, view(session));
    },
    ended(source, session) {
      flow.ended(source, view(session));
    },
  };
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: TestResolver;
}

/** A staffed call with the test's resolver; with `record`, every call through the session is kept. */
async function call(record?: string[]): Promise<Call> {
  const resolver = testResolver();
  const h =
    record === undefined
      ? await staffedCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({
          flow: (deps) =>
            recordingSession(
              createConversationFlow(deps, { ...conversationParts(deps), resolver }),
              record,
            ),
        });
  return { h, resolver };
}

/** The keypad menu drafts the removal of instant coffee, and its readback is heard to the end. */
async function removalArmed(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.armReadback();
  const pending = h.callSession.gate.pending();
  expect(pending?.subject.kind, 'a draft waits for its key').toBe('draft');
  expect(pending?.state, 'its readback was heard to the end').toBe('armed');
  h.fresh();
}

/** The removal of instant coffee is sent; 6 offers to withdraw it, heard to the end. */
async function offerArmed(h: ConversationHarness): Promise<void> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  expect(h.fakes.request.open(), 'an open request').not.toBeNull();
  h.press('6');
  await h.settle();
  await h.armReadback();
  const pending = h.callSession.gate.pending();
  expect(pending?.subject.kind, 'the offer to withdraw waits for its key').toBe('withdrawal');
  expect(pending?.state, 'the offer was heard to the end').toBe('armed');
  h.fresh();
}

function coffeeLine(h: ConversationHarness): LineId {
  const line = h.fakes.register.line('COF-I');
  if (line === null) throw new Error('No instant coffee is on the bill.');
  return line.lineId;
}

/** The steps the conversation logged as failed, oldest first. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** The facade calls since `mark` that send or withdraw a request. */
function sendsAndWithdrawals(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls
    .slice(mark)
    .map((made) => made.method)
    .filter((method) => method === 'request.submit' || method === 'request.withdraw');
}

/** A line said after a refusal, with what the test sets up for it. */
interface RefusalLine {
  readonly what: string;
  readonly setUp: (h: ConversationHarness) => Promise<void>;
  readonly answer: (h: ConversationHarness) => Resolution;
  /** True for a question back the resolver marks as belonging to a change. */
  readonly marked: boolean;
  readonly words: string;
  /** The question that is read again after the line. */
  readonly question: string;
  /** What a 1 does once that question was heard to its end. */
  readonly one: 'request.submit' | 'request.withdraw';
}

const REFUSAL_LINES: readonly RefusalLine[] = [
  {
    what: "the resolver's refusal of a quantity out of range, with the removal armed",
    setUp: removalArmed,
    answer: () => OUT_OF_RANGE_REFUSAL,
    marked: false,
    words: OUT_OF_RANGE,
    question: REMOVAL_QUESTION,
    one: 'request.submit',
  },
  {
    what: "the draft dialog's refusal of the quantity the bill already shows, with the removal armed",
    setUp: removalArmed,
    answer: (h) => ({
      kind: 'change',
      change: { lineId: coffeeLine(h), proposal: { kind: 'setQuantity', quantity: 2 } },
    }),
    marked: false,
    words: NO_CHANGE,
    question: REMOVAL_QUESTION,
    one: 'request.submit',
  },
  {
    what: 'the open-request line said in place of a question back, with the offer to withdraw armed',
    setUp: offerArmed,
    answer: (h) => {
      const line = h.fakes.register.line('COF-I');
      if (line === null) throw new Error('No instant coffee is on the bill.');
      return { kind: 'clarify', question: { kind: 'howManyRemain', item: line.item } };
    },
    marked: true,
    words: REQUEST_OPEN,
    question: OFFER_QUESTION,
    one: 'request.withdraw',
  },
];

/** The test's resolver gives the line's answer to the next utterance. */
function answerWith(current: Call, line: RefusalLine): void {
  const resolution = line.answer(current.h);
  if (line.marked) current.resolver.mark(resolution);
  current.resolver.next = resolution;
}

describe('[T06] a refusal is one line, worded as it is sent, and the question comes after it', () => {
  it.each([
    {
      // The refusal is the same once the removal is cancelled.
      what: 'a quantity out of range',
      refusal: OUT_OF_RANGE_REFUSAL,
      whileWaiting: OUT_OF_RANGE,
      onceCancelled: OUT_OF_RANGE,
    },
    {
      // Once the removal is cancelled, how to ask for help as well, in words: no key is named.
      what: 'something the call cannot help with',
      refusal: UNSUPPORTED,
      whileWaiting: CANNOT_HELP,
      onceCancelled: CANNOT_HELP_SAY_HELP,
    },
  ])(
    '[T06] $what: the line is queued once, with one render function, worded with the removal waiting as it waits, and once 2 has cancelled the removal as if nothing waited',
    async ({ refusal, whileWaiting, onceCancelled }) => {
      const { h, resolver } = await call();
      await removalArmed(h);
      resolver.next = refusal;
      const queued = h.queued.length;

      h.speak('Sing me a song.');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears').toEqual([whileWaiting, REMOVAL_QUESTION]);
      const lines = h.queued.slice(queued);
      expect(
        lines.map((line) => line.priority),
        'the lines queued for the words',
      ).toEqual(['answer']);
      const [line] = lines;
      if (line === undefined) throw new Error('No line was queued.');
      expect(line.render(), 'the line, worded again').toBe(whileWaiting);

      h.press('2');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what 2 gets').toEqual([CANCELLED]);
      expect(line.render(), 'the line, worded once the removal is cancelled').toBe(onceCancelled);
    },
  );

  it.each([
    {
      what: 'the line that the call cannot help',
      refusal: UNSUPPORTED,
      armed: [CANNOT_HELP, REMOVAL_QUESTION],
    },
    {
      what: 'a quantity out of range',
      refusal: OUT_OF_RANGE_REFUSAL,
      armed: [OUT_OF_RANGE, REMOVAL_QUESTION],
    },
  ])(
    '[T06] $what with the removal armed, then the lane ends and the confirmation with it: the call says the words to pair again and ends, with nothing sent, and a spoken repeat after the end gets nothing said',
    async ({ refusal, armed }) => {
      const { h, resolver } = await call();
      await removalArmed(h);
      resolver.next = refusal;
      h.speak('Actually, wait.');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears for the words').toEqual(armed);

      // The lane's end ends the confirmation, and the call says the words to pair again and ends.
      h.fakes.pairing.deliver({
        kind: 'announcement',
        announcement: { kind: 'laneEnded', reason: 'laneCancelled' },
      });
      await h.settle(TURN_MS);
      expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
      expect(h.fresh(), 'what is said as the lane ends').toEqual([
        'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.',
      ]);
      expect(
        h.types().filter((type) => type === 'end'),
        'the end of the call',
      ).toHaveLength(1);
      expect(h.types().at(-1), 'the last message').toBe('end');
      expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);

      resolver.next = { kind: 'repeat' };
      h.speak('Say that again.');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the repeat says').toEqual([]);
    },
  );
});

describe('[T06] what must hold after a refusal while a confirmation waits', () => {
  it.each(REFUSAL_LINES)(
    '[T06] $what: the turn counts as worked out and the question comes again; a 1 pressed as soon as it is sent does nothing, and two after it was heard to its end act once',
    async (line) => {
      const current = await call();
      const { h } = current;
      await line.setUp(h);
      answerWith(current, line);
      const mark = h.fakes.calls.length;
      const before = h.turns.length;

      h.speak('Actually, wait.');
      await h.settle();
      expect(h.fresh(), 'what the caller hears').toEqual([line.words, line.question]);
      const spoken = h.turns[before];
      expect(
        spoken !== undefined && h.understood.includes(spoken.turn),
        'the turn was reported as worked out',
      ).toBe(true);
      expect(h.callSession.gate.pending()?.state, 'the confirmation').toBe('reading');

      h.press('1');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what a 1 gets while it is read').toEqual([
        line.one === 'request.withdraw' ? OFFER_TOO_EARLY : TOO_EARLY,
      ]);
      expect(sendsAndWithdrawals(h, mark), 'what that 1 did').toEqual([]);

      await h.armReadback();
      h.press('1');
      h.press('1');
      await h.settle(TURN_MS);
      expect(sendsAndWithdrawals(h, mark), 'what the 1 did').toEqual([line.one]);
    },
  );

  it.each(REFUSAL_LINES)(
    '[T06] $what: worded again, the line asks the call’s session only whether speech is paused, changes nothing through a facade, and leaves the confirmation as it was',
    async (line) => {
      const calls: string[] = [];
      const current = await call(calls);
      const { h } = current;
      await line.setUp(h);
      answerWith(current, line);
      const queued = h.queued.length;

      h.speak('Actually, wait.');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears').toEqual([line.words, line.question]);
      const [said] = h.queued.slice(queued);
      if (said === undefined) throw new Error('No line was queued.');
      const pending = h.callSession.gate.pending();
      const made = h.fakes.calls.length;
      const trace = h.trace.length;

      calls.length = 0;
      expect(said.render(), 'the line, worded again').toBe(line.words);
      // Whether speech is paused is read as a line is sent, for a sentence with a key or with
      // words; nothing else is asked of the session.
      expect(
        calls.filter((made) => made !== 'paused'),
        'what wording the line asked of the session',
      ).toEqual([]);
      expect(h.fakes.calls.length, 'facade steps that change something').toBe(made);
      expect(h.trace.length, 'sends and withdrawals').toBe(trace);
      expect(h.callSession.gate.pending(), 'the confirmation').toEqual(pending);
    },
  );

  it.each<{
    readonly what: string;
    readonly words: string;
    readonly intent: Intent;
    /** What the call says of the rest of the sentence, before the refusal. */
    readonly before: readonly string[];
    readonly refusal: string;
  }>([
    {
      what: 'two things at a time, the first about an item that is not on the bill',
      words: 'Remove the filter coffee and make the coffee one.',
      // The filter coffee is the first item of the store without a line, the coffee the first line.
      intent: {
        kind: 'several',
        questions: [],
        requests: [
          { kind: 'removeDraft', ref: 's1' },
          { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1 },
        ],
      },
      before: [
        'I take one request at a time. Please ask again afterwards about the quantity of instant coffee.',
      ],
      refusal: FILTER_NOT_ON_BILL,
    },
    {
      what: 'something the call cannot help with',
      words: 'Sing me a song.',
      intent: { kind: 'unsupported' },
      before: [],
      refusal: CANNOT_HELP,
    },
  ])(
    '[T06] $what: neither the refusal nor the question ever reaches the model: the next words go to it with no part of them, and one 1 sends the removal once its question, read again after each answer, was heard to its end',
    async ({ words, intent, before, refusal }) => {
      const h = await staffedCall();
      const contexts: IntentContext[] = [];
      const propose = h.intents.propose.bind(h.intents);
      h.intents.propose = (context, signal) => {
        contexts.push(context);
        return propose(context, signal);
      };
      await removalArmed(h);
      h.intents.script(words, { kind: 'intent', intent });
      h.speak(words);
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears').toEqual([...before, refusal, REMOVAL_QUESTION]);
      const mark = h.fakes.calls.length;
      /** A 1 before the new reading has been heard to its end sends nothing. */
      const tooEarly = async (): Promise<void> => {
        h.press('1');
        await h.settle(TURN_MS);
        expect(h.fresh(), 'what a 1 gets while it is read').toEqual([TOO_EARLY]);
        expect(sendsAndWithdrawals(h, mark), 'what that 1 did').toEqual([]);
        await h.armReadback();
      };
      await tooEarly();

      const asked = contexts.length;
      h.intents.script('What is the total?', {
        kind: 'intent',
        intent: { kind: 'query', field: 'total' },
      });
      h.speak('What is the total?');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'the answer').toEqual([
        queryAnswer(h.fakes.query.view(), { field: 'total' }),
        REMOVAL_QUESTION,
      ]);
      expect(
        contexts.slice(asked).map((context) => context.utterance),
        'what the model was asked about',
      ).toEqual(['What is the total?']);
      const sent = JSON.stringify(contexts);
      expect(sent, 'what the model was sent').not.toContain('still waiting');
      expect(sent, 'what the model was sent').not.toContain('Press 1');
      expect(sent, 'what the model was sent').not.toContain('Ask the cashier');

      await tooEarly();
      h.press('1');
      await h.settle(TURN_MS);
      expect(sendsAndWithdrawals(h, mark), 'what the 1 did').toEqual(['request.submit']);
    },
  );
});

describe('[T06] a refusal while a confirmation waits asks the draft dialog nothing about what waits', () => {
  it.each([
    { what: 'would give nothing for it', throws: false },
    { what: 'would throw when asked', throws: true },
  ])(
    '[T06] a draft dialog that $what: it is not asked; the line that the call cannot help without a key, naming nothing still waiting, then the question again, with no failed step, and the turn reported',
    async ({ throws }) => {
      const failed: string[] = [];
      const resolver = testResolver();
      let asked = 0;
      const h = await staffedCall({
        parts: (real) => ({
          ...real,
          resolver,
          draft: Object.assign({}, real.draft, {
            waiting: () => {
              asked += 1;
              if (throws) throw new Error('The draft dialog cannot say.');
              return null;
            },
          }),
        }),
      });
      await removalArmed(h);
      resolver.next = UNSUPPORTED;
      const logged = failedSteps(h).length;
      const before = h.turns.length;

      h.speak('Sing me a song.');
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears').toEqual([CANNOT_HELP, REMOVAL_QUESTION]);
      expect(failedSteps(h).slice(logged), 'the steps logged as failed').toEqual(failed);
      expect(asked, 'times the draft dialog was asked what waits').toBe(0);
      const spoken = h.turns[before];
      expect(
        spoken !== undefined && h.understood.includes(spoken.turn),
        'the turn was reported as worked out',
      ).toBe(true);
    },
  );
});

describe('[T06] the draft dialog’s refusal of a new change while the removal is armed', () => {
  interface DraftRefused {
    readonly reason: DraftRefusal;
    readonly words: string;
  }

  /** A reason the draft service has no words for, as a newer service might give. */
  const UNNAMED_REASON = 'notADraftRefusal' as unknown as DraftRefusal;

  const DRAFT_REFUSED: readonly DraftRefused[] = [
    { reason: 'requestOpen', words: REQUEST_OPEN },
    { reason: 'unavailable', words: 'I cannot check the bill right now.' },
    { reason: UNNAMED_REASON, words: 'Nothing was sent.' },
  ];

  /** The reasons for which the removal that waits could not be sent either. */
  const NO_CHECKOUT: readonly DraftRefused[] = [
    { reason: 'notLinked', words: 'This call is not connected to a checkout. Nothing was sent.' },
    { reason: 'basketClosed', words: 'The checkout is closed. Nothing was sent.' },
  ];

  /** A staffed call whose draft facade refuses every new draft for the reason set, once set. */
  async function callWhereDraftsAreRefused(): Promise<{
    readonly h: ConversationHarness;
    readonly resolver: TestResolver;
    readonly refuse: (reason: DraftRefusal) => void;
  }> {
    const resolver = testResolver();
    let refusal: DraftRefusal | null = null;
    const h = await staffedCall({
      parts: (real, deps) => {
        const drafts = deps.facades.draft;
        const facades: VoiceFacades = {
          ...deps.facades,
          draft: {
            ...drafts,
            create: (lineId, proposal) =>
              refusal === null ? drafts.create(lineId, proposal) : err(refusal),
          },
        };
        return { ...real, resolver, draft: createDraftDialog({ ...deps, facades }) };
      },
    });
    return {
      h,
      resolver,
      refuse: (reason) => {
        refusal = reason;
      },
    };
  }

  /** The removal is armed, and then a new change is asked for and refused for this reason. */
  async function newChangeRefused(reason: DraftRefusal): Promise<{
    readonly h: ConversationHarness;
    /** The removal as it waited before the new change. */
    readonly pending: Confirmation;
  }> {
    const { h, resolver, refuse } = await callWhereDraftsAreRefused();
    await removalArmed(h);
    const pending = h.callSession.gate.pending();
    if (pending === null) throw new Error('Nothing is pending.');
    refuse(reason);
    resolver.next = {
      kind: 'change',
      change: { lineId: coffeeLine(h), proposal: { kind: 'setQuantity', quantity: 3 } },
    };
    h.speak('Make the coffee three.');
    return { h, pending };
  }

  it.each(NO_CHECKOUT)(
    '[T06] refused as $reason: $words; that line alone, the same removal waits on as it was, and the turn is reported with no reason',
    async ({ reason, words }) => {
      const { h, pending } = await newChangeRefused(reason);
      // Shorter than the silence after which an armed question is read again.
      await h.settle(SILENCE_MS - 1_000);
      expect(h.fresh(), 'what the caller hears').toEqual([words]);
      expect(h.callSession.gate.pending(), 'the removal waiting').toEqual(pending);
      expect(pending.state, 'the removal').toBe('armed');
      expect(h.understood, 'the turn, reported as worked out').toContain(h.turns.at(-1)?.turn);
    },
  );

  it.each(DRAFT_REFUSED)(
    '[T06] refused as $reason: $words; the same removal waits on, and its question comes again',
    async ({ reason, words }) => {
      const { h, pending } = await newChangeRefused(reason);
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the caller hears').toEqual([words, REMOVAL_QUESTION]);
      const waiting = h.callSession.gate.pending();
      expect(waiting, 'the removal waiting').toEqual({
        ...pending,
        state: 'reading',
        utteranceId: waiting?.utteranceId,
      });
      expect(waiting?.utteranceId, 'its new reading').not.toBe(pending.utteranceId);
    },
  );
});

/** Said by the gate after the third interrupted readback: what to say, then the key. */
const STOPPED_LINE = STOPPED_REQUEST;
/** Said by itself as the source of the bill turns stale. */
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';
/** Said in place of a reading while the bill cannot be checked: no key, as no answer has failed. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** Said when an offer ends whose request changed since it was offered, here in answer to speech. */
const STATUS_CHANGED =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';

/** How long the gate waits after the caller cut in or spoke before it reads the request again. */
function replayWaitMs(h: ConversationHarness): number {
  return Math.max(REPLAY_HOLD_LIMIT_MS, h.config.timing.alertQuietMs);
}

describe('[T06] a refusal while what waits counts as being read, though the gate’s state says otherwise', () => {
  it('[T06] the removal cut into three times, then a 7 whose reading is withheld as the bill cannot be checked: a quantity out of range gets the refusal alone, with no reminder, and the line said in place of the reading follows by itself; nothing is sent', async () => {
    const { h, resolver } = await call();
    h.press('#');
    h.press('1');
    h.press('2');
    await h.settle();
    const first = h.callSession.gate.pending();
    const reading = h.tracker.sent().find((sent) => sent.id === first?.utteranceId)?.text;
    if (reading === undefined) throw new Error('No readback was sent.');
    h.fresh();

    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      h.interrupt();
      await h.settle(replayWaitMs(h));
    }
    expect(h.fresh(), 'the replays, then the stopped line').toEqual([
      reading,
      reading,
      STOPPED_LINE,
    ]);
    h.fakes.register.setAvailability('stale');
    await h.settle();
    h.press('7');
    await h.settle();
    expect(
      h.fresh(),
      'the feed-loss notice, then what 7 says once the bill cannot be checked',
    ).toEqual([FEED_LOSS, WITHHELD]);
    const withheld = h.callSession.gate.pending();
    if (withheld === null) throw new Error('No confirmation is pending.');
    // By the gate's state alone the replays are stopped: no reading in flight, at the limit.
    expect(withheld.utteranceId, 'a reading in flight').toBeNull();
    expect(withheld.interruptions, 'the interrupted readbacks').toBe(MAX_INTERRUPTED_READBACKS);

    resolver.next = OUT_OF_RANGE_REFUSAL;
    const mark = h.fakes.calls.length;
    h.speak('Make the coffee a hundred.');
    await h.settle(replayWaitMs(h));
    expect(h.fresh(), 'the refusal, then the line said in place of the reading').toEqual([
      OUT_OF_RANGE,
      WITHHELD,
    ]);
    expect(sendsAndWithdrawals(h, mark), 'sends').toEqual([]);
    expect(h.fakes.requests.sent(), 'requests sent').toEqual([]);
  });

  /** The offer to withdraw is heard to the end, then its request changes before the call hears of it. */
  async function offerOutOfDate(h: ConversationHarness): Promise<void> {
    await offerArmed(h);
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    h.fakes.requests.update(open.requestId, { version: VersionSchema.parse(open.version + 1) });
    await h.settle();
    expect(h.fresh(), 'said as the request changed').toEqual([]);
    expect(h.callSession.gate.pending()?.state, 'the gate’s state').toBe('armed');
  }

  it('[T06] the offer to withdraw heard to the end, then its request changed before the call heard of it: a quantity out of range gets the refusal, and its question, asked again, ends the offer at once, since its request no longer stands as offered; no key withdraws anything after that', async () => {
    const { h, resolver } = await call();
    await offerOutOfDate(h);

    resolver.next = OUT_OF_RANGE_REFUSAL;
    const mark = h.fakes.calls.length;
    h.speak('Make the coffee a hundred.');
    await h.settle(TURN_MS);
    expect(h.callSession.gate.pending(), 'the offer').toBeNull();
    expect(h.fresh(), 'what the caller hears').toEqual([OUT_OF_RANGE, STATUS_CHANGED]);

    h.press('1');
    await h.settle(TURN_MS);
    expect(sendsAndWithdrawals(h, mark), 'withdrawals').toEqual([]);
  });

  it('[T06] the same offer: something the call cannot do has its question asked again too, which ends the offer at once; the caller hears both, and nothing is withdrawn', async () => {
    const { h, resolver } = await call();
    await offerOutOfDate(h);

    resolver.next = UNSUPPORTED;
    const mark = h.fakes.calls.length;
    h.speak('Sing me a song.');
    await h.settle(TURN_MS);
    expect(h.callSession.gate.pending(), 'the offer').toBeNull();
    expect(h.fresh(), 'what the caller hears').toEqual([
      "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and how your request stands. Say help for examples.",
      STATUS_CHANGED,
    ]);
    expect(sendsAndWithdrawals(h, mark), 'withdrawals').toEqual([]);
  });
});
