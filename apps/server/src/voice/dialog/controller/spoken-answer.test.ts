import { DraftIdSchema, type Request } from '@hear-my-cart/contracts';
import { err } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import { createFailClosedPlaybackTracker, type FlowSession } from '../../session/index.js';
import { ANSWER_AWAITED_MS, SILENCE_MS } from '../../session/call/silence.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  piece,
  prompt,
  type Wire,
} from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { createDraftDialog } from '../draft/index.js';
import { callCommand, yesNo } from '../spoken/index.js';
import type { SoloDialog } from '../solo/index.js';
import type { DialogDeps, Resolution } from '../types.js';
import { createConversationFlow } from './index.js';
import { JUST_ANSWERED_MS } from './just-answered.js';
import {
  CANNOT_HELP_REQUEST_OPEN,
  COFFEE,
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  RICE,
  coalesceMs,
  draftRemoval,
  hearToTheEnd,
  holdWaitMs,
  lineOf,
  offerWithdrawal,
  pendingOf,
  quietMs,
  sendRemoval,
  stageOf,
  stopReplays,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  GUARD_MS,
  partsWithoutReading,
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * A spoken yes or no to a request that waits for its answer, on a whole call (docs/FEATURES.md, F05
 * and section 6.5; docs/TEST_PLAN.md, T06). What the consent gate takes and refuses is tested beside
 * it (session/gate/spoken-answer.test.ts), and what the session offers it beside the session
 * (session/call/spoken-answer.test.ts). Here: that a yes sends or withdraws from the one place that a
 * 1 does; what the caller hears for every answer; that the question is read again after words that
 * asked for nothing, and when the caller asks for it; how a yes and a no are told from the answer to
 * a question that the call has asked back; and that no model is asked about any of them.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * with the fake facades and a real call session, whose tracker says that a reading was heard to its
 * end only when the test says so (`hearToTheEnd`). A caller answers as on a phone: the platform tells
 * when the voice was first heard, and then hands over the words (`utter`).
 */

const REMOVAL =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const YES_OR_NO = 'Please say yes or no.';
const UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
const CANNOT_TELL =
  'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.';
const CANNOT_HELP = "I can't help with that.";
/** The same refusal with nothing waiting, the first time in a row: how to ask for help, no key. */
const CANNOT_HELP_FIRST = `${CANNOT_HELP} I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.`;
const SORRY = "Sorry, I didn't catch that.";
const HOW_MANY = 'How many should remain?';
const SAY_AGAIN = 'I did not catch that. Please say it again.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
/** Said by itself as the register stops sending the bill, and after three platform errors in a row. */
const NO_BILL_DETAILS =
  'There is a connection problem. I cannot give current bill details right now.';
/** Said in place of a draft's reading while the bill cannot be checked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The same with its keys, once two answers in a row came to nothing. */
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };
const STATUS: Resolution = { kind: 'status' };
const HELP: Resolution = { kind: 'help' };
const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const TIMEOUT: Resolution = { kind: 'recover', reason: 'timeout' };

/** What waits for the caller's answer, and what the call says and does about it. */
interface Waits {
  readonly what: string;
  /** Brings a call to it: its question has been sent, and is being read. */
  readonly open: (h: ConversationHarness) => Promise<void>;
  readonly question: string;
  /** The same, once the keys are due. */
  readonly withKeys: string;
  /** Said before the question for a yes that did not count. */
  readonly notCounted: string;
  /** Said in its place for a yes that may have come too early. */
  readonly maybeEarly: string;
  /** Said for a key while the question is read. */
  readonly tooEarly: string;
  /** Said for a no. */
  readonly cancelled: string;
  /** The step that a consent takes, once. */
  readonly step: 'facade request.submit' | 'facade request.withdraw';
  /** How the request stands once a consent was acted on. */
  readonly after: 'QUEUED' | 'WITHDRAWN';
}

const DRAFT: Waits = {
  what: 'a request',
  open: async (h) => {
    await draftRemoval(h);
  },
  question: REMOVAL,
  withKeys:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.',
  notCounted: 'Nothing was sent yet. Let me ask again.',
  maybeEarly: 'That may have come too early, so nothing was sent. Let me ask again.',
  tooEarly: 'That key came too early, so it did not count. Nothing was sent.',
  cancelled: 'Request cancelled. Nothing was sent.',
  step: 'facade request.submit',
  after: 'QUEUED',
};

const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  open: async (h) => {
    await sendRemoval(h);
    await offerWithdrawal(h);
  },
  question: OFFER,
  withKeys:
    'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.',
  notCounted: 'Your request was not withdrawn yet. Let me ask again.',
  maybeEarly:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  tooEarly: 'That key came too early, so it did not count. Your request was not withdrawn.',
  cancelled: 'Your request was not withdrawn and is still open.',
  step: 'facade request.withdraw',
  after: 'WITHDRAWN',
};

const BOTH = [DRAFT, WITHDRAWAL];

/** The caller says this, and the call answers: every line sent for it. */
async function answer(
  h: ConversationHarness,
  words: string,
  afterMs?: number,
): Promise<readonly string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.utter(words, afterMs);
  await h.settle();
  return h.fresh();
}

/** The module call that each such step of the trace was taken inside of, in order. */
function takenInside(h: ConversationHarness, step: string): (string | undefined)[] {
  const open: string[] = [];
  const found: (string | undefined)[] = [];
  for (const entry of h.trace) {
    if (entry === step) found.push(open.at(-1));
    else if (entry.startsWith('/')) open.pop();
    else if (!entry.startsWith('facade ')) open.push(entry);
  }
  return found;
}

/** Fails unless a consent was acted on so many times: from inside the draft dialog, by the gate's word. */
function actedOn(h: ConversationHarness, { step }: Waits, times: 0 | 1): void {
  expect(takenInside(h, step), step).toEqual(
    Array.from({ length: times }, () => 'draft.consented'),
  );
}

/** What the call logged about spoken answers, without the time of each line. */
function answersLogged(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter(({ event }) => event === 'spokenAnswer')
    .map(({ answer: given, result }) => ({ answer: given, result }));
}

/** The request as the caller is told of it. */
function statusOf(h: ConversationHarness): string {
  return requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
}

/**
 * A staffed call whose resolver answers as the test says, with repeat alerts on and what waits being
 * read.
 */
async function openedWith(
  waits: Waits,
): Promise<{ readonly h: ConversationHarness; readonly resolver: WordsResolver }> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  resolver.next = { kind: 'alerts', repeats: true };
  expect(await answer(h, 'Tell me when an item is scanned twice.')).toEqual([
    'Repeat alerts are on. Two packets of instant coffee are on the register.',
  ]);
  await waits.open(h);
  return { h, resolver };
}

/** The register stops sending the bill, the call says so by itself, and the bill is sent again. */
async function safetyLineSaid(h: ConversationHarness): Promise<readonly string[]> {
  h.fakes.register.setAvailability('stale');
  await h.settle(3_000);
  h.fakes.register.setAvailability(null);
  await h.settle();
  const said = h.fresh();
  expect(said).toEqual([NO_BILL_DETAILS]);
  return said;
}

/** A staffed call with the call's own resolver and the fake model, with what waits being read. */
async function opened(waits: Waits): Promise<ConversationHarness> {
  const h = await staffedCall();
  await waits.open(h);
  return h;
}

/* ------------------------------------------------------------------------------------------ *
 * Yes and no
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a clear yes to a question heard to its end', () => {
  it.each(BOTH)(
    '[T06][F05] $what: it is acted on once, from the one place where a 1 is, and no model is asked',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      actedOn(h, waits, 0);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      expect(h.fakes.requests.sent()).toHaveLength(1);
      expect(h.fakes.request.latest()?.status).toBe(waits.after);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.intents.calls, 'how often the model was asked').toBe(0);
      expect(h.freshCalls().at(-1)).toBe('draft.gateAnswer');
      expect(h.turns, 'words handed to the conversation').toEqual([]);
      // Nothing is left that could act again.
      await h.settle(60_000);
      actedOn(h, waits, 1);
    },
  );

  it.each([
    { mode: 'staffed', call: staffedCall, afterwards: [] },
    { mode: 'solo', call: soloCall, afterwards: ["Ask about another item, or say, I'm finished."] },
  ])(
    '[T06][F05] on a $mode call a request can be made, sent and withdrawn without a key',
    async ({ call, afterwards }) => {
      const h = await call();
      expect(await answer(h, 'Remove the bread.')).toEqual([
        'Bread, 400 g loaf. The bill shows one loaf. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
      ]);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yes, please.')).toEqual([statusOf(h)]);
      actedOn(h, DRAFT, 1);
      const [sent] = h.fakes.requests.sent();
      expect(sent?.status).toBe('QUEUED');
      h.tracker.finish();
      h.intents.script('How is my request doing?', {
        kind: 'intent',
        intent: { kind: 'query', field: 'status' },
      });
      expect(await answer(h, 'How is my request doing?')).toEqual([
        statusOf(h),
        'Do you want to withdraw your request for bread? Please say yes to withdraw it, or no to keep it.',
      ]);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yeah.')).toEqual([statusOf(h), ...afterwards]);
      actedOn(h, WITHDRAWAL, 1);
      expect(h.fakes.requests.sent().map(({ status }) => status)).toEqual(['WITHDRAWN']);
      // Asked about the two requests, and about neither yes.
      expect(h.intents.calls).toBe(2);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes and then a 1, or a second yes: it is acted on once',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      h.press('1');
      await h.settle(100);
      await h.utter('Yes.');
      await h.settle(60_000);
      actedOn(h, waits, 1);
      expect(h.fakes.requests.sent()).toHaveLength(1);
    },
  );
});

/** A state that what waits can be in as the caller answers. */
interface State {
  readonly state: string;
  readonly reach: (h: ConversationHarness, waits: Waits) => Promise<void>;
}

