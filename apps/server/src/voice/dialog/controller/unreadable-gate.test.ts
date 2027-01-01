import { describe, expect, it } from 'vitest';

import type { CallFlow, FlowConsentGate, FlowSession } from '../../session/index.js';
import type { Resolution } from '../types.js';
import { createConversationFlow } from './index.js';
import {
  partsWithoutReading,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from './test-support.js';

/*
 * The recovery prompt when the consent gate cannot be read as the prompt is sent (docs/TRD.md,
 * section 9.4; docs/FEATURES.md, F04). The failure is logged once, and the keypad context decides
 * the words, as it names the confirmation last known to be pending. In a confirmation context the
 * prompt takes the words for a confirmation that waits, which name no key: "Sorry, I didn't catch
 * that." alone, or "You can use the keypad instead." alone. Its question is not read again for the
 * words then, since the call cannot tell that one waits. In any other context the prompt takes the
 * words for none pending. A question back is said without reading the gate: with the gate
 * unreadable as it is sent, it is said as ever, and nothing is logged. So is every refusal, but for
 * the line that the call cannot help, which reads the gate as it is sent, as the recovery prompt
 * does: with the gate unreadable, the failure is logged once and the keypad context decides the same
 * way. In a confirmation context that line is said alone; in any other it is said as for none
 * pending, the first time in a row with how to ask for help and no key. While the gate cannot be
 * read, the question is not read again after a refusal either. The draft dialog is never asked
 * what waits: the prompt has the same words whatever that dialog would say, and its question is
 * read again after them, as it is after every such prompt while the call knows that one waits.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee: the keypad
 * menu drafts its removal, or sends it, and then 6 offers to withdraw it. The conversation sees the
 * call's session through a stand-in whose gate cannot be read while the test says so; the gate
 * itself, and everything else, is the call's own. The resolver answers each utterance as the test
 * says, with no model.
 */

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;

const RECOVERY_WAITING = "Sorry, I didn't catch that.";
const KEYPAD_WAITING = 'You can use the keypad instead.';
/** The question of the removal, and of the offer to withdraw it, as the gate reads them. */
const REMOVAL_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
/** The offer after two questions back, whose line counts as the second failure in a row. */
const OFFER_QUESTION_WITH_KEYS =
  'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.';
/** With nothing waiting, the first time in a row: what to do or say, and no key. */
const RECOVERY_NOTHING_WAITING = "Sorry, I didn't catch that. Please say it again.";
const KEYPAD_NOTHING_WAITING =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';
const HOW_MANY = 'How many should remain?';
const CANNOT_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";

/** Whether the conversation's reads of the gate fail now. */
interface GateReads {
  fails: boolean;
}

/** The conversation over a view of the session whose gate cannot be read while `reads.fails`. */
function withUnreadableGate(flow: CallFlow, reads: GateReads): CallFlow {
  let wrapped: FlowSession | null = null;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => session.gate.begin(request),
      pending: () => {
        if (reads.fails) throw new Error('The gate cannot be read.');
        return session.gate.pending();
      },
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn, then) => {
        session.gate.understood(turn, then);
      },
    });
    wrapped = Object.freeze({
      handle: session.handle,
      turns: session.turns,
      input: session.input,
      speech: session.speech,
      playback: session.playback,
      gate,
      get ended(): boolean {
        return session.ended;
      },
      paused: () => session.paused(),
      setPaused: (next: boolean) => {
        session.setPaused(next);
      },
      end: () => {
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
    gateAnswer(result, pending, session) {
      flow.gateAnswer?.(result, pending, view(session));
    },
    ended(source, session) {
      flow.ended(source, view(session));
    },
  };
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: ScriptedResolver;
  readonly reads: GateReads;
}

async function call(): Promise<Call> {
  const reads: GateReads = { fails: false };
  const resolver = scriptedResolver();
  const h = await staffedCall({
    flow: (deps) =>
      withUnreadableGate(
        createConversationFlow(deps, { ...partsWithoutReading(deps), resolver }),
        reads,
      ),
  });
  return { h, resolver, reads };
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

/** Nothing waits for a key: the linked call as it starts. */
function nothingWaiting(h: ConversationHarness): Promise<void> {
  expect(h.callSession.gate.pending(), 'a confirmation').toBeNull();
  return Promise.resolve();
}

/** The steps the conversation logged as failed, oldest first. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** What one utterance led to. */
interface Answered {
  /** Every text the caller heard for it. */
  readonly said: readonly string[];
  /** The steps logged as failed meanwhile. */
  readonly failed: readonly unknown[];
  /** True when the gate was told the turn was worked out. */
  readonly reported: boolean;
}

/**
 * The caller speaks. With `unreadable`, the gate cannot be read from the moment the words have
 * arrived until their answer has been said.
 */
async function answered(
  { h, resolver, reads }: Call,
  resolution: Resolution,
  unreadable: boolean,
): Promise<Answered> {
  resolver.next = resolution;
  h.fresh();
  const logged = failedSteps(h).length;
  const before = h.turns.length;
  h.speak('Actually, wait.');
  reads.fails = unreadable;
  await h.settle();
  reads.fails = false;
  await h.settle(TURN_MS);
  const spoken = h.turns[before];
  if (spoken === undefined) throw new Error('The words did not reach the conversation.');
  return {
    said: h.fresh(),
    failed: failedSteps(h).slice(logged),
    reported: h.understood.includes(spoken.turn),
  };
}

interface Case {
  readonly what: string;
  readonly setUp: (h: ConversationHarness) => Promise<void>;
  readonly resolution: Resolution;
  readonly words: string;
}

const CASES: readonly Case[] = [
  {
    what: 'a draft waits for its key and the model times out',
    setUp: removalArmed,
    resolution: { kind: 'recover', reason: 'timeout' },
    words: RECOVERY_WAITING,
  },
  {
    what: 'a draft waits for its key and a second question back would be needed',
    setUp: removalArmed,
    resolution: { kind: 'recover', reason: 'clarificationLimit' },
    words: KEYPAD_WAITING,
  },
  {
    what: 'the offer to withdraw waits and the model is unavailable',
    setUp: offerArmed,
    resolution: { kind: 'recover', reason: 'unavailable' },
    words: RECOVERY_WAITING,
  },
  {
    what: 'the offer to withdraw waits and a second question back would be needed',
    setUp: offerArmed,
    resolution: { kind: 'recover', reason: 'clarificationLimit' },
    words: KEYPAD_WAITING,
  },
  {
    what: 'nothing waits for a key and the reply cannot be used',
    setUp: nothingWaiting,
    resolution: { kind: 'recover', reason: 'invalid' },
    words: RECOVERY_NOTHING_WAITING,
  },
  {
    what: 'nothing waits for a key and a second question back would be needed',
    setUp: nothingWaiting,
    resolution: { kind: 'recover', reason: 'clarificationLimit' },
    words: KEYPAD_NOTHING_WAITING,
  },
];

describe('[T06] the recovery prompt when the gate cannot be read as it is sent', () => {
  it.each(CASES)(
    '[T06] $what: the words the keypad context gives, the failure logged once, the turn not reported, and nothing sent or withdrawn',
    async ({ setUp, resolution, words }) => {
      const current = await call();
      const { h } = current;
      await setUp(h);
      const waiting = h.callSession.gate.pending();
      const calls = h.fakes.calls.length;

      const result = await answered(current, resolution, true);
      expect(result.said, 'what the caller hears').toEqual([words]);
      expect(result.failed, 'the steps logged as failed').toEqual(['gate']);
      expect(result.reported, 'the turn was reported as worked out').toBe(false);
      expect(h.callSession.gate.pending(), 'the confirmation waiting').toEqual(waiting);
      expect(
        h.fakes.calls.slice(calls).map((made) => made.method),
        'sends and withdrawals',
      ).not.toContain('request.submit');
      expect(
        h.fakes.calls.slice(calls).map((made) => made.method),
        'sends and withdrawals',
      ).not.toContain('request.withdraw');
    },
  );

  it('[T06] once the gate can be read again, the question of the confirmation is read again after the next prompt, and nothing is logged', async () => {
    const current = await call();
    await removalArmed(current.h);
    const unread = await answered(current, { kind: 'recover', reason: 'timeout' }, true);
    expect(unread.said, 'what the caller hears with the gate unreadable').toEqual([
      RECOVERY_WAITING,
    ]);
    const read = await answered(current, { kind: 'recover', reason: 'timeout' }, false);
    expect(read.said, 'what the caller hears with the gate readable').toEqual([
      RECOVERY_WAITING,
      REMOVAL_QUESTION,
    ]);
    expect(read.failed, 'the steps logged as failed').toEqual([]);
  });
});

describe('[T06] a question back is said without reading the gate; the line that the call cannot help reads it as it is sent', () => {
  it('[T06] a question back while a draft waits, with the gate unreadable as it is sent: the question as ever, nothing logged, and the turn not reported', async () => {
    const current = await call();
    const { h } = current;
    await removalArmed(h);
    const coffee = h.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('No instant coffee is on the bill.');
    const result = await answered(
      current,
      { kind: 'clarify', question: { kind: 'howManyRemain', item: coffee.item } },
      true,
    );
    expect(result.said, 'what the caller hears').toEqual([HOW_MANY]);
    expect(result.failed, 'the steps logged as failed').toEqual([]);
    expect(result.reported, 'the turn was reported as worked out').toBe(false);
  });

  it('[T06] nothing waits for a key, then a refusal with the gate unreadable as it is sent: the refusal as ever, the failure logged once, and the turn reported', async () => {
    const current = await call();
    const result = await answered(
      current,
      { kind: 'refuse', reason: 'unsupported', item: null },
      true,
    );
    expect(result.said, 'what the caller hears').toEqual([CANNOT_HELP]);
    expect(result.failed, 'the steps logged as failed').toEqual(['gate']);
    expect(result.reported, 'the turn was reported as worked out').toBe(true);
  });
});

/** The line that the call cannot help, while a confirmation waits for its key. */
const CANNOT_HELP_WHILE_WAITING = "I can't help with that.";
const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const NOT_A_REQUEST = 'I did not take that as a request. Nothing was sent.';

interface RefusalCase {
  readonly what: string;
  readonly setUp: (h: ConversationHarness) => Promise<void>;
  readonly resolution: Resolution;
  readonly words: string;
  /** The steps logged as failed: only the line that the call cannot help reads the gate. */
  readonly failed: readonly string[];
}

const REFUSAL_CASES: readonly RefusalCase[] = [
  {
    what: 'a draft waits for its key and the call cannot help',
    setUp: removalArmed,
    resolution: { kind: 'refuse', reason: 'unsupported', item: null },
    words: CANNOT_HELP_WHILE_WAITING,
    failed: ['gate'],
  },
  {
    what: 'a draft waits for its key and a quantity is out of range',
    setUp: removalArmed,
    resolution: { kind: 'refuse', reason: 'quantityOutOfRange', item: null },
    words: OUT_OF_RANGE,
    failed: [],
  },
  {
    what: 'the offer to withdraw waits and the words are no request',
    setUp: offerArmed,
    resolution: { kind: 'refuse', reason: 'notARequest', item: null },
    words: NOT_A_REQUEST,
    failed: [],
  },
];

describe('[T06] a refusal while a confirmation waits, with the gate unreadable as it is sent', () => {
  it.each(REFUSAL_CASES)(
    '[T06] $what: the refusal alone, naming nothing still waiting, and the line that the call cannot help said alone; the failed read of the gate logged once where there is one, the turn reported, and nothing sent or withdrawn',
    async ({ setUp, resolution, words, failed }) => {
      const current = await call();
      const { h } = current;
      await setUp(h);
      const waiting = h.callSession.gate.pending();
      const calls = h.fakes.calls.length;

      const result = await answered(current, resolution, true);
      expect(result.said, 'what the caller hears').toEqual([words]);
      expect(result.failed, 'the steps logged as failed').toEqual(failed);
      expect(result.reported, 'the turn was reported as worked out').toBe(true);
      expect(h.callSession.gate.pending(), 'the confirmation waiting').toEqual(waiting);
      expect(
        h.fakes.calls.slice(calls).map((made) => made.method),
        'sends and withdrawals',
      ).not.toContain('request.submit');
      expect(
        h.fakes.calls.slice(calls).map((made) => made.method),
        'sends and withdrawals',
      ).not.toContain('request.withdraw');
    },
  );

  it('[T06] once the gate can be read again, the question comes again after the next refusal, and nothing is logged; a 1 before that was heard sends nothing, and one 1 after it sends the removal', async () => {
    const current = await call();
    const { h } = current;
    await removalArmed(h);
    const refusal: Resolution = { kind: 'refuse', reason: 'quantityOutOfRange', item: null };
    const unread = await answered(current, refusal, true);
    expect(unread.said, 'what the caller hears with the gate unreadable').toEqual([OUT_OF_RANGE]);
    const read = await answered(current, refusal, false);
    expect(read.said, 'what the caller hears with the gate readable').toEqual([
      OUT_OF_RANGE,
      REMOVAL_QUESTION,
    ]);
    expect(read.failed, 'the steps logged as failed').toEqual([]);
    expect(read.reported, 'the turn was reported as worked out').toBe(true);

    h.press('1');
    await h.settle(TURN_MS);
    expect(h.fakes.requests.sent(), 'requests sent before the question was heard').toEqual([]);
    await h.armReadback();
    h.press('1');
    await h.settle(TURN_MS);
    expect(h.fakes.requests.sent(), 'requests sent').toHaveLength(1);
  });
});

/**
 * A conversation whose draft dialog would give no state for the confirmation waiting, or throw, if
 * it were asked what waits. `asked` counts the times it was.
 */
async function callWhereDialogGivesNothing(
  throws: boolean,
): Promise<Call & { readonly asked: () => number }> {
  const resolver = scriptedResolver();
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
  return { h, resolver, reads: { fails: false }, asked: () => asked };
}

interface FallbackCase {
  readonly what: string;
  readonly throws: boolean;
  readonly setUp: (h: ConversationHarness) => Promise<void>;
  readonly resolution: Resolution;
  /** The prompt, then the question read again. */
  readonly heard: readonly string[];
  readonly failed: readonly string[];
}

const FALLBACK_CASES: readonly FallbackCase[] = [
  {
    what: 'a draft waits for its key, the draft dialog would give no state for it, and the model times out',
    throws: false,
    setUp: removalArmed,
    resolution: { kind: 'recover', reason: 'timeout' },
    heard: [RECOVERY_WAITING, REMOVAL_QUESTION],
    failed: [],
  },
  {
    what: 'a draft waits for its key, asking the draft dialog would throw, and the model times out',
    throws: true,
    setUp: removalArmed,
    resolution: { kind: 'recover', reason: 'timeout' },
    heard: [RECOVERY_WAITING, REMOVAL_QUESTION],
    failed: [],
  },
  {
    what: 'the offer to withdraw waits, the draft dialog would give no state for it, and a second question back would be needed',
    throws: false,
    setUp: offerArmed,
    resolution: { kind: 'recover', reason: 'clarificationLimit' },
    heard: [KEYPAD_WAITING, OFFER_QUESTION_WITH_KEYS],
    failed: [],
  },
  {
    what: 'the offer to withdraw waits, asking the draft dialog would throw, and a second question back would be needed',
    throws: true,
    setUp: offerArmed,
    resolution: { kind: 'recover', reason: 'clarificationLimit' },
    heard: [KEYPAD_WAITING, OFFER_QUESTION_WITH_KEYS],
    failed: [],
  },
];

describe('[T06] the recovery prompt while a confirmation waits asks the draft dialog nothing about what waits', () => {
  it.each(FALLBACK_CASES)(
    '[T06] $what: the dialog is not asked; the words for a confirmation that waits, which name no key, then its question again, with no failed step: a 1 then sends and withdraws nothing, as that reading has not been heard',
    async ({ throws, setUp, resolution, heard, failed }) => {
      const current = await callWhereDialogGivesNothing(throws);
      const { h } = current;
      await setUp(h);
      const calls = h.fakes.calls.length;
      const result = await answered(current, resolution, false);
      expect(result.said, 'what the caller hears').toEqual(heard);
      expect(result.failed, 'the steps logged as failed').toEqual(failed);
      expect(current.asked(), 'times the draft dialog was asked what waits').toBe(0);
      expect(h.callSession.gate.pending()?.state, 'the confirmation').toBe('reading');
      h.press('1');
      await h.settle(TURN_MS);
      const made = h.fakes.calls.slice(calls).map(({ method }) => method);
      expect(made, 'sends and withdrawals').not.toContain('request.submit');
      expect(made, 'sends and withdrawals').not.toContain('request.withdraw');
    },
  );
});
