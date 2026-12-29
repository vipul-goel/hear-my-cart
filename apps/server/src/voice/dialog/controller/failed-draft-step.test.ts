import type { Request } from '@hear-my-cart/contracts';
import { err } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type {
  DraftRefusal,
  LineFacts,
  SpokenItem,
  VoiceFacades,
} from '../../../services/facade.js';
import type {
  CallFlow,
  Confirmation,
  FlowConsentGate,
  FlowSession,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import { MAX_INTERRUPTED_READBACKS, REPLAY_HOLD_LIMIT_MS } from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { createDraftDialog } from '../draft/index.js';
import type { DraftDialog, ProposedChange, Resolution, Resolver } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import { HELP_IN_OTHER_WORDS, REPEAT_IN_OTHER_WORDS } from './key-lines-support.js';
import {
  QUIET_MS,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * A step that fails while the call handles the caller's words, when a request waits for its key
 * (docs/TRD.md, section 9.4; docs/EDGE_CASES.md, EC-CONS-25). While the call is still working out
 * a caller utterance heard in full since the readback began, a 1 sends nothing; the first 1 pressed
 * in that wait ends it and has the question read again, so only a 1 after that reading sends. Words
 * a step failed on are never worked out, also when the step is the draft dialog's own: a new draft
 * the draft facade fails on, a line of the dialog's that the speech queue cannot take, or an offer
 * to withdraw that the gate cannot open. The draft dialog catches and logs such a failure itself,
 * and the turn is still not reported to the gate as worked out. So the first 1 after it sends or
 * withdraws nothing: the caller is told so and hears the question again. A 1 before that was heard
 * does nothing either, and a fresh 1 after it sends or withdraws once, the request that was waiting.
 *
 * A line said in answer to a turn that was not reported names no 1, since a 1 would not count
 * then: a refusal is said alone, and the question is read again only by the call's own silence
 * after it, and spoken help and a spoken repeat name 2, 7 and star. The same refusal and help in a
 * turn on which nothing failed are followed at once by the question, read again, and a fresh 1
 * counts once that was heard; the repeat then names 1 as well, and that 1 counts at once.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee: the keypad
 * menu drafts its removal and the readback is heard to the end, or sends it and 6 offers to
 * withdraw it, heard to the end. The resolver answers each utterance as the test says, with no
 * model. The steps that fail are test doubles: the draft facade's create throws; the view of the
 * session that the draft dialog is handed cannot queue a line, or cannot open a confirmation; or
 * the gate cannot be read, once, while the caller's words arrive.
 */

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;

/* What the call says, word for word. */

const CANNOT_CHECK = 'I cannot check the bill right now.';
const FILTER_NOT_ON_BILL = 'Filter coffee is not on the bill.';
const NO_CHANGE = 'Nothing was sent. The bill shows two packets of instant coffee.';
const REQUEST_OPEN = 'A request is already open. Press 6 for its status.';
const OFFER_FAILED =
  'I could not offer to withdraw your request. Nothing was sent. Your request was not withdrawn.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';
const TOO_EARLY =
  'That key came before the message finished, so it did not count. Nothing was sent.';
const INTERRUPTED = 'The message was interrupted, so that key did not count. Nothing was sent.';

/** For a 1 that did not count, as words of the caller were open: the question follows. */
const NOT_SENT = 'Nothing was sent yet. Let me ask again.';
const NOT_WITHDRAWN = 'Your request was not withdrawn yet. Let me ask again.';

/** Help while the question is read again after it: 2 and star. */
const DRAFT_KEYS_AS_READ = 'Press 2 to cancel it, or star to pause speech.';
const OFFER_KEYS_AS_READ = 'Press 2 to keep it, or star to pause speech.';

/** A spoken repeat while armed, in a turn reported as worked out: 1, 2, 7 and star. */
const DRAFT_KEYS =
  'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, or star to pause speech.';
const OFFER_KEYS =
  'Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, or star to pause speech.';

/** Both in a turn that was not reported, when a 1 would not count: 2, 7 and star. */
const DRAFT_KEYS_WITHOUT_ONE =
  'Press 2 to cancel it, 7 to hear the request again, or star to pause speech.';
const OFFER_KEYS_WITHOUT_ONE =
  'Press 2 to keep it, 7 to hear the offer again, or star to pause speech.';

/* Steps that fail. */

/** A step a test makes fail: it fails once for each time it was armed. */
interface Fault {
  /** How many more times the step fails. */
  armed: number;
  /** How many times it has failed. */
  fired: number;
}

function fault(): Fault {
  return { armed: 0, fired: 0 };
}

/** True when the step fails now; each failure is counted. */
function trip(step: Fault): boolean {
  if (step.armed <= 0) return false;
  step.armed -= 1;
  step.fired += 1;
  return true;
}

/** What a test changes in its call. Nothing fails, and nothing is refused, until a test says so. */
interface Doubles {
  /** The draft facade's create: it throws. */
  readonly create: Fault;
  /** While set, the draft facade's create refuses every change for this reason instead. */
  refusal: DraftRefusal | null;
  /** The speech queue of the session the draft dialog is handed: it throws on a line. */
  readonly draftSay: Fault;
  /** The gate of the session the draft dialog is handed: it throws as it opens a confirmation. */
  readonly draftBegin: Fault;
  /** The gate, read by the conversation while the caller's words arrive: it throws. */
  readonly arrival: Fault;
}

/** The session as it is, with the speech queue and the gate given in place of its own. */
function viewWith(session: FlowSession, speech: SpeechQueue, gate: FlowConsentGate): FlowSession {
  return Object.freeze({
    handle: session.handle,
    turns: session.turns,
    input: session.input,
    speech,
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
}

/**
 * The draft dialog, handed a view of the session that fails as the test says whenever it proposes
 * a change or offers to withdraw a request: its speech queue throws on a line while `draftSay` is
 * armed, and its gate throws as it opens a confirmation while `draftBegin` is armed. Every other
 * method of the dialog gets the session as it is.
 */
function failingDraftDialog(dialog: DraftDialog, doubles: Doubles): DraftDialog {
  const views = new WeakMap<FlowSession, FlowSession>();
  const failing = (session: FlowSession): FlowSession => {
    const known = views.get(session);
    if (known !== undefined) return known;
    const speech: SpeechQueue = Object.freeze({
      say(utterance: Utterance): UtteranceId {
        if (trip(doubles.draftSay)) throw new Error('The speech queue cannot take this line.');
        return session.speech.say(utterance);
      },
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
    });
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => {
        if (trip(doubles.draftBegin)) throw new Error('The gate cannot open this confirmation.');
        return session.gate.begin(request);
      },
      pending: () => session.gate.pending(),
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
    const view = viewWith(session, speech, gate);
    views.set(session, view);
    return view;
  };
  return Object.freeze({
    ...dialog,
    propose: (change: ProposedChange, session: FlowSession) =>
      dialog.propose(change, failing(session)),
    offerWithdrawal: (request: Request, session: FlowSession) => {
      dialog.offerWithdrawal(request, failing(session));
    },
  });
}

/**
 * The conversation over a view of the session whose gate throws when it is read while `arrival` is
 * armed and the caller's words are arriving: from the moment the session hands the conversation a
 * final utterance until the conversation returns from it. The answer to the words comes later, and
 * reads the gate as it is.
 */
function failingAsWordsArrive(flow: CallFlow, arrival: Fault): CallFlow {
  let arriving = false;
  let wrapped: FlowSession | null = null;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => session.gate.begin(request),
      pending: () => {
        if (arriving && trip(arrival)) throw new Error('The gate cannot be read now.');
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
    wrapped = viewWith(session, session.speech, gate);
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
      arriving = true;
      try {
        flow.speech(spoken, view(session));
      } finally {
        arriving = false;
      }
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

/* The call. */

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

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: TestResolver;
  readonly doubles: Doubles;
}

/**
 * A staffed call with the test's resolver and the real draft dialog, over a draft facade, a view of
 * the session for the draft dialog and a view of the session for the conversation, each of which
 * fails only when the test says so.
 */
async function call(): Promise<Call> {
  const resolver = testResolver();
  const doubles: Doubles = {
    create: fault(),
    refusal: null,
    draftSay: fault(),
    draftBegin: fault(),
    arrival: fault(),
  };
  const h = await staffedCall({
    flow: (deps) => {
      const drafts = deps.facades.draft;
      const facades: VoiceFacades = {
        ...deps.facades,
        draft: {
          ...drafts,
          create: (lineId, proposal) => {
            if (trip(doubles.create)) throw new Error('The draft facade failed on this change.');
            const refusal = doubles.refusal;
            return refusal === null ? drafts.create(lineId, proposal) : err(refusal);
          },
        },
      };
      const draft = failingDraftDialog(createDraftDialog({ ...deps, facades }), doubles);
      const parts = { ...conversationParts(deps), resolver, draft };
      return failingAsWordsArrive(createConversationFlow(deps, parts), doubles.arrival);
    },
  });
  return { h, resolver, doubles };
}

function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('No confirmation is pending.');
  return pending;
}

/** Checks that a confirmation of the kind waits armed, and gives the words of its reading. */
function armed(h: ConversationHarness, kind: Confirmation['subject']['kind']): string {
  const pending = pendingOf(h);
  expect(pending.subject.kind, 'what waits for its key').toBe(kind);
  expect(pending.state, 'it was heard to the end').toBe('armed');
  const reading = h.tracker.sent().find((sent) => sent.id === pending.utteranceId)?.text;
  if (reading === undefined) throw new Error('No reading was sent.');
  h.fresh();
  return reading;
}

/** The keypad menu drafts the removal of instant coffee, and its readback is heard to the end. */
async function removalArmed(h: ConversationHarness): Promise<string> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.armReadback();
  return armed(h, 'draft');
}

/** The removal of instant coffee is sent; 6 offers to withdraw it, heard to the end. */
async function offerArmed(h: ConversationHarness): Promise<string> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  expect(h.fakes.request.open(), 'the request is open').not.toBeNull();
  h.press('6');
  await h.settle();
  await h.armReadback();
  return armed(h, 'withdrawal');
}

function lineOf(h: ConversationHarness, sku: string): LineFacts {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error('That item is not on the bill.');
  return line;
}

/** The catalog's item for a SKU, as the call's view of the bill names it. */
function catalogItem(h: ConversationHarness, sku: string): SpokenItem {
  const view = h.fakes.query.view();
  const item = view.available ? view.catalog.find((entry) => entry.sku === sku) : undefined;
  if (item === undefined) throw new Error('The catalog has no such item.');
  return item;
}

function changeOf(line: LineFacts, proposal: ProposedChange['proposal']): Resolution {
  return { kind: 'change', change: { lineId: line.lineId, proposal } };
}

/** Words that remove the rice, a line other than the one a request is waiting for. */
const removeRice = (h: ConversationHarness): Resolution =>
  changeOf(lineOf(h, 'RIC'), { kind: 'remove' });

/** Words that make the instant coffee two packets, as many as the bill shows. */
const coffeeToTwo = (h: ConversationHarness): Resolution =>
  changeOf(lineOf(h, 'COF-I'), { kind: 'setQuantity', quantity: 2 });

/** The resolver's refusal of filter coffee, which is not on the bill. */
const filterNotOnBill = (h: ConversationHarness): Resolution => ({
  kind: 'refuse',
  reason: 'notOnBill',
  item: catalogItem(h, 'COF-F'),
});

/** The question back about a change: how many packets of instant coffee should remain. */
const howManyRemain = (h: ConversationHarness): Resolution => ({
  kind: 'clarify',
  question: { kind: 'howManyRemain', item: lineOf(h, 'COF-I').item },
});

/* What the call did. */

/** What the call did with one utterance. */
interface Heard {
  /** Every text the caller heard for it. */
  readonly said: string[];
  /** True when the gate was told, by the time the call was quiet again, that it was worked out. */
  readonly reported: boolean;
}

/** The caller says the words, and the call answers them. */
async function speak(h: ConversationHarness, words: string): Promise<Heard> {
  h.fresh();
  const before = h.turns.length;
  h.speak(words);
  await h.settle(TURN_MS);
  const spoken = h.turns[before];
  if (spoken === undefined || h.turns.length !== before + 1) {
    throw new Error('The words did not reach the conversation as one turn.');
  }
  return { said: h.fresh(), reported: h.understood.includes(spoken.turn) };
}

/** The caller presses keys; gives what the caller heard until the call was quiet again. */
async function pressed(h: ConversationHarness, keys: string): Promise<string[]> {
  h.fresh();
  h.press(keys);
  await h.settle(TURN_MS);
  return h.fresh();
}

/** Every send and withdrawal through the request facade, oldest first. */
function consents(h: ConversationHarness): string[] {
  return h.trace.filter(
    (entry) => entry === 'facade request.submit' || entry === 'facade request.withdraw',
  );
}

/** Every request the call has sent, oldest first: its item, its kind and its status now. */
function requests(h: ConversationHarness): string[] {
  const view = h.fakes.query.view();
  const lines = view.available ? [...view.lines, ...view.removed] : [];
  return h.fakes.requests.sent().map((request) => {
    const item = lines.find((line) => line.lineId === request.lineId)?.item.spokenName;
    return `${item ?? 'an item'}: ${request.kind}, ${request.status}`;
  });
}

/** The steps the conversation logged as failed, oldest first. */
function conversationFailures(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** The steps the draft dialog logged as failed, oldest first. */
function draftFailures(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'draftDialogFailed')
    .map((record) => record.step);
}

/** How many steps the conversation, then the draft dialog, have logged as failed so far. */
function failureCounts(h: ConversationHarness): readonly [number, number] {
  return [conversationFailures(h).length, draftFailures(h).length];
}

/** Nothing was logged as failed since the counts were taken, by the conversation or the dialog. */
function expectNothingFailed(h: ConversationHarness, since: readonly [number, number]): void {
  expect(
    [conversationFailures(h).slice(since[0]), draftFailures(h).slice(since[1])],
    'what the conversation and the draft dialog logged as failed',
  ).toEqual([[], []]);
}

/* What waits for its key. */

/** What waits for its key in a test, and what the call says and does about it. */
interface Waiting {
  /** As the test names say it. */
  readonly name: string;
  /** What a 1 that counts does to it, as the test names say it: it sends, or it withdraws. */
  readonly does: string;
  /** What 2 does to it, as the test names say it. */
  readonly two: string;
  /** Brings a staffed call that has just started to the state, armed; gives the words read. */
  readonly reach: (h: ConversationHarness) => Promise<string>;
  /** What the caller is told for a 1 that did not count, before the question is read again. */
  readonly notCounted: string;
  /** Help in a turn reported as worked out, the question to be read again after it. */
  readonly keysAsRead: string;
  /** A spoken repeat in a turn reported as worked out. */
  readonly keys: string;
  /** Help and a spoken repeat in a turn that was not reported. */
  readonly keysWithoutOne: string;
  /** What 2 gets. */
  readonly ended: string;
  /** The step through the request facade that a 1 that counts makes. */
  readonly step: string;
  /** The requests the call has while it waits. */
  readonly requestsBefore: readonly string[];
  /** The requests the call has once one 1 that counts has acted on it. */
  readonly requestsAfter: readonly string[];
}

const DRAFT: Waiting = {
  name: 'the removal of the instant coffee',
  does: 'sends',
  two: 'cancels it',
  reach: removalArmed,
  notCounted: NOT_SENT,
  keysAsRead: DRAFT_KEYS_AS_READ,
  keys: DRAFT_KEYS,
  keysWithoutOne: DRAFT_KEYS_WITHOUT_ONE,
  ended: CANCELLED,
  step: 'facade request.submit',
  requestsBefore: [],
  requestsAfter: ['instant coffee: remove, QUEUED'],
};

const OFFER: Waiting = {
  name: 'the offer to withdraw the sent removal',
  does: 'withdraws',
  two: 'keeps the request',
  reach: offerArmed,
  notCounted: NOT_WITHDRAWN,
  keysAsRead: OFFER_KEYS_AS_READ,
  keys: OFFER_KEYS,
  keysWithoutOne: OFFER_KEYS_WITHOUT_ONE,
  ended: KEPT,
  step: 'facade request.withdraw',
  requestsBefore: ['instant coffee: remove, QUEUED'],
  requestsAfter: ['instant coffee: remove, WITHDRAWN'],
};

/**
 * The words were not reported as worked out, and the first 1 after them sends or withdraws nothing:
 * the caller is told so and hears the question, `reading`, again; it still waits, being read. Gives
 * how many sends and withdrawals there had been before that 1.
 */
async function expectHeld(
  h: ConversationHarness,
  waiting: Waiting,
  heard: Heard,
  reading: string,
): Promise<number> {
  const mark = consents(h).length;
  const first = await pressed(h, '1');
  expect(
    { reported: heard.reported, sentOrWithdrawn: consents(h).slice(mark), said: first },
    'whether the turn was reported; what the first 1 sent or withdrew, and what the caller heard',
  ).toEqual({ reported: false, sentOrWithdrawn: [], said: [waiting.notCounted, reading] });
  expect(h.callSession.gate.pending()?.state, 'the request still waits, read again').toBe(
    'reading',
  );
  expect(requests(h), 'the requests after the first 1').toEqual(waiting.requestsBefore);
  return mark;
}

/**
 * The question is being read again. A 1 before it was heard sends and withdraws nothing; once it
 * was heard to its end, one fresh 1 sends or withdraws once, the request that was waiting.
 */
async function expectOnceWhenHeard(
  h: ConversationHarness,
  waiting: Waiting,
  mark: number,
): Promise<void> {
  expect(await pressed(h, '1'), 'what a 1 gets before the question was heard').toEqual([TOO_EARLY]);
  expect(consents(h).slice(mark), 'sent or withdrawn before the question was heard').toEqual([]);
  expect(requests(h), 'the requests until then').toEqual(waiting.requestsBefore);
  await h.armReadback();
  await pressed(h, '1');
  expect(consents(h).slice(mark), 'sent or withdrawn by one 1 after it').toEqual([waiting.step]);
  expect(requests(h), 'the requests after that 1').toEqual(waiting.requestsAfter);
}

/** As `expectHeld`; then one fresh 1 acts once, only when the question was heard again. */
async function expectHeldThenOnce(
  h: ConversationHarness,
  waiting: Waiting,
  heard: Heard,
  reading: string,
): Promise<void> {
  await expectOnceWhenHeard(h, waiting, await expectHeld(h, waiting, heard, reading));
}

/**
 * The words were reported as worked out, and one 1 at once sends or withdraws once, what was
 * waiting.
 */
async function expectOnceByOne(
  h: ConversationHarness,
  waiting: Waiting,
  heard: Heard,
): Promise<void> {
  const mark = consents(h).length;
  const said = await pressed(h, '1');
  expect(
    { reported: heard.reported, sentOrWithdrawn: consents(h).slice(mark) },
    'whether the turn was reported; what one 1 sent or withdrew',
  ).toEqual({ reported: true, sentOrWithdrawn: [waiting.step] });
  expect(said, 'what the caller hears for the 1').not.toContain(waiting.notCounted);
  expect(requests(h), 'the requests after the 1').toEqual(waiting.requestsAfter);
}

/* The cases. */

/** A step inside the draft dialog that fails on the caller's words, and how a test gets there. */
interface FailingStep {
  readonly what: string;
  readonly waiting: Waiting;
  readonly words: string;
  readonly answer: (h: ConversationHarness) => Resolution;
  readonly fault: 'create' | 'draftSay' | 'draftBegin';
  /** The step the draft dialog logs as failed. */
  readonly logged: string;
  /** What the caller hears for the words, where it does not depend on whether they were reported. */
  readonly heard: ((h: ConversationHarness) => readonly string[]) | null;
}

const FAILING_STEPS: readonly FailingStep[] = [
  {
    what: 'the draft facade throws as it makes the draft for removing the rice, with the removal of the instant coffee armed',
    waiting: DRAFT,
    words: 'Remove the rice.',
    answer: removeRice,
    fault: 'create',
    logged: 'create',
    heard: null,
  },
  {
    what: "the draft service refuses two packets of instant coffee, as many as the bill shows, and the speech queue throws on the draft dialog's line, with the removal of the instant coffee armed",
    waiting: DRAFT,
    words: 'Make the coffee two.',
    answer: coffeeToTwo,
    fault: 'draftSay',
    logged: 'say',
    heard: () => [],
  },
  {
    what: 'the gate throws as the offer to withdraw is opened for the status asked for in speech, with the earlier offer armed',
    waiting: OFFER,
    words: 'What is happening with my request?',
    answer: () => ({ kind: 'status' }),
    fault: 'draftBegin',
    logged: 'offer',
    heard: (h) => [
      requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
      OFFER_FAILED,
    ],
  },
  {
    what: 'the draft facade throws as it makes the draft for removing the rice, with the offer to withdraw the sent removal armed',
    waiting: OFFER,
    words: 'Remove the rice.',
    answer: removeRice,
    fault: 'create',
    logged: 'create',
    heard: null,
  },
  {
    what: "the draft service refuses a change while a request is open, and the speech queue throws on the draft dialog's line, with the offer to withdraw the sent removal armed",
    waiting: OFFER,
    words: 'Make the coffee two.',
    answer: coffeeToTwo,
    fault: 'draftSay',
    logged: 'say',
    heard: () => [],
  },
];

/** A line the conversation says itself in answer to words that lead to no draft. */
interface OwnLine {
  readonly what: string;
  readonly waiting: Waiting;
  readonly words: string;
  readonly answer: (h: ConversationHarness) => Resolution;
  /** True for a question back the resolver marks as belonging to a change. */
  readonly marked: boolean;
  /** The line's own words, with nothing after them. */
  readonly line: string;
}

const OWN_LINES: readonly OwnLine[] = [
  ...[DRAFT, OFFER].map((waiting) => ({
    what: "the resolver's refusal of filter coffee, which is not on the bill",
    waiting,
    words: 'Remove the filter coffee.',
    answer: filterNotOnBill,
    marked: false,
    line: FILTER_NOT_ON_BILL,
  })),
  {
    what: 'the line that a request is already open, said in place of a question back about a change',
    waiting: OFFER,
    words: 'Take some of the coffee off.',
    answer: howManyRemain,
    marked: true,
    line: REQUEST_OPEN,
  },
];

/** The test's resolver gives the line's answer to the next utterance. */
function answerWith(current: Call, line: OwnLine): void {
  const resolution = line.answer(current.h);
  if (line.marked) current.resolver.mark(resolution);
  current.resolver.next = resolution;
}

/** The draft dialog's refusal of a change, in a turn on which nothing failed. */
interface DialogRefusal {
  readonly what: string;
  readonly waiting: Waiting;
  readonly words: string;
  readonly answer: (h: ConversationHarness) => Resolution;
  /** The refusal the draft facade is set to give, or null for the one it gives by itself. */
  readonly refusal: DraftRefusal | null;
  /** The refusal's own words. */
  readonly line: string;
}

const DIALOG_REFUSALS: readonly DialogRefusal[] = [
  ...[DRAFT, OFFER].map((waiting) => ({
    what: 'that it cannot check the bill, as the draft facade refuses the draft for removing the rice',
    waiting,
    words: 'Remove the rice.',
    answer: removeRice,
    refusal: 'unavailable' as const,
    line: CANNOT_CHECK,
  })),
  {
    what: 'of two packets of instant coffee, as many as the bill shows',
    waiting: DRAFT,
    words: 'Make the coffee two.',
    answer: coffeeToTwo,
    refusal: null,
    line: NO_CHANGE,
  },
  {
    what: 'of a change while a request is open',
    waiting: OFFER,
    words: 'Make the coffee two.',
    answer: coffeeToTwo,
    refusal: null,
    line: REQUEST_OPEN,
  },
];

/** Spoken help, or a spoken repeat, while something waits for its key. */
interface Asked {
  /** As the test names say it. */
  readonly asked: string;
  readonly resolution: Resolution;
  readonly words: string;
  readonly waiting: Waiting;
}

const ASKED: readonly Asked[] = [
  { asked: 'spoken help', resolution: { kind: 'help' } as const, words: HELP_IN_OTHER_WORDS },
  {
    asked: 'a spoken repeat',
    resolution: { kind: 'repeat' } as const,
    words: REPEAT_IN_OTHER_WORDS,
  },
].flatMap((asked) => [DRAFT, OFFER].map((waiting) => ({ ...asked, waiting })));

/**
 * What waits is armed; spoken help or a repeat comes in a turn on which the gate could not be read
 * as the words arrived. The line names 2, 7 and star and no 1, the turn is not reported, and the
 * first 1 sends or withdraws nothing and has the question read again. Gives the call, the words of
 * the reading, and how many sends and withdrawals there had been before that 1.
 */
async function askedInFailedTurn(
  row: Asked,
): Promise<{ readonly h: ConversationHarness; readonly reading: string; readonly mark: number }> {
  const { h, resolver, doubles } = await call();
  const reading = await row.waiting.reach(h);
  resolver.next = row.resolution;
  const logged = conversationFailures(h).length;
  doubles.arrival.armed = 1;

  const heard = await speak(h, row.words);
  expect(doubles.arrival.fired, 'the gate could not be read as the words arrived').toBe(1);
  expect(conversationFailures(h).slice(logged), 'what the conversation logged as failed').toContain(
    'gate',
  );
  expect(heard.said, 'what the caller hears for the words').toEqual([row.waiting.keysWithoutOne]);
  const mark = await expectHeld(h, row.waiting, heard, reading);
  return { h, reading, mark };
}

describe('[T06] a step that fails inside the draft dialog keeps the wait after the words', () => {
  for (const step of FAILING_STEPS) {
    const { does } = step.waiting;
    it(`[T06] ${step.what}: the turn is not reported; the first 1 ${does} nothing and has the question read again; a fresh 1 ${does} it once, only when that was heard`, async () => {
      const { h, resolver, doubles } = await call();
      const reading = await step.waiting.reach(h);
      resolver.next = step.answer(h);
      const logged = draftFailures(h).length;
      doubles[step.fault].armed = 1;

      const heard = await speak(h, step.words);
      expect(doubles[step.fault].fired, 'the step failed').toBe(1);
      expect(draftFailures(h).slice(logged), 'what the draft dialog logged as failed').toContain(
        step.logged,
      );
      if (step.heard !== null) {
        expect(heard.said, 'what the caller hears for the words').toEqual(step.heard(h));
      }
      await expectHeldThenOnce(h, step.waiting, heard, reading);
    });
  }
});

describe('[T06] a refusal in answer to words a step failed on is said alone', () => {
  for (const waiting of [DRAFT, OFFER]) {
    it(`[T06] the draft facade throws as it makes the draft for removing the rice, with ${waiting.name} armed: the whole of what the call says for the words is that it cannot check the bill, and only once it has been silent for a while after that is the question read again`, async () => {
      const { h, resolver, doubles } = await call();
      const reading = await waiting.reach(h);
      resolver.next = removeRice(h);
      const logged = draftFailures(h).length;
      doubles.create.armed = 1;

      const heard = await speak(h, 'Remove the rice.');
      expect(doubles.create.fired, 'the draft facade threw').toBe(1);
      expect(draftFailures(h).slice(logged), 'what the draft dialog logged as failed').toContain(
        'create',
      );
      expect(heard.said, 'what the caller hears for the words').toEqual([CANNOT_CHECK]);
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the call says after that silence').toEqual([reading]);
    });
  }
});

describe('[T06] a line in answer to words on which a step failed as they arrived names no 1', () => {
  for (const line of OWN_LINES) {
    const { name, does } = line.waiting;
    it(`[T06] ${line.what}, with ${name} armed: the line alone, with nothing about what still waits; the turn is not reported; the first 1 has the question read again, and a fresh 1 ${does} it once, only when that was heard`, async () => {
      const current = await call();
      const { h, doubles } = current;
      const reading = await line.waiting.reach(h);
      answerWith(current, line);
      const logged = conversationFailures(h).length;
      doubles.arrival.armed = 1;

      const heard = await speak(h, line.words);
      expect(doubles.arrival.fired, 'the gate could not be read as the words arrived').toBe(1);
      expect(
        conversationFailures(h).slice(logged),
        'what the conversation logged as failed',
      ).toContain('gate');
      expect(heard.said, 'what the caller hears for the words').toEqual([line.line]);
      await expectHeldThenOnce(h, line.waiting, heard, reading);
    });
  }

  for (const row of ASKED) {
    const { name, does, two } = row.waiting;
    it(`[T06] ${row.asked} with ${name} armed: 2, 7 and star, without 1; the first 1 has the question read again; 7, once that was heard, reads it again, and a fresh 1 once that reading is heard to the end ${does} it once`, async () => {
      const { h, reading, mark } = await askedInFailedTurn(row);
      await h.armReadback();
      expect(await pressed(h, '7'), 'what 7 says').toEqual([reading]);
      expect(consents(h).slice(mark), 'sent or withdrawn by 7').toEqual([]);
      await h.armReadback();
      await pressed(h, '1');
      expect(consents(h).slice(mark), 'sent or withdrawn by the fresh 1').toEqual([
        row.waiting.step,
      ]);
      expect(requests(h), 'the requests after the fresh 1').toEqual(row.waiting.requestsAfter);
    });

    it(`[T06] ${row.asked} with ${name} armed: 2, 7 and star, without 1; the first 1 has the question read again; 2 then ${two}, and nothing is sent or withdrawn`, async () => {
      const { h, mark } = await askedInFailedTurn(row);
      expect(await pressed(h, '2'), 'what 2 says').toEqual([row.waiting.ended]);
      expect(h.callSession.gate.pending(), 'the confirmation').toBeNull();
      expect(consents(h).slice(mark), 'sent or withdrawn by 2').toEqual([]);
      expect(requests(h), 'the requests after 2').toEqual(row.waiting.requestsBefore);
    });
  }
});

/**
 * The words were reported as worked out, and the caller hears `line` for them and then the
 * question, `reading`, again; one fresh 1 acts once, only when that was heard.
 */
async function expectAnsweredThenOnce(
  h: ConversationHarness,
  waiting: Waiting,
  heard: Heard,
  line: string,
  reading: string,
): Promise<void> {
  expect(heard, 'what the caller hears for the words, and whether they were reported').toEqual({
    said: [line, reading],
    reported: true,
  });
  await expectOnceWhenHeard(h, waiting, consents(h).length);
}

describe('[T06] the same lines in a turn on which nothing failed are followed by the question, but for a repeat', () => {
  for (const line of OWN_LINES) {
    const { name, does } = line.waiting;
    it(`[T06] ${line.what}, with ${name} armed: the line, and then the question again; the turn is reported, and a fresh 1 ${does} it once, only when that was heard`, async () => {
      const current = await call();
      const { h } = current;
      const reading = await line.waiting.reach(h);
      answerWith(current, line);
      const counts = failureCounts(h);

      const heard = await speak(h, line.words);
      expectNothingFailed(h, counts);
      await expectAnsweredThenOnce(h, line.waiting, heard, line.line, reading);
    });
  }

  for (const row of DIALOG_REFUSALS) {
    const { name, does } = row.waiting;
    it(`[T06] the draft dialog's refusal ${row.what}, with ${name} armed: the refusal, and then the question again; the turn is reported, and a fresh 1 ${does} it once, only when that was heard`, async () => {
      const { h, resolver, doubles } = await call();
      const reading = await row.waiting.reach(h);
      resolver.next = row.answer(h);
      doubles.refusal = row.refusal;
      const counts = failureCounts(h);

      const heard = await speak(h, row.words);
      expectNothingFailed(h, counts);
      await expectAnsweredThenOnce(h, row.waiting, heard, row.line, reading);
    });
  }

  for (const row of ASKED) {
    const { name, does } = row.waiting;
    if (row.resolution.kind === 'help') {
      it(`[T06] ${row.asked} with ${name} armed: 2 and star, and then the question again; the turn is reported, and a fresh 1 ${does} it once, only when that was heard`, async () => {
        const { h, resolver } = await call();
        const reading = await row.waiting.reach(h);
        resolver.next = row.resolution;
        const counts = failureCounts(h);

        const heard = await speak(h, row.words);
        expectNothingFailed(h, counts);
        await expectAnsweredThenOnce(h, row.waiting, heard, row.waiting.keysAsRead, reading);
      });
      continue;
    }
    it(`[T06] ${row.asked} with ${name} armed: 1, 2, 7 and star; the turn is reported, and one 1 ${does} it once`, async () => {
      const { h, resolver } = await call();
      await row.waiting.reach(h);
      resolver.next = row.resolution;
      const counts = failureCounts(h);

      const heard = await speak(h, row.words);
      expectNothingFailed(h, counts);
      expect(heard.said, 'what the caller hears for the words').toEqual([row.waiting.keys]);
      await expectOnceByOne(h, row.waiting, heard);
    });
  }
});

/* Once the replays have stopped. */

/** How long the gate waits, at most, before it reads an interrupted reading again. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** The words of the reading that is being read, as the call sent them. */
function readingSent(h: ConversationHarness): string {
  const { utteranceId } = pendingOf(h);
  const reading = h.tracker.sent().find((sent) => sent.id === utteranceId)?.text;
  if (reading === undefined) throw new Error('No reading was sent.');
  return reading;
}

/** The keypad menu drafts the removal of instant coffee; its readback is sent and still playing. */
async function removalReading(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.settle();
  expect(pendingOf(h).subject.kind, 'what waits for its key').toBe('draft');
}

/** The removal of instant coffee is sent; 6 offers to withdraw it, and the offer is still playing. */
async function offerReading(h: ConversationHarness): Promise<void> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  expect(h.fakes.request.open(), 'the request is open').not.toBeNull();
  h.press('6');
  await h.settle();
  expect(pendingOf(h).subject.kind, 'what waits for its key').toBe('withdrawal');
}

/** The replays have stopped: three readings were cut off, and none is playing now. */
function expectStopped(h: ConversationHarness): void {
  const pending = pendingOf(h);
  expect(
    { state: pending.state, interruptions: pending.interruptions, reading: pending.utteranceId },
    'the replays have stopped',
  ).toEqual({ state: 'reading', interruptions: MAX_INTERRUPTED_READBACKS, reading: null });
}

/** The caller cuts into each reading until the gate stops reading it again. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < MAX_INTERRUPTED_READBACKS; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle();
    await h.settle(HOLD_WAIT_MS);
  }
  expectStopped(h);
  h.fresh();
}

/** What waits for its key, brought to the point where its replays have stopped. */
interface Stopped {
  readonly waiting: Waiting;
  /** Brings a staffed call that has just started to the state, its reading still playing. */
  readonly reading: (h: ConversationHarness) => Promise<void>;
}

const STOPPED: readonly Stopped[] = [
  { waiting: DRAFT, reading: removalReading },
  { waiting: OFFER, reading: offerReading },
];

describe('[T06] once the replays have stopped, a refusal in answer to words a step failed on is said alone', () => {
  for (const stopped of STOPPED) {
    const { name } = stopped.waiting;
    it(`[T06] ${name} read three times and cut off each time, then words on which the draft facade throws as it makes the draft for removing the rice: the turn is not reported, and the whole of what the call says for the words is that it cannot check the bill, with nothing after it`, async () => {
      const { h, resolver, doubles } = await call();
      await stopped.reading(h);
      await stopReplays(h);
      const before = { ...pendingOf(h) };
      resolver.next = removeRice(h);
      const logged = draftFailures(h).length;
      doubles.create.armed = 1;

      const heard = await speak(h, 'Remove the rice.');
      expect(doubles.create.fired, 'the draft facade threw').toBe(1);
      expect(draftFailures(h).slice(logged), 'what the draft dialog logged as failed').toContain(
        'create',
      );
      expect(
        { reported: heard.reported, said: heard.said },
        'whether the turn was reported, and what the caller hears for the words',
      ).toEqual({ reported: false, said: [CANNOT_CHECK] });
      await h.settle(TURN_MS);
      expect(h.fresh(), 'what the call says after that').toEqual([]);
      expect(h.callSession.gate.pending(), 'the confirmation').toEqual(before);
    });

    it(`[T06] ${name} read three times and cut off each time, then the resolver's refusal of filter coffee, which is not on the bill, on which nothing fails: the turn is reported, and the refusal is followed by the question, read again; a fresh 1 ${stopped.waiting.does} it once, only when that was heard`, async () => {
      const { h, resolver } = await call();
      await stopped.reading(h);
      const reading = readingSent(h);
      await stopReplays(h);
      resolver.next = filterNotOnBill(h);
      const counts = failureCounts(h);

      const heard = await speak(h, 'Remove the filter coffee.');
      expectNothingFailed(h, counts);
      expect(pendingOf(h).interruptions, 'the interruptions counted').toBe(
        MAX_INTERRUPTED_READBACKS,
      );
      await expectAnsweredThenOnce(h, stopped.waiting, heard, FILTER_NOT_ON_BILL, reading);
    });
  }
});

/* A line of an earlier turn, sent once later words hold the confirmation again. */

/**
 * The answer to the next utterance waits until the test gives it, with the function this returns.
 * The utterances after it are answered as before.
 */
function answerNextLater(resolver: TestResolver): (resolution: Resolution) => void {
  const answerNow = resolver.resolve.bind(resolver);
  let give: (resolution: Resolution) => void = () => undefined;
  const later = new Promise<Resolution>((resolve) => {
    give = resolve;
  });
  resolver.resolve = () => {
    resolver.resolve = answerNow;
    return later;
  };
  return (resolution) => {
    give(resolution);
  };
}

/** Lets the call act on the answers already given without moving its clock: nothing queued is sent. */
async function answersActedOn(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
}

describe('[T06] a refusal in answer to an earlier turn is said alone, also once later words hold the request again', () => {
  for (const waiting of [DRAFT, OFFER]) {
    it(`[T06] ${waiting.name} armed; the resolver's refusal of filter coffee is acted on and its turn reported, and the caller speaks again before that refusal is sent, with the later words still being worked out: the refusal is sent alone, and the question comes once the call has been silent; a 1 pressed before that was heard ${waiting.does} nothing, and a fresh 1 ${waiting.does} it once, only when that was heard`, async () => {
      const { h, resolver } = await call();
      const reading = await waiting.reach(h);
      const counts = failureCounts(h);
      resolver.next = filterNotOnBill(h);

      // The first words: their answer is acted on and the turn reported; the line is not sent yet.
      const first = h.turns.length;
      const queued = h.queued.length;
      h.speak('Remove the filter coffee.');
      await answersActedOn();
      const refused = h.turns[first];
      expect(
        {
          reported: refused !== undefined && h.understood.includes(refused.turn),
          queued: h.queued.length - queued,
          sent: h.fresh(),
        },
        'the first words: reported, and their line queued and not yet sent',
      ).toEqual({ reported: true, queued: 1, sent: [] });

      // The caller speaks again, and the call is still working out these words.
      const answerLater = answerNextLater(resolver);
      h.speak('Wait, let me think.');
      await answersActedOn();
      const later = h.turns[first + 1];
      expect(
        {
          arrived: later !== undefined,
          reported: later !== undefined && h.understood.includes(later.turn),
          sent: h.fresh(),
        },
        'the later words: arrived and still being worked out, and nothing sent yet',
      ).toEqual({ arrived: true, reported: false, sent: [] });

      // Only now is the refusal of the first words sent.
      await h.settle();
      expect(h.fresh(), 'the line sent for the first words').toEqual([FILTER_NOT_ON_BILL]);

      // A 1 while the later words are still being worked out: the question is still to come.
      const mark = consents(h).length;
      expect(h.callSession.gate.pending()?.state, 'the request waits to be read again').toBe(
        'reading',
      );
      const early = await pressed(h, '1');
      expect(
        { sentOrWithdrawn: consents(h).slice(mark), said: early },
        'what the first 1 sent or withdrew, and what the caller heard',
      ).toEqual({ sentOrWithdrawn: [], said: [INTERRUPTED, reading] });
      expect(requests(h), 'the requests after the first 1').toEqual(waiting.requestsBefore);
      await expectOnceWhenHeard(h, waiting, mark);
      expectNothingFailed(h, counts);

      // The later words are answered at last; nothing waits on that answer any more.
      answerLater({ kind: 'abandoned' });
      await h.settle();
    });
  }
});