const STATES: readonly State[] = [
  { state: 'being read', reach: () => Promise.resolve() },
  { state: 'heard to its end', reach: (h) => hearToTheEnd(h) },
  {
    state: 'interrupted, and about to be read again',
    reach: async (h) => {
      h.interrupt();
      await h.settle();
      expect(h.fresh()).toEqual([]);
      expect(pendingOf(h).utteranceId).toBeNull();
    },
  },
  {
    state: 'interrupted so often that it is not read again by itself',
    reach: (h, waits) => stopReplays(h, () => waits.question),
  },
  {
    state: 'being read, after a 1 that came too early',
    reach: async (h, waits) => {
      h.press('1');
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([waits.tooEarly]);
      expect(stageOf(h)).toBe('reading');
    },
  },
];

const EVERY_STATE = BOTH.flatMap((waits) =>
  STATES.map(({ state, reach }) => ({ what: waits.what, state, waits, reach })),
);

describe('[T06] a clear no', () => {
  it.each(EVERY_STATE)(
    '[T06][F05] $what, $state: it is cancelled at once, says so in the words of a 2, and is not asked again',
    async ({ waits, reach }) => {
      const h = await opened(waits);
      await reach(h, waits);
      expect(await answer(h, 'No, thank you.', 100)).toEqual([waits.cancelled]);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(answersLogged(h)).toEqual([{ answer: 'no', result: 'cancelled' }]);
      expect(h.intents.calls).toBe(0);
      expect(h.turns).toEqual([]);
      await h.settle(60_000);
      expect(h.fresh(), 'what is said afterwards by itself').toEqual([]);
      actedOn(h, waits, 0);
    },
  );
});

describe('[T06] a clear yes that does not count sends nothing, and the question is asked again', () => {
  const NOT_YET = EVERY_STATE.filter(({ state }) => state !== 'heard to its end').map((row) => ({
    ...row,
    // Once the caller was told that it is not read again by itself, a yes did not come too early.
    line:
      row.state === 'interrupted so often that it is not read again by itself'
        ? row.waits.notCounted
        : row.waits.maybeEarly,
  }));

  it.each(NOT_YET)(
    '[T06][F05] $what, $state: nothing is done, and after it was heard to its end a yes counts',
    async ({ waits, reach, line }) => {
      const h = await opened(waits);
      await reach(h, waits);
      expect(await answer(h, 'Yes.', 100)).toEqual([line, waits.question]);
      expect(stageOf(h)).toBe('reading');
      expect(answersLogged(h)).toEqual([{ answer: 'yes', result: 'not-armed' }]);
      actedOn(h, waits, 0);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
      expect(h.intents.calls).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes already begun as the question came to its end does not count',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      // The voice is heard as the wait after the question ends, not after it.
      expect(await answer(h, 'Yes.', 0)).toEqual([waits.maybeEarly, waits.question]);
      expect(answersLogged(h)).toEqual([{ answer: 'yes', result: 'began-early' }]);
      actedOn(h, waits, 0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: words with no sign of when they began are no yes that counts, until they come so late that they cannot be from before the end of the question',
    async (waits) => {
      for (const lateMs of [0, 3_119]) {
        const h = await opened(waits);
        await hearToTheEnd(h);
        await h.settle(lateMs);
        h.speak('Yes.');
        await h.settle();
        expect(h.fresh(), String(lateMs)).toEqual([waits.maybeEarly, waits.question]);
        expect(answersLogged(h)).toEqual([{ answer: 'yes', result: 'start-unknown' }]);
        actedOn(h, waits, 0);
      }
      const late = await opened(waits);
      await hearToTheEnd(late);
      await late.settle(3_120);
      late.speak('Yes.');
      await late.settle();
      expect(answersLogged(late)).toEqual([{ answer: 'yes', result: 'consented' }]);
      actedOn(late, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: while earlier words are still being worked out a yes does not count, and what they come to is not said after it',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      h.intents.script('How much is that?', {
        kind: 'intent',
        intent: { kind: 'query', field: 'total' },
        delayMs: 2_500,
      });
      expect(await answer(h, 'How much is that?')).toEqual([]);
      expect(await answer(h, 'Yes.', 500)).toEqual([waits.notCounted, waits.question]);
      expect(answersLogged(h)).toEqual([
        { answer: 'unclear', result: 'unclear' },
        { answer: 'yes', result: 'held' },
      ]);
      await h.settle(4_000);
      expect(h.fresh()).toEqual([]);
      actedOn(h, waits, 0);
    },
  );
});

describe('[T06] words that are no clear yes send and withdraw nothing', () => {
  /** They hold a yes, sound like one, or name the key for one, and are none to either question. */
  const TO_EITHER = [
    'Yes, but make it one.',
    'Yes and add a bag of rice.',
    'Yes to the tea.',
    'Yes no.',
    'Not yes.',
    'I said yes to him.',
    'Yes?',
    'Yes,',
    'Okay.',
    'Sure.',
    'Maybe.',
    'Confirm.',
    'One.',
    'Press one.',
  ];
  const CASES = [
    // Each names the act of the other question, where the same words may mean the opposite.
    { waits: DRAFT, words: 'Withdraw it.' },
    { waits: WITHDRAWAL, words: 'Send it.' },
    ...BOTH.flatMap((waits) => TO_EITHER.map((words) => ({ waits, words }))),
  ].map(({ waits, words }) => ({ what: waits.what, words, waits }));

  it.each(CASES)(
    '[T06][F05] "$words" to $what that was heard to its end: nothing is done, then or later',
    async ({ waits, words }) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      expect((await answer(h, words)).length, 'lines said for it').toBeGreaterThan(0);
      expect(answersLogged(h)).toEqual([{ answer: 'unclear', result: 'unclear' }]);
      expect(h.callSession.gate.pending(), 'what waits').not.toBeNull();
      actedOn(h, waits, 0);
      await h.settle(60_000);
      expect(h.callSession.gate.pending()).toBeNull();
      actedOn(h, waits, 0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: one after the other, each to the question read and heard anew',
    async (waits) => {
      const h = await opened(waits);
      const said = TO_EITHER.slice(-8);
      for (const words of said) {
        // Else the words would not meet a question that a yes could settle.
        if (stageOf(h) === 'reading') await hearToTheEnd(h);
        expect(stageOf(h), words).toBe('armed');
        expect((await answer(h, words)).length, words).toBeGreaterThan(0);
      }
      expect(answersLogged(h)).toEqual(said.map(() => ({ answer: 'unclear', result: 'unclear' })));
      actedOn(h, waits, 0);
      // The gate was open for a yes all along.
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Something else was said since the question
 * ------------------------------------------------------------------------------------------ */

/** Something that the call says by itself, or in answer to words, once the question was heard. */
interface Since {
  readonly since: string;
  /** Makes the call say it, once the question was heard to its end. What was said. */
  readonly says: (h: ConversationHarness, resolver: WordsResolver) => Promise<readonly string[]>;
}

/** Said by the call itself: the question is not read again at once, and still stands. */
const BY_ITSELF: readonly Since[] = [
  { since: 'the safety line', says: (h) => safetyLineSaid(h) },
  {
    since: 'an answered total, and the safety line after three errors of the platform in a row,',
    says: async (h, resolver) => {
      resolver.next = TOTAL;
      expect((await answer(h, 'What is the total?')).at(-1)).toBe(REMOVAL);
      await hearToTheEnd(h);
      for (let error = 0; error < 3; error += 1) h.callSession.onMessage(inbound(PLATFORM_ERROR));
      await h.settle(3_000);
      const said = h.fresh();
      expect(said).toEqual([NO_BILL_DETAILS]);
      return said;
    },
  },
];

/** Said in answer to words that the call understood: the question comes again right after it. */
const IN_ANSWER: readonly Since[] = [
  {
    since: 'an answered total',
    says: async (h, resolver) => {
      resolver.next = TOTAL;
      const said = await answer(h, 'What is the total?');
      expect(said[0]).toBe(queryAnswer(h.fakes.query.view(), { field: 'total' }));
      return said;
    },
  },
  {
    since: 'the status of a request',
    says: async (h, resolver) => {
      resolver.next = STATUS;
      return answer(h, 'How is my request doing?');
    },
  },
  {
    since: 'help',
    says: async (h, resolver) => {
      resolver.next = HELP;
      return answer(h, HELP_IN_OTHER_WORDS);
    },
  },
];

describe('[T06] after an answer the question comes again, and only what follows it counts', () => {
  it.each(IN_ANSWER)(
    '[T06][F05] after $since the question is said again, once; a 1 and a yes before it was heard send nothing, and the yes after that sends, once',
    async ({ says }) => {
      const { h, resolver } = await openedWith(DRAFT);
      await hearToTheEnd(h);
      const said = await says(h, resolver);
      expect(said).toHaveLength(2);
      expect(said.at(-1)).toBe(REMOVAL);
      expect(stageOf(h)).toBe('reading');
      h.press('1');
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([DRAFT.tooEarly]);
      expect(await answer(h, 'Yes.')).toEqual([DRAFT.maybeEarly, REMOVAL]);
      expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'not-armed' });
      actedOn(h, DRAFT, 0);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, DRAFT, 1);
    },
  );

  it.each(IN_ANSWER)(
    '[T06][F05] after $since a yes or a 1 sends as soon as the question was heard to its end again, once',
    async ({ says }) => {
      for (const consent of ['Yes.', '1']) {
        const { h, resolver } = await openedWith(DRAFT);
        await hearToTheEnd(h);
        await says(h, resolver);
        await hearToTheEnd(h);
        if (consent === '1') h.press('1');
        else await h.utter(consent);
        await h.settle();
        expect(h.fresh(), consent).toEqual([statusOf(h)]);
        await h.settle(60_000);
        actedOn(h, DRAFT, 1);
      }
    },
  );
});

describe('[T06] a yes counts only while the question is the last thing the call has said', () => {
  const CASES = BY_ITSELF;

  it.each(CASES)(
    '[T06][F05] after $since a yes sends nothing and the question is asked again; the yes after that sends',
    async ({ says }) => {
      const { h, resolver } = await openedWith(DRAFT);
      await hearToTheEnd(h);
      expect((await says(h, resolver)).length).toBeGreaterThan(0);
      expect(stageOf(h), 'still heard to its end').toBe('armed');
      expect(await answer(h, 'Yes.')).toEqual([DRAFT.notCounted, REMOVAL]);
      expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'not-last-said' });
      expect(stageOf(h)).toBe('reading');
      actedOn(h, DRAFT, 0);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, DRAFT, 1);
    },
  );

  it.each(CASES)('[T06][F05] after $since a 1 sends, as it always has', async ({ says }) => {
    const { h, resolver } = await openedWith(DRAFT);
    await hearToTheEnd(h);
    await says(h, resolver);
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([statusOf(h)]);
    actedOn(h, DRAFT, 1);
  });

  it('[T06][F05] an offer to withdraw: after an answered total the question comes again; a yes before it was heard withdraws nothing, and the yes after it was read once more does', async () => {
    const { h, resolver } = await openedWith(WITHDRAWAL);
    await hearToTheEnd(h);
    resolver.next = TOTAL;
    expect(await answer(h, 'What is the total?')).toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      OFFER,
    ]);
    expect(await answer(h, 'Yes.')).toEqual([WITHDRAWAL.maybeEarly, OFFER]);
    actedOn(h, WITHDRAWAL, 0);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    actedOn(h, WITHDRAWAL, 1);
  });

  it.each(BOTH)(
    '[T06][F05] $what: "Please say yes or no." takes nothing from the question before it: a yes after it counts',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      await h.settle(SILENCE_MS);
      expect(h.fresh()).toEqual([YES_OR_NO]);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The question again
 * ------------------------------------------------------------------------------------------ */

describe('[T06] words that ask for nothing the call can take up: the line that says so, alone, then the question', () => {
  const ASKS_FOR_NOTHING = [
    { words: 'an unsupported request', resolution: UNSUPPORTED, line: CANNOT_HELP },
    { words: 'words the call could not make out', resolution: TIMEOUT, line: SORRY },
  ];
  const CASES = ASKS_FOR_NOTHING.flatMap((asked) =>
    EVERY_STATE.map((state) => ({ ...asked, ...state })),
  );

  it.each(CASES)(
    '[T06][F05] $what, $state, $words: read again once, and only a yes after that reading counts',
    async ({ waits, reach, resolution, line }) => {
      const { h, resolver } = await openedWith(waits);
      await reach(h, waits);
      resolver.next = resolution;
      expect(await answer(h, 'Tell me a story about a fox.', 100)).toEqual([line, waits.question]);
      expect(stageOf(h)).toBe('reading');
      actedOn(h, waits, 0);
      // Not read twice for one answer: nothing comes of what waited before.
      await h.settle(holdWaitMs(h) - 1);
      expect(h.fresh()).toEqual([]);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
    },
  );

  it('[T06][F05] while the bill cannot be checked, the line said in place of the reading follows instead', async () => {
    const { h, resolver } = await openedWith(DRAFT);
    await hearToTheEnd(h);
    h.fakes.register.setAvailability('stale');
    await h.settle(3_000);
    h.fresh();
    resolver.next = UNSUPPORTED;
    expect(await answer(h, 'Tell me a story about a fox.')).toEqual([CANNOT_HELP, WITHHELD]);
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.notCounted, WITHHELD_WITH_KEYS]);
    actedOn(h, DRAFT, 0);
    h.fakes.register.setAvailability(null);
    await h.settle(3_000);
    h.fresh();
    // The third answer in a row that comes to nothing: the question comes with its keys.
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.notCounted, DRAFT.withKeys]);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    actedOn(h, DRAFT, 1);
  });
});

describe('[T06] the keys are named once two answers in a row came to nothing', () => {
  it.each(BOTH)(
    '[T06][F05] $what: with the second such yes, and in every reading from then on',
    async (waits) => {
      const h = await opened(waits);
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      for (let more = 0; more < 3; more += 1) {
        expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.withKeys]);
      }
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes that did not count and then words that asked for nothing are two in a row',
    async (waits) => {
      const { h, resolver } = await openedWith(waits);
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      resolver.next = UNSUPPORTED;
      expect(await answer(h, 'Tell me a story about a fox.')).toEqual([
        CANNOT_HELP,
        waits.withKeys,
      ]);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a question about the bill that was answered in between starts the count again',
    async (waits) => {
      const { h, resolver } = await openedWith(waits);
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      await hearToTheEnd(h);
      resolver.next = TOTAL;
      expect(await answer(h, 'What is the total?')).toEqual([
        queryAnswer(h.fakes.query.view(), { field: 'total' }),
        waits.question,
      ]);
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.withKeys]);
    },
  );

  it('[T06][F05] a new request starts with none', async () => {
    const h = await opened(DRAFT);
    await answer(h, 'Yes.');
    await answer(h, 'Yes.');
    expect(await answer(h, 'No.')).toEqual([DRAFT.cancelled]);
    await h.settle(100);
    await DRAFT.open(h);
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.maybeEarly, REMOVAL]);
  });
});

describe('[T06] the caller asks for the keys, or for the question again', () => {
  it.each(EVERY_STATE)(
    '[T06][F05] $what, $state: "Which keys can I press?" gets the question with its keys, and nothing before it',
    async ({ waits, reach }) => {
      const h = await opened(waits);
      await reach(h, waits);
      expect(await answer(h, 'Which keys can I press?', 100)).toEqual([waits.withKeys]);
      expect(stageOf(h)).toBe('reading');
      expect(h.intents.calls).toBe(0);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      actedOn(h, waits, 1);
    },
  );

  it.each(EVERY_STATE)(
    '[T06][F05] $what, $state: "Say that again." gets the question once, no line about a key, and is no failure',
    async ({ waits, reach }) => {
      const h = await opened(waits);
      await reach(h, waits);
      const cut = pendingOf(h).state === 'reading' && stageOf(h) !== 'stopped';
      const atOnce = await answer(h, 'Say that again.', 100);
      // Cut off by the words, or waiting already: it is read again by itself once the caller has
      // been quiet, as after a 7. Otherwise it is read at once.
      expect(atOnce).toEqual(cut ? [] : [waits.question]);
      await h.settle(holdWaitMs(h) - 1);
      expect([...atOnce, ...h.fresh()]).toEqual([waits.question]);
      expect(stageOf(h)).toBe('reading');
      expect(h.intents.calls).toBe(0);
      // It counted as no failure: this is the first answer that comes to nothing.
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      actedOn(h, waits, 0);
    },
  );

  it('[T06][F05] once the keys were asked for they stay, until a question about the bill was answered', async () => {
    const { h, resolver } = await openedWith(DRAFT);
    expect(await answer(h, 'What are the keys?')).toEqual([DRAFT.withKeys]);
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.maybeEarly, DRAFT.withKeys]);
    await hearToTheEnd(h);
    expect(await answer(h, 'Say that again.')).toEqual([DRAFT.withKeys]);
    await hearToTheEnd(h);
    resolver.next = TOTAL;
    expect((await answer(h, 'What is the total?')).at(-1)).toBe(REMOVAL);
    await hearToTheEnd(h);
    expect(await answer(h, 'Say that again.')).toEqual([REMOVAL]);
  });

  it('[F05] the same asked for in other words is on no closed list, and is worked out as any words', () => {
    for (const words of [HELP_IN_OTHER_WORDS, REPEAT_IN_OTHER_WORDS]) {
      expect(callCommand(words), words).toBeNull();
      expect(yesNo(words, 'draft'), words).toBe('unclear');
      expect(yesNo(words, 'withdrawal'), words).toBe('unclear');
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A question that the call asked back
 * ------------------------------------------------------------------------------------------ */

/** "How many should remain?" about instant coffee. */
function howMany(h: ConversationHarness): Resolution {
  return { kind: 'clarify', question: { kind: 'howManyRemain', item: lineOf(h, COFFEE).item } };
}

/** What waits was heard to its end, and then the call asked "How many should remain?". */
async function askedBack(
  waits: Waits,
): Promise<{ readonly h: ConversationHarness; readonly resolver: WordsResolver }> {
  const { h, resolver } = await openedWith(waits);
  await hearToTheEnd(h);
  resolver.next = howMany(h);
  expect(await answer(h, 'I want fewer.')).toEqual([HOW_MANY]);
  expect(stageOf(h)).toBe('armed');
  h.freshCalls();
  return { h, resolver };
}

describe('[T06] the caller answers a question that the call asked back', () => {
  it.each(BOTH)(
    '[T06][F05] $what: a yes to it is speech, never offered to the gate, though what waits was heard to its end; the question of what waits comes again after the answer to it',
    async (waits) => {
      const { h, resolver } = await askedBack(waits);
      const before = pendingOf(h);
      resolver.next = TOTAL;
      expect(await answer(h, 'Yes.')).toEqual([
        queryAnswer(h.fakes.query.view(), { field: 'total' }),
        waits.question,
      ]);
      expect(h.freshCalls()).toEqual(['resolver.resolve']);
      expect(h.turns.at(-1)?.text).toBe('Yes.');
      expect(answersLogged(h).filter((line) => JSON.stringify(line).includes('"yes"'))).toEqual([]);
      expect(pendingOf(h)).toMatchObject({ id: before.id, state: 'reading' });
      actedOn(h, waits, 0);
      // It was no failed answer either: the next one is the first.
      expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
      actedOn(h, waits, 0);
    },
  );

  it('[T06][F05] what the yes completes is a new request, with its own question and its own yes, after the line that the first is gone', async () => {
    const { h, resolver } = await askedBack(DRAFT);
    resolver.next = {
      kind: 'change',
      change: { lineId: lineOf(h, RICE).lineId, proposal: { kind: 'remove' } },
    };
    const rice =
      'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
    expect(await answer(h, 'Yes.')).toEqual([
      'Your request for instant coffee was cancelled. Nothing was sent.',
      rice,
    ]);
    actedOn(h, DRAFT, 0);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    actedOn(h, DRAFT, 1);
    const sentFor = h.fakes.requests.sent().map((sent) => lineChange(sent).lineId);
    expect(sentFor).toEqual([lineOf(h, RICE).lineId]);
  });

  it('[T06][F05] a yes begun before the question back was sent is the gate’s, and does not count', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    h.intents.script('I want fewer coffees.', {
      kind: 'intent',
      intent: { kind: 'clarify' },
      delayMs: 1_000,
    });
    expect(await answer(h, 'I want fewer coffees.')).toEqual([]);
    // The word comes long after the question back, so that only its beginning stands against it.
    await h.utter('Yes.', 800, 4_000);
    await h.settle();
    const [asked, ...rest] = h.fresh();
    expect(asked).toMatch(/\?$/u);
    expect(rest).toEqual([DRAFT.notCounted, REMOVAL]);
    expect(answersLogged(h).at(-1)).toMatchObject({ answer: 'yes' });
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] a line said since the question back: the yes is the gate’s, and does not count', async () => {
    const { h } = await askedBack(DRAFT);
    await safetyLineSaid(h);
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.notCounted, REMOVAL]);
    // The words that the call asked back about are not worked out yet, which the gate looks at first.
    expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'held' });
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] a no to it cancels the request that waits, says which one, and drops the question', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    h.intents.script('Change the rice.', { kind: 'intent', intent: { kind: 'clarify' } });
    const [asked] = await answer(h, 'Change the rice.');
    expect(asked).toMatch(/\?$/u);
    h.freshCalls();
    const before = h.intents.calls;
    expect(await answer(h, 'No.')).toEqual([
      'Your request for instant coffee was cancelled. Nothing was sent.',
    ]);
    expect(h.freshCalls()).toEqual([
      'draft.confirmationEnded',
      'draft.gateAnswer',
      'resolver.endTask',
    ]);
    expect(h.intents.calls, 'the no went to no model').toBe(before);
    expect(h.callSession.gate.pending()).toBeNull();
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] a no to it while an offer to withdraw waits keeps the words of a 2', async () => {
    const { h } = await askedBack(WITHDRAWAL);
    expect(await answer(h, 'No.')).toEqual([WITHDRAWAL.cancelled]);
    actedOn(h, WITHDRAWAL, 0);
  });

  it('[T06][F05] a no when something else was said since names no request, and still cancels', async () => {
    const { h } = await askedBack(DRAFT);
    await safetyLineSaid(h);
    expect(await answer(h, 'No.')).toEqual([DRAFT.cancelled]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Silence
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a caller who says nothing after the question', () => {
  it('[T06][F05] is asked for a yes or a no once, and then the request runs out', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    await h.settle(60_000);
    expect(h.fresh()).toEqual([YES_OR_NO, TIMED_OUT]);
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] hears the question again, with no line before it, when the call has said something by itself since', async () => {
    const { h } = await openedWith(DRAFT);
    await hearToTheEnd(h);
    await h.settle(quietMs(h));
    expect(h.fresh()).toEqual([]);
    h.fakes.register.setAvailability('stale');
    await h.settle();
    expect(h.fresh()).toEqual([NO_BILL_DETAILS]);
    h.fakes.register.setAvailability(null);
    await h.settle(estimatedSpeakingMs(NO_BILL_DETAILS) + SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([REMOVAL]);
    await hearToTheEnd(h);
    await h.settle(SILENCE_MS);
    expect(h.fresh()).toEqual([YES_OR_NO]);
    await answer(h, 'Yes.');
    actedOn(h, DRAFT, 1);
  });

  it.each(BOTH)(
    '[T06][F05] $what: after an early 1 in a long reading that plays on, hears the line about the key, five seconds of silence, and the question again, which a yes then answers',
    async (waits) => {
      const h = await opened(waits);
      await h.settle(1_000);
      h.press('1');
      await h.settle(coalesceMs(h));
      const [tooEarly = '', ...more] = h.fresh();
      expect(tooEarly).toMatch(/^That key came too early, so it did not count\./u);
      expect(more).toEqual([]);
      // The silence counted from the key is long over, and the reading still plays.
      await h.settle(20_000);
      expect(h.fresh()).toEqual([]);
      await hearToTheEnd(h);
      const silence = estimatedSpeakingMs(tooEarly) + SILENCE_MS - GUARD_MS;
      await h.settle(silence - 1);
      expect(h.fresh()).toEqual([]);
      await h.settle(1);
      expect(h.fresh()).toEqual([waits.question]);
      actedOn(h, waits, 0);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
    },
  );

  it('[T06][F05] with a tracker that knows no line to be over, hears why it is read again, at most twice, and no key or yes sends it', async () => {
    const h = await staffedCall({ track: () => createFailClosedPlaybackTracker() });
    await DRAFT.open(h);
    // Two failures in a row: the question comes with its keys, as on every call.
    expect(await answer(h, 'Yes.')).toEqual([UNCERTAIN, REMOVAL]);
    expect(await answer(h, 'Yes.')).toEqual([UNCERTAIN, DRAFT.withKeys]);
    expect(await answer(h, 'Yes.')).toEqual([CANNOT_TELL]);
    expect(await answer(h, 'Yes.')).toEqual([CANNOT_TELL]);
    await h.settle(60_000);
    expect(h.fresh()).toEqual([TIMED_OUT]);
    expect(answersLogged(h)).toEqual(
      Array.from({ length: 4 }, () => ({ answer: 'yes', result: 'uncertain' })),
    );
    actedOn(h, DRAFT, 0);
  });
});

describe('[T06] a caller who falls silent after words that nobody worked out', () => {
  /**
   * The question was heard to its end, the caller has asked for the total, and the model is still at it
   * when the caller does something that ends that turn. Nothing has been said since the question.
   */
  async function cutShort(
    waits: Waits,
    ends: (h: ConversationHarness) => void,
  ): Promise<ConversationHarness> {
    const h = await opened(waits);
    await hearToTheEnd(h);
    h.intents.script('What is the total?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    expect(await answer(h, 'What is the total?')).toEqual([]);
    await h.settle(500);
    ends(h);
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(stageOf(h), 'the question was heard, and still stands').toBe('armed');
    return h;
  }

  const ENDS = [
    { how: 'pressing a 5', ends: (h: ConversationHarness): void => void h.press('5'), early: 0 },
    // A sound that no words have followed counts as the beginning of the next words, whenever they
    // come. So the yes after it began before the question was read again, for all that is known.
    { how: 'a sound', ends: (h: ConversationHarness): void => void h.interrupt(), early: 1 },
  ];
  const CASES = BOTH.flatMap((waits) => ENDS.map((end) => ({ what: waits.what, waits, ...end })));

  it.each(CASES)(
    '[T06][F05] $what, cut short by $how: the question is read again, with no line before it, and then a yes counts',
    async ({ waits, ends, early }) => {
      const h = await cutShort(waits, ends);
      await h.settle(SILENCE_MS - 1);
      expect(h.fresh(), 'the answer of the model came to a turn that is over').toEqual([]);
      await h.settle(1);
      expect(h.fresh()).toEqual([waits.question]);
      for (let yes = 0; yes < early; yes += 1) {
        await hearToTheEnd(h);
        expect(await answer(h, 'Yes.')).toEqual([waits.maybeEarly, waits.question]);
        expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'began-early' });
      }
      actedOn(h, waits, 0);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'consented' });
      actedOn(h, waits, 1);
      expect(h.fakes.requests.sent().map(({ status }) => status)).toEqual([waits.after]);
      expect(h.intents.calls, 'for the total alone').toBe(1);
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, cut short by $how: with no more from the caller there is that one reading, then a yes or a no is asked for once, and nothing is sent or withdrawn',
    async ({ waits, ends }) => {
      const h = await cutShort(waits, ends);
      const sent = h.fakes.requests.sent().map(({ status }) => status);
      await h.settle(SILENCE_MS);
      expect(h.fresh()).toEqual([waits.question]);
      await hearToTheEnd(h);
      await h.settle(SILENCE_MS);
      expect(h.fresh()).toEqual([YES_OR_NO]);
      await h.settle(60_000);
      expect(h.fresh()).toEqual([
        waits === DRAFT
          ? TIMED_OUT
          : 'The offer to withdraw timed out. Your request was not withdrawn.',
      ]);
      actedOn(h, waits, 0);
      expect(h.fakes.requests.sent().map(({ status }) => status)).toEqual(sent);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes before that reading does not count, and gets it at once',
    async (waits) => {
      const h = await cutShort(waits, (call) => void call.press('5'));
      expect(await answer(h, 'Yes.')).toEqual([waits.notCounted, waits.question]);
      expect(answersLogged(h).at(-1)).toEqual({ answer: 'yes', result: 'held' });
      actedOn(h, waits, 0);
    },
  );

  it('[T06][F05] an answer that comes very late all the same is said, and nothing is read for it; a yes then does not count, and the one after the question does', async () => {
    let answers: (resolution: Resolution) => void = () => undefined;
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        resolver: {
          ...wordsResolver(),
          resolve: () => new Promise<Resolution>((resolve) => (answers = resolve)),
        },
      }),
    });
    await DRAFT.open(h);
    await hearToTheEnd(h);
    expect(await answer(h, 'What is the total?')).toEqual([]);
    await h.settle(ANSWER_AWAITED_MS - 1);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh(), 'so long without an answer').toEqual([REMOVAL]);
    await hearToTheEnd(h);

    answers(TOTAL);
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(h.fakes.query.view(), { field: 'total' })]);
    await h.settle(1_000);
    expect(await answer(h, 'Yes.')).toEqual([DRAFT.notCounted, REMOVAL]);
    actedOn(h, DRAFT, 0);
    await hearToTheEnd(h);
    expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
    actedOn(h, DRAFT, 1);
    expect(answersLogged(h).map((line) => JSON.stringify(line))).toEqual([
      '{"answer":"unclear","result":"unclear"}',
      '{"answer":"yes","result":"not-last-said"}',
      '{"answer":"yes","result":"consented"}',
    ]);
  });
});

/**
 * What waits was heard to its end, but words of the caller, or a question back, are still open. A 1
 * sends and withdraws nothing: the caller is told so and hears the question again (`before`: lines
 * said ahead of that). Another 1 at once does nothing either and gets no line, one while the
 * question is read comes too early, and the first after it was heard acts, once.
 */
async function askedAgainForOne(
  h: ConversationHarness,
  waits: Waits,
  before: readonly string[] = [],
): Promise<void> {
  h.press('1');
  h.press('1');
  await h.settle(coalesceMs(h));
  expect(h.fresh()).toEqual([...before, waits.notCounted, waits.question]);
  expect(stageOf(h), 'the question is read again').toBe('reading');
  h.press('1');
  await h.settle(coalesceMs(h));
  expect(h.fresh()).toEqual([waits.tooEarly]);
  actedOn(h, waits, 0);

  await hearToTheEnd(h);
  h.press('1');
  await h.settle();
  expect(h.fresh()).toEqual([statusOf(h)]);
  actedOn(h, waits, 1);
  expect(h.fakes.request.latest()?.status).toBe(waits.after);
  expect(h.callSession.gate.pending()).toBeNull();
  h.press('1');
  await h.settle(60_000);
  actedOn(h, waits, 1);
}

describe('[T06] a question back that comes only once the question was read again in a silence', () => {
  /** Where the reading of that silence is as the question back comes. */
  const WHEN = ['still waits to be sent', 'is being said', 'was heard to its end'] as const;
  type When = (typeof WHEN)[number];
  const CASES = BOTH.flatMap((waits) => WHEN.map((when) => ({ what: waits.what, waits, when })));

  /**
   * The question was heard to its end, and the caller said something that the model takes very long
   * over. After the time that an answer is waited for, the question is read again by itself. Only then
   * does the model answer, and the call asks "How many should remain?". At the end that reading has
   * been heard to its end, and the question back is the last thing said.
   */
  async function askedBackLate(
    waits: Waits,
    when: When,
  ): Promise<{
    readonly h: ConversationHarness;
    /** The model answers the words that it has now. */
    readonly modelAnswers: (resolution: Resolution) => void;
  }> {
    let answers: (resolution: Resolution) => void = () => undefined;
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        resolver: {
          ...wordsResolver(),
          resolve: () => new Promise<Resolution>((resolve) => (answers = resolve)),
        },
      }),
    });
    await waits.open(h);
    await hearToTheEnd(h);
    expect(await answer(h, 'I want fewer.')).toEqual([]);
    await h.settle(ANSWER_AWAITED_MS - 1);
    expect(h.fresh(), 'while an answer is still waited for').toEqual([]);

    if (when === 'still waits to be sent') {
      // The answer comes in the moment of the silence, once the reading is queued and before the
      // speech queue has sent it: a timer of the same moment, set after the one of the silence.
      const lines = h.said().length;
      let then: unknown = null;
      h.scheduler.schedule(1, () => {
        then = { sent: h.said().length - lines, stage: stageOf(h) };
        answers(howMany(h));
      });
      await h.settle(1);
      expect(then, 'as the answer came').toEqual({ sent: 0, stage: 'reading' });
      expect(h.fresh()).toEqual([waits.question, HOW_MANY]);
    } else {
      await h.settle(1);
      expect(h.fresh(), 'so long without an answer').toEqual([waits.question]);
      if (when === 'was heard to its end') await hearToTheEnd(h);
      else await h.settle(1_000);
      answers(howMany(h));
      await h.settle();
      expect(h.fresh()).toEqual([HOW_MANY]);
    }
    if (when !== 'was heard to its end') await hearToTheEnd(h);
    expect(stageOf(h)).toBe('armed');
    actedOn(h, waits, 0);
    h.freshCalls();
    return { h, modelAnswers: (resolution) => void answers(resolution) };
  }

  it.each(CASES)(
    '[T06][F05] $what, asked back while the new reading $when: a double press of 1 sends nothing, and the caller hears so and the question again; a fresh 1 acts, once, only when that was heard',
    async ({ waits, when }) => {
      const { h } = await askedBackLate(waits, when);
      await askedAgainForOne(h, waits);
      expect(h.intents.calls, 'the model of the call itself was never asked').toBe(0);
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, asked back while the new reading $when: a clear yes is the answer to the question back, and a yes that may have begun before it finds the words still open',
    async ({ waits, when }) => {
      const clear = await askedBackLate(waits, when);
      expect(await answer(clear.h, 'Yes.')).toEqual([]);
      expect(clear.h.turns.at(-1)?.text, 'handed to the conversation').toBe('Yes.');
      clear.modelAnswers(TOTAL);
      await clear.h.settle();
      expect(clear.h.fresh()).toEqual([
        queryAnswer(clear.h.fakes.query.view(), { field: 'total' }),
        waits.question,
      ]);
      expect(answersLogged(clear.h)).toEqual([{ answer: 'unclear', result: 'unclear' }]);
      actedOn(clear.h, waits, 0);

      // This one comes so soon that it may have begun before the question back: it is the gate's, as
      // an answer to what waits.
      const unsure = await askedBackLate(waits, when);
      unsure.h.speak('Yes.');
      await unsure.h.settle();
      expect(unsure.h.fresh()).toEqual([waits.notCounted, waits.question]);
      expect(answersLogged(unsure.h)).toEqual([
        { answer: 'unclear', result: 'unclear' },
        { answer: 'yes', result: 'held' },
      ]);
      expect(unsure.h.turns.map(({ text }) => text)).toEqual(['I want fewer.']);
      actedOn(unsure.h, waits, 0);
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, asked back while the new reading $when: a 7 has the question read again and ends the wait, so the first 1 after it acts; a key that reads nothing does not end it',
    async ({ waits, when }) => {
      const seven = await askedBackLate(waits, when);
      seven.h.press('7');
      await seven.h.settle();
      expect(seven.h.fresh()).toEqual([waits.question]);
      actedOn(seven.h, waits, 0);
      await hearToTheEnd(seven.h);
      seven.h.press('1');
      await seven.h.settle();
      expect(seven.h.fresh()).toEqual([statusOf(seven.h)]);
      actedOn(seven.h, waits, 1);
      await seven.h.settle(60_000);
      actedOn(seven.h, waits, 1);

      const three = await askedBackLate(waits, when);
      three.h.press('3');
      await three.h.settle(coalesceMs(three.h));
      expect(three.h.fresh()).toEqual([]);
      await askedAgainForOne(three.h, waits);
    },
  );
});

describe('[T06] a question back that is said again after a platform error', () => {
  /*
   * After a platform error the line sent last is said again. When that line is a question back and
   * the caller has pressed or said something since, the question back comes again first, and what the
   * key or the words brought is said after it. A 1 after a question back that was said last could be
   * meant for that question.
   */

  /** The platform reports an error in this same moment, before anything that waits is sent. */
  const errorComes = (h: ConversationHarness): void => {
    h.callSession.onMessage(inbound(PLATFORM_ERROR));
  };

  it.each(BOTH)(
    '[T06][F05] $what, with nothing else waiting: the question back is said again and is the last line, so a double press of 1 still sends nothing, and a 1 acts only once the question was heard again',
    async (waits) => {
      const { h } = await askedBack(waits);
      errorComes(h);
      await h.settle();
      expect(h.fresh()).toEqual([HOW_MANY]);
      await askedAgainForOne(h, waits);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, after a 7: the question back again and then the question; a 1 before that reading was heard sends nothing, and the first 1 after it acts, once',
    async (waits) => {
      const { h } = await askedBack(waits);
      h.press('7');
      errorComes(h);
      await h.settle();
      expect(h.fresh(), 'the question is the last line said').toEqual([HOW_MANY, waits.question]);
      expect(stageOf(h)).toBe('reading');

      h.press('1');
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([waits.tooEarly]);
      actedOn(h, waits, 0);
      expect(stageOf(h)).toBe('reading');

      await hearToTheEnd(h);
      h.press('1');
      await h.settle();
      expect(h.fresh()).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      expect(h.fakes.request.latest()?.status).toBe(waits.after);
      h.press('1');
      await h.settle(60_000);
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, after a 7: a yes once that reading was heard is the answer to it, and counts',
    async (waits) => {
      const { h } = await askedBack(waits);
      h.press('7');
      errorComes(h);
      await h.settle();
      expect(h.fresh()).toEqual([HOW_MANY, waits.question]);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      expect(h.turns.at(-1)?.text, 'the yes was no words for the conversation').toBe(
        'I want fewer.',
      );
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, after a 1 that did not count: the question back again, then the line about that 1 and the question, all at once; a 1 before that was heard sends nothing, and the first 1 after it acts, once',
    async (waits) => {
      const { h } = await askedBack(waits);
      h.press('1');
      errorComes(h);
      h.press('1');
      await h.settle();
      expect(h.fresh(), 'the question is the last line said').toEqual([
        HOW_MANY,
        waits.notCounted,
        waits.question,
      ]);
      expect(stageOf(h)).toBe('reading');
      h.press('1');
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([waits.tooEarly]);
      actedOn(h, waits, 0);

      await hearToTheEnd(h);
      h.press('1');
      await h.settle();
      expect(h.fresh()).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      expect(h.fakes.request.latest()?.status).toBe(waits.after);
      h.press('1');
      await h.settle(60_000);
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, after a 1 that did not count: a yes over the question that follows is taken as it is on a call without the error',
    async (waits) => {
      const lines: (readonly string[])[] = [];
      for (const error of [false, true]) {
        const { h } = await askedBack(waits);
        h.press('1');
        if (error) errorComes(h);
        await h.settle(coalesceMs(h));
        const again = [waits.notCounted, waits.question];
        expect(h.fresh()).toEqual(error ? [HOW_MANY, ...again] : again);
        lines.push(await answer(h, 'Yes.'));
        expect(h.turns.at(-1)?.text, 'the yes was no answer to the question back').toBe(
          'I want fewer.',
        );
        actedOn(h, waits, 0);
      }
      expect(lines[1]).toEqual(lines[0]);
      // The 1 and the yes both came to nothing, so now the question comes with its keys.
      expect(lines[1]).toEqual([waits.maybeEarly, waits.withKeys]);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, after a yes that did not count: the question back again, then the line about the yes and the question; a yes after that reading counts',
    async (waits) => {
      const { h } = await askedBack(waits);
      // This yes comes so soon that it may have begun before the question back: it is the gate's, and
      // the words before it are still open.
      h.speak('Yes.');
      errorComes(h);
      await h.settle();
      expect(h.fresh(), 'the question is the last line said').toEqual([
        HOW_MANY,
        waits.notCounted,
        waits.question,
      ]);
      actedOn(h, waits, 0);
      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      expect(h.fakes.request.latest()?.status).toBe(waits.after);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Right after an answer, and a sound with no words
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a bare yes or no right after the answer that settled it', () => {
  it.each(BOTH)(
    '[T06][F05] $what: yes and yes again gets no words, and no model is asked',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      expect(await answer(h, 'Yes.')).toEqual([]);
      expect(await answer(h, 'Yes, yes.')).toEqual([]);
      expect(h.intents.calls).toBe(0);
      actedOn(h, waits, 1);
    },
  );

  it('[T06][F05] a 1 and then a yes gets no words either', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    h.press('1');
    await h.settle();
    h.fresh();
    expect(await answer(h, 'Yes.')).toEqual([]);
    expect(h.intents.calls).toBe(0);
    actedOn(h, DRAFT, 1);
  });

  it('[T06][F05] yes and then no: the request was sent, and can be withdrawn by asking for its status', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    expect(await answer(h, 'No.')).toEqual([
      'Your request was already sent. To withdraw it, ask for its status.',
    ]);
    expect(h.fakes.request.latest()?.status, 'the no withdraws nothing').toBe('QUEUED');
    expect(h.intents.calls).toBe(0);
    h.intents.script('What is its status?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'status' },
    });
    expect(await answer(h, 'What is its status?')).toEqual([statusOf(h), OFFER]);
  });

  it('[T06][F05] yes and then no, once the cashier has approved it: how the request stands, with nothing about withdrawing it', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    h.fakes.requests.update(open.requestId, { status: 'APPROVED_PENDING' });
    await h.settle(3_000);
    h.fresh();
    expect(await answer(h, 'No.')).toEqual([statusOf(h)]);
    expect(statusOf(h)).not.toMatch(/withdraw/iu);
    expect(h.fakes.request.latest()?.status).toBe('APPROVED_PENDING');
    expect(h.intents.calls).toBe(0);
  });

  it('[T06][F05] a yes whose request was refused, and then a yes or a no: that nothing was sent, and never that it was', async () => {
    for (const next of ['Yes.', 'No.']) {
      const h = await opened(DRAFT);
      await hearToTheEnd(h);
      h.fakes.register.setState('CLOSED');
      await h.settle(100);
      h.fresh();
      expect(await answer(h, 'Yes.')).toEqual(['The checkout is closed. Nothing was sent.']);
      expect(h.fakes.requests.sent()).toEqual([]);
      expect(await answer(h, next), next).toEqual(['Nothing was sent.']);
      expect(h.intents.calls).toBe(0);
    }
  });

  it('[T06][F05] more than ten seconds after it, a yes or a no is speech as any other', async () => {
    for (const next of ['Yes.', 'No.']) {
      const h = await opened(DRAFT);
      await hearToTheEnd(h);
      await answer(h, 'Yes.');
      // The model of the call is asked, and knows no such request.
      expect(await answer(h, next, JUST_ANSWERED_MS), next).toEqual([CANNOT_HELP_REQUEST_OPEN]);
      expect(h.intents.calls, next).toBe(1);
      actedOn(h, DRAFT, 1);
    }
  });

  it('[T06][F05] yes to withdraw and then no: how the request stands', async () => {
    const h = await opened(WITHDRAWAL);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    expect(await answer(h, 'No.')).toEqual([statusOf(h)]);
    expect(statusOf(h)).toMatch(/^You withdrew your request for instant coffee\./u);
    expect(h.intents.calls).toBe(0);
  });

  it('[T06][F05] no and no again gets no words; a yes after a no is speech as any other', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    expect(await answer(h, 'No.')).toEqual([DRAFT.cancelled]);
    expect(await answer(h, 'No, no.')).toEqual([]);
    expect(h.intents.calls).toBe(0);
    await answer(h, 'Yes.');
    expect(h.intents.calls).toBe(1);
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] anything else from the caller in between ends it', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    h.press('3');
    await h.settle();
    h.fresh();
    await answer(h, 'Yes.');
    expect(h.intents.calls, 'the yes is speech as any other').toBe(1);
    actedOn(h, DRAFT, 1);
  });
});

/** Messages of the platform arrive, one after another at the same time. */
function platform(h: ConversationHarness, ...wires: readonly Wire[]): void {
  for (const wire of wires) h.callSession.onMessage(inbound(wire));
}

/**
 * The caller says this over the line sent last: the voice cuts it off before any of it was heard or,
 * with `heard`, once this much of it was played. Every line sent for it.
 */
async function over(
  h: ConversationHarness,
  words: string,
  heard: string | null = null,
): Promise<readonly string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.settle(300);
  if (heard === null) platform(h, CALLER_ON, INTERRUPT);
  else platform(h, SPEECH_ON, CALLER_ON, SPEECH_OFF, piece(heard), INTERRUPT);
  await h.settle(500);
  platform(h, CALLER_OFF, prompt(words));
  await h.settle();
  return h.fresh();
}

describe('[T06] a bare yes or no after a consent to withdraw that withdrew nothing', () => {
  type Withdraw = RequestFacade['withdraw'];
  // The consent is spoken, so each refusal says in words how to get the status.
  const STATUS_CHANGED =
    'The status of your request changed, so it was not withdrawn. You can ask for its status.';
  const NOT_WITHDRAWN = 'Your request was not withdrawn. You can ask for its status.';
  const CANNOT_BE_TOLD = 'The status of your request is unavailable right now.';
  const lost = new Error('The request facade failed.');

  /** A call whose offer to withdraw was heard to its end, and whose consent goes as the test says. */
  async function offered(withdraw: (h: ConversationHarness, real: Withdraw) => Withdraw): Promise<{
    readonly h: ConversationHarness;
    /** How often the request facade was asked to withdraw. */
    readonly asked: () => number;
    /** From now on the call's latest request cannot be read. */
    readonly hideRequest: () => void;
  }> {
    let call: ConversationHarness | null = null;
    let asked = 0;
    let hidden = false;
    const h = await staffedCall({
      flow: (deps) => {
        const real = deps.facades.request;
        const request: RequestFacade = {
          ...real,
          latest: () => {
            if (hidden) throw lost;
            return real.latest();
          },
          withdraw: (consent) => {
            asked += 1;
            if (call === null) throw new Error('The call has not begun.');
            return withdraw(call, (given) => real.withdraw(given))(consent);
          },
        };
        const through: DialogDeps = { ...deps, facades: { ...deps.facades, request } };
        return createConversationFlow(through, partsWithoutReading(through));
      },
    });
    call = h;
    await WITHDRAWAL.open(h);
    await hearToTheEnd(h);
    return { h, asked: () => asked, hideRequest: () => void (hidden = true) };
  }

  /** The open request changes so, before the consent reaches the request book. */
  const first =
    (changes: (open: Request) => Partial<Request>) =>
    (h: ConversationHarness, real: Withdraw): Withdraw =>
    (consent) => {
      const open = h.fakes.request.open();
      if (open === null) throw new Error('No request is open.');
      h.fakes.requests.update(open.requestId, changes(open));
      return real(consent);
    };

  const CASES = [
    {
      how: 'refused, since the request had moved on',
      withdraw: first(({ version }) => ({ version: version + 1 })),
      refusal: STATUS_CHANGED,
      stands: /^Sending your request\.$/u,
    },
    {
      how: 'refused, since the cashier had approved the request',
      withdraw: first(() => ({ status: 'APPROVED_PENDING' })),
      refusal: STATUS_CHANGED,
      stands: /approved/iu,
    },
    {
      how: 'failed, with no answer',
      withdraw: () => () => Promise.reject(lost),
      refusal: NOT_WITHDRAWN,
      stands: /^Sending your request\.$/u,
    },
    {
      how: 'failed as it was asked for',
      withdraw: () => () => {
        throw lost;
      },
      refusal: NOT_WITHDRAWN,
      stands: /^Sending your request\.$/u,
    },
    {
      how: 'failed once the request had been withdrawn all the same',
      withdraw:
        (_: ConversationHarness, real: Withdraw): Withdraw =>
        async (consent) => {
          await real(consent);
          throw lost;
        },
      refusal: NOT_WITHDRAWN,
      stands: /^You withdrew your request for instant coffee\./u,
    },
  ];

  it.each(CASES)(
    '[T06][F05] $how: each hears how the request stands, every time, and nothing more is withdrawn or sent',
    async ({ withdraw, refusal, stands }) => {
      const { h, asked } = await offered(withdraw);
      expect((await answer(h, 'Yes.')).at(-1)).toBe(refusal);
      const book = h.fakes.requests.sent();
      expect(statusOf(h)).toMatch(stands);
      for (const next of ['Yes.', 'No.', 'Yes, withdraw it.', 'No, thank you.']) {
        expect(await answer(h, next), next).toEqual([statusOf(h)]);
      }
      expect(asked(), 'how often a withdrawal was asked for').toBe(1);
      expect(h.fakes.requests.sent(), 'the requests of the call').toEqual(book);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.intents.calls, 'how often the model was asked').toBe(0);
    },
  );

  it('[T06][F05] a yes that cut off the refusal before any of it was heard hears how the request stands, and never nothing', async () => {
    const { h } = await offered(() => () => Promise.reject(lost));
    platform(h, SPEECH_ON, SPEECH_OFF);
    expect(await answer(h, 'Yes.')).toEqual([NOT_WITHDRAWN]);
    expect(await over(h, 'Yes.')).toEqual(['Sending your request.']);
    expect(await over(h, 'Yes.')).toEqual(['Sending your request.']);
  });

  it('[T06][F05] when the status cannot be told, either hears that, and never that the request was withdrawn', async () => {
    const { h, hideRequest } = await offered(() => () => Promise.reject(lost));
    await answer(h, 'Yes.');
    hideRequest();
    for (const next of ['Yes.', 'No.']) {
      expect(await answer(h, next), next).toEqual([CANNOT_BE_TOLD]);
    }
    expect(h.intents.calls).toBe(0);
  });

  it('[T06][F05] how the request stands is worded as the line is sent', async () => {
    const { h } = await offered(first(({ version }) => ({ version: version + 1 })));
    await answer(h, 'Yes.');
    await h.settle(1_000);
    const before = statusOf(h);
    h.speak('Yes.');
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    h.fakes.requests.update(open.requestId, { status: 'APPROVED_PENDING' });
    await h.settle();
    const now = statusOf(h);
    expect(now).not.toBe(before);
    expect(h.fresh()).toEqual([now]);
  });

  it('[T06][F05] a refusal that comes late: nothing for a yes until then, the refusal, and then how the request stands, for ten seconds from the consent', async () => {
    const { h } = await offered(
      (call) => () =>
        new Promise((resolve) => {
          call.scheduler.schedule(4_000, () => {
            resolve(err('staleVersion'));
          });
        }),
    );
    // Words come a second and a half after the last ones, unless the test says otherwise.
    expect(await answer(h, 'Yes.')).toEqual([]);
    expect(await answer(h, 'Yes.'), 'what comes of it is still to be said').toEqual([]);
    await h.settle(2_499);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([STATUS_CHANGED]);
    expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
    expect(await answer(h, 'Yes.', 4_000), 'ten seconds after the consent').toEqual([statusOf(h)]);
    expect(h.intents.calls).toBe(0);
    await answer(h, 'Yes.', 0);
    expect(h.intents.calls, 'after them it is speech as any other').toBe(1);
  });

  it('[T06][F05] a consent that the draft dialog failed on withdrew nothing either', async () => {
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        draft: {
          ...real.draft,
          consented: (confirmation, session, withdrawn) => {
            if (confirmation.subject.kind === 'withdrawal') throw lost;
            real.draft.consented(confirmation, session, withdrawn);
          },
        },
      }),
    });
    await WITHDRAWAL.open(h);
    await hearToTheEnd(h);
    await answer(h, 'Yes.');
    expect(await answer(h, 'Yes.')).toEqual(['Sending your request.']);
    actedOn(h, WITHDRAWAL, 0);
  });

  it('[T06][F05] after a withdrawal that went through a yes still gets nothing, also when the status cannot be told, and a no hears how the request stands', async () => {
    const { h, asked, hideRequest } = await offered((_, real) => real);
    expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
    expect(h.fakes.request.latest()?.status).toBe('WITHDRAWN');
    expect(await answer(h, 'Yes.')).toEqual([]);
    expect(await answer(h, 'No.')).toEqual([statusOf(h)]);
    hideRequest();
    expect(await answer(h, 'Yes.')).toEqual([]);
    expect(asked()).toBe(1);
    expect(h.intents.calls).toBe(0);
  });
});

describe('[T06] a second no that cut off the line about the cancelling before any of it was heard', () => {
  const AGAIN = 'unheardLineSaidAgain';
  const WAYS = [
    { by: 'a no', cancel: (h: ConversationHarness): Promise<void> => h.utter('No.') },
    {
      by: 'a 2',
      cancel: async (h: ConversationHarness): Promise<void> => {
        await h.settle(1_000);
        h.press('2');
      },
    },
  ];
  const CASES = BOTH.flatMap((waits) => WAYS.map((way) => ({ what: waits.what, waits, ...way })));

  /** What waits is heard to its end and cancelled, on a call that has reported its own speech. */
  async function cancelled(
    h: ConversationHarness,
    waits: Waits,
    cancel: (h: ConversationHarness) => Promise<void>,
  ): Promise<ConversationHarness> {
    platform(h, SPEECH_ON, SPEECH_OFF);
    await hearToTheEnd(h);
    await cancel(h);
    await h.settle();
    expect(h.fresh()).toEqual([waits.cancelled]);
    h.freshCalls();
    return h;
  }
  const logged = (h: ConversationHarness): number =>
    h.capture.records().filter(({ event }) => event === AGAIN).length;
  /** Said by itself when the cashier declines the request, on the sample basket. */
  const DECLINED =
    'The cashier declined your request for instant coffee. Two packets are on the register.';
  /** What a 5 says on the sample basket. */
  const RICE_OFFER =
    'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';

  it.each(CASES)(
    '[T06][F05] $what, after $by: that line again, for each such no, and nothing once it was heard; nothing is sent or withdrawn and no model is asked',
    async ({ waits, cancel }) => {
      const h = await cancelled(await opened(waits), waits, cancel);
      const book = h.fakes.requests.sent();
      expect(await over(h, 'No.')).toEqual([waits.cancelled]);
      expect(await over(h, 'No, no.')).toEqual([waits.cancelled]);
      expect(await over(h, 'Nope.')).toEqual([waits.cancelled]);
      expect(logged(h)).toBe(3);
      platform(h, SPEECH_ON, piece(waits.cancelled), SPEECH_OFF);
      expect(await answer(h, 'No.')).toEqual([]);
      expect(h.freshCalls(), 'steps of the dialogs').toEqual([]);
      expect(h.intents.calls).toBe(0);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.fakes.requests.sent()).toEqual(book);
      actedOn(h, waits, 0);
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, after $by: nothing when a part of it was heard, or when the call has never reported its own speech',
    async ({ waits, cancel }) => {
      const partly = await cancelled(await opened(waits), waits, cancel);
      const firstWord = waits.cancelled.split(' ')[0];
      expect(await over(partly, 'No.', firstWord)).toEqual([]);
      expect(await over(partly, 'No.')).toEqual([]);

      const silent = await opened(waits);
      await hearToTheEnd(silent);
      await cancel(silent);
      await silent.settle();
      expect(silent.fresh()).toEqual([waits.cancelled]);
      expect(await over(silent, 'No.')).toEqual([]);
      for (const h of [partly, silent]) {
        expect(logged(h)).toBe(0);
        expect(h.intents.calls).toBe(0);
      }
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, after $by: for ten seconds from the cancelling, which the line said again does not make longer',
    async ({ waits, cancel }) => {
      const h = await cancelled(await opened(waits), waits, cancel);
      expect(await over(h, 'No.')).toEqual([waits.cancelled]);
      await h.settle(JUST_ANSWERED_MS - 1_600);
      expect(await over(h, 'No.'), 'ten seconds after the cancelling').toEqual([waits.cancelled]);
      expect(h.intents.calls).toBe(0);
      await over(h, 'No.');
      expect(h.intents.calls, 'after them it is speech as any other').toBe(1);
      actedOn(h, waits, 0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, cancelled while its question still played: after a no the line comes again; after a 2 it cannot be told whether it was heard, and nothing is said',
    async (waits) => {
      const byVoice = await opened(waits);
      expect(await over(byVoice, 'No.', 'Instant')).toEqual([waits.cancelled]);
      expect(await over(byVoice, 'No.')).toEqual([waits.cancelled]);
      expect(logged(byVoice)).toBe(1);

      // What a key cut off is reported only once the line has been sent: it may be about that line.
      const byKey = await opened(waits);
      platform(byKey, SPEECH_ON);
      await byKey.settle(1_000);
      byKey.press('2');
      await byKey.settle(60);
      platform(byKey, SPEECH_OFF, piece('Instant'), INTERRUPT);
      await byKey.settle();
      expect(byKey.fresh()).toEqual([waits.cancelled]);
      expect(await over(byKey, 'No.')).toEqual([]);
      expect(logged(byKey)).toBe(0);

      for (const h of [byVoice, byKey]) {
        expect(h.intents.calls).toBe(0);
        actedOn(h, waits, 0);
      }
    },
  );

  it('[T06][F05] it is worded as it is sent: a request that is no longer open is never said to be, and its status is said in place of the line', async () => {
    let decided = false;
    const h = await staffedCall({
      parts: (real, deps) => {
        const { request } = deps.facades;
        // Decided before the call has heard of it.
        const open: RequestFacade['open'] = () => (decided ? null : request.open());
        const facades = { ...deps.facades, request: { ...request, open } };
        return { ...real, draft: createDraftDialog({ ...deps, facades }) };
      },
    });
    await WITHDRAWAL.open(h);
    await cancelled(h, WITHDRAWAL, (call) => call.utter('No.'));
    decided = true;
    for (let no = 0; no < 2; no += 1) {
      expect(await over(h, 'No.')).toEqual([statusOf(h)]);
    }
  });

  it('[T06][F05] the line that named the request names it again', async () => {
    const { h } = await askedBack(DRAFT);
    platform(h, SPEECH_ON, SPEECH_OFF);
    const named = 'Your request for instant coffee was cancelled. Nothing was sent.';
    expect(await answer(h, 'No.')).toEqual([named]);
    expect(await over(h, 'No.')).toEqual([named]);
    expect(await over(h, 'No.')).toEqual([named]);
  });

  it('[T06][F05] an outcome said since tells more: the line is not said again after it', async () => {
    const h = await cancelled(await opened(WITHDRAWAL), WITHDRAWAL, (call) => call.utter('No.'));
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    h.fakes.requests.update(open.requestId, { status: 'DECLINED' });
    await h.settle(100);
    expect(h.fresh(), 'lines that tell of the decision').toEqual([DECLINED]);
    expect(await over(h, 'No.'), 'nothing is said for the no').toEqual([]);
    expect(logged(h)).toBe(0);
    expect(h.intents.calls).toBe(0);
  });

  it('[T06][F05] nor when that outcome goes out ahead of it, once the no had asked for it', async () => {
    const h = await cancelled(await opened(WITHDRAWAL), WITHDRAWAL, (call) => call.utter('No.'));
    const open = h.fakes.request.open();
    if (open === null) throw new Error('No request is open.');
    platform(h, CALLER_ON, INTERRUPT);
    await h.settle(500);
    platform(h, CALLER_OFF, prompt('No.'));
    h.fakes.requests.update(open.requestId, { status: 'DECLINED' });
    await h.settle(100);
    expect(h.fresh(), 'the decision, and nothing for the no').toEqual([DECLINED]);
    expect(logged(h)).toBe(0);
  });

  it('[T06][F05] with another answer sent since, or on its way, or with a question waiting by then, it is not said', async () => {
    let view: FlowSession | null = null;
    const solo: SoloDialog = {
      started: ({ session }) => {
        view = session;
      },
      heard: () => undefined,
      reviewTotalSaid: () => undefined,
      input: () => undefined,
      stop: () => undefined,
    };
    const other = 'You can ask about another item.';
    const cancelledSolo = async (): Promise<{ h: ConversationHarness; say: () => void }> => {
      const h = await soloCall({ parts: (real) => ({ ...real, solo }) });
      await DRAFT.open(h);
      await cancelled(h, DRAFT, (call) => call.utter('No.'));
      return {
        h,
        say: () => {
          if (view === null) throw new Error('The demo has not begun.');
          view.speech.say({ priority: 'answer', render: () => other });
        },
      };
    };

    const since = await cancelledSolo();
    since.say();
    await since.h.settle();
    expect(since.h.fresh()).toEqual([other]);
    expect(await over(since.h, 'No.')).toEqual([]);

    const onItsWay = await cancelledSolo();
    platform(onItsWay.h, CALLER_ON, INTERRUPT);
    onItsWay.say();
    onItsWay.h.speak('No.');
    await onItsWay.h.settle();
    expect(onItsWay.h.fresh()).toEqual([other]);

    const waiting = await cancelledSolo();
    platform(waiting.h, CALLER_ON, INTERRUPT);
    waiting.h.speak('No.');
    waiting.h.view().gate.begin({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('another-draft') },
      targetVersion: 1,
      currentTargetVersion: () => 1,
      readback: () => 'Another question?',
      expiresAt: waiting.h.scheduler.now() + 45_000,
    });
    await waiting.h.settle();
    expect(waiting.h.fresh()).toEqual(['Another question?']);

    for (const { h } of [since, onItsWay, waiting]) {
      expect(logged(h)).toBe(0);
      expect(h.intents.calls).toBe(0);
    }
  });

  it('[T06][F05] a yes is not answered as a no is: one after a no is speech as any other, which has an answer that nobody heard said again before its own, and one after a yes gets nothing', async () => {
    const no = await cancelled(await opened(DRAFT), DRAFT, (call) => call.utter('No.'));
    // The model is asked, and knows no such request. As for any words that ask for nothing new, the
    // answer that they cut off before any of it was heard is said first.
    expect(await over(no, 'Yes.')).toEqual([DRAFT.cancelled, CANNOT_HELP_FIRST]);
    expect(logged(no), 'said again once').toBe(1);
    expect(no.intents.calls).toBe(1);
    actedOn(no, DRAFT, 0);

    const yes = await opened(DRAFT);
    platform(yes, SPEECH_ON, SPEECH_OFF);
    await hearToTheEnd(yes);
    expect(await answer(yes, 'Yes.')).toEqual([statusOf(yes)]);
    expect(await over(yes, 'Yes.')).toEqual([]);
    expect(yes.intents.calls).toBe(0);
    actedOn(yes, DRAFT, 1);
  });

  it('[T06][F05] once the caller has done something else, a no is speech as any other', async () => {
    const h = await cancelled(await opened(DRAFT), DRAFT, (call) => call.utter('No.'));
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([RICE_OFFER]);
    // The model is asked, and knows no such request. The answer to the key, which the no cut off
    // before any of it was heard, is said first, and not the line about the cancelling.
    expect(await over(h, 'No.')).toEqual([RICE_OFFER, CANNOT_HELP_FIRST]);
    expect(h.intents.calls).toBe(1);
  });

  it('[T06][F05] a 7 after it says that line once more, as it does after the line as it was first said', async () => {
    const h = await cancelled(await opened(DRAFT), DRAFT, (call) => call.utter('No.'));
    expect(await over(h, 'No.')).toEqual([DRAFT.cancelled]);
    for (let seven = 0; seven < 2; seven += 1) {
      h.press('7');
      await h.settle();
      expect(h.fresh()).toEqual([DRAFT.cancelled]);
    }
    actedOn(h, DRAFT, 0);
  });
});

describe('[F04] a sound that ended a question, with no words after it', () => {
  it('[F04] the caller is asked to say it again, once', async () => {
    const h = await staffedCall();
    h.intents.script('What is the total?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    expect(await answer(h, 'What is the total?')).toEqual([]);
    await h.settle(500);
    h.interrupt();
    await h.settle(4_999);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([SAY_AGAIN]);
    await h.settle(60_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[F04] words that do come are answered, and nobody is asked again', async () => {
    const h = await staffedCall();
    h.intents.script('What is the total?', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    await answer(h, 'What is the total?');
    await h.settle(500);
    h.interrupt();
    expect(await answer(h, 'How much is the rice?')).toHaveLength(1);
    await h.settle(60_000);
    expect(h.fresh()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The solo dialog, and the log
 * ------------------------------------------------------------------------------------------ */

describe('[T06][F06] the solo dialog hears of every answer that the gate took', () => {
  /** A solo call that counts how often its solo dialog was told that the caller did something. */
  async function countedCall(): Promise<{
    readonly h: ConversationHarness;
    readonly inputs: () => number;
  }> {
    let inputs = 0;
    const h = await soloCall({
      parts: (real) => {
        const solo: SoloDialog = {
          started: () => undefined,
          heard: () => undefined,
          reviewTotalSaid: () => undefined,
          input: () => {
            inputs += 1;
          },
          stop: () => undefined,
        };
        return { ...real, solo };
      },
    });
    return { h, inputs: () => inputs };
  }

  it('[T06][F06] a yes that sends, one that does not count, and a no', async () => {
    const { h, inputs } = await countedCall();
    const toldFor = async (words: string): Promise<{ told: number; result: unknown }> => {
      // The platform's two reports of the voice are told as well; only the words are counted here.
      await h.settle(1_000);
      const before = inputs();
      await h.utter(words);
      await h.settle();
      return { told: inputs() - before, result: answersLogged(h).at(-1) };
    };
    const voiceOnly = 2;
    await DRAFT.open(h);
    expect(await toldFor('Yes.')).toEqual({
      told: voiceOnly + 1,
      result: { answer: 'yes', result: 'not-armed' },
    });
    expect(await toldFor('No.')).toEqual({
      told: voiceOnly + 1,
      result: { answer: 'no', result: 'cancelled' },
    });
    h.fresh();
    await DRAFT.open(h);
    await hearToTheEnd(h);
    expect(await toldFor('Yes.')).toEqual({
      told: voiceOnly + 1,
      result: { answer: 'yes', result: 'consented' },
    });
  });
});

describe('[T06][T15] the log tells what was made of an answer, in fixed words, and never what was said', () => {
  it('[T06][T15] one line for each answer to a request that waits, and none for any other words', async () => {
    const { h, resolver } = await openedWith(DRAFT);
    await answer(h, 'Yes, please.');
    resolver.next = UNSUPPORTED;
    await answer(h, 'Tell me a story about a fox.');
    await hearToTheEnd(h);
    await answer(h, 'Yes, please.');
    // Nothing waits any more: neither of these is an answer to it.
    await answer(h, 'Yes, please.');
    resolver.next = TOTAL;
    await answer(h, 'What is the total?');
    expect(answersLogged(h)).toEqual([
      { answer: 'yes', result: 'not-armed' },
      { answer: 'unclear', result: 'unclear' },
      { answer: 'yes', result: 'consented' },
    ]);
    const lines = h.capture.records().filter(({ event }) => event === 'spokenAnswer');
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(
        ['answer', 'call', 'event', 'level', 'msg', 'result', 'time'].sort(),
      );
    }
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/please|fox|story|total\?/iu);
  });
});

describe('[T06] what else ends what waits', () => {
  it('[T06][F05] the item changed on the bill since it was read back: the caller is told, and a yes said then sends nothing', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    h.fakes.register.setQuantity(COFFEE, 3);
    await h.settle(3_000);
    expect(h.fresh()).toEqual([
      'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
      'Instant coffee. Three packets are on the register.',
    ]);
    expect(h.callSession.gate.pending(), 'the request ended with the change').toBeNull();
    expect((await answer(h, 'Yes.')).length, 'lines said for the yes').toBeGreaterThan(0);
    actedOn(h, DRAFT, 0);
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[T06][F05] star turns listening off: the request ends, and a yes said then is not heard', async () => {
    const h = await opened(DRAFT);
    await hearToTheEnd(h);
    h.press('*');
    await h.settle();
    h.fresh();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(await answer(h, 'Yes.')).toEqual([]);
    h.press('*');
    await h.settle();
    h.fresh();
    await answer(h, 'Yes.');
    actedOn(h, DRAFT, 0);
  });

  it('[T06][F05] a request sent with a 1 leaves nothing for a yes to send', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    h.fresh();
    await h.utter('Yes.', 20_000);
    await h.settle(5_000);
    expect(h.fakes.requests.sent()).toHaveLength(1);
    actedOn(h, DRAFT, 1);
  });
});
