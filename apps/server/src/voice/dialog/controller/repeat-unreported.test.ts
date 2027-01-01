import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketView, LineFacts, SpokenItem } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import type {
  CallFlow,
  Confirmation,
  FlowConsentGate,
  FlowSession,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import { alertsChanged, repeatsPresent } from '../../templates/alerts/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { ANSWER_KEYS, draftReadback } from '../../templates/readback/index.js';
import { draftRefusalText, statusSentence } from '../draft/spoken.js';
import { refusalText } from '../resolve/spoken.js';
import type { Resolution, Resolver } from '../types.js';
import { createConversationFlow } from './index.js';
import { HELP_IN_OTHER_WORDS, REPEAT_IN_OTHER_WORDS, WAITING_HELP } from './key-lines-support.js';
import { breadAlert, repeatAlertsOn } from './menu-repeat-support.js';
import {
  partsWithoutReading,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * An earlier answer said again by a spoken repeat, in answer to words that the call did not report
 * to the consent gate as worked out (docs/FEATURES.md, F03 and section 6.5; docs/TRD.md, section
 * 9.4). The gate may still hold the confirmation for those words, so the first 1 after them sends
 * nothing: no line said in answer to them names a key for a confirmation waiting for its answer,
 * also when the line is an earlier answer said again. A refusal, the open-request line and the
 * draft dialog's refusal of a change name no key and nothing of what waits, for whatever words they
 * are said; and spoken help, said again for such words, is worded as it is sent: what the caller
 * can say while a question waits, with no key.
 *
 * Each call is a staffed call on the sample basket (instant coffee, rice, bread and tea), with a
 * test resolver that answers each utterance as the test says, with no model. It goes through five
 * steps:
 * 1. The earlier answer is said, in answer to words that were reported as worked out, and the call
 *    is left with nothing waiting for a key and that answer as the last one said. Where a request
 *    was sent and declined in this step, the decline is said after the answer, and in a second test
 *    of it an alert is said after the decline; neither is an answer.
 * 2. "Remove the rice." The removal is drafted and read back. From the moment it opens at the gate,
 *    the conversation can read the gate only while a line it queued is being sent (a fault the test
 *    makes), and no such line is sent until step 5. So the call stays outside the context of a
 *    confirmation, and the turn is not reported.
 * 3. The readback is heard to the end and the guard window passes: the removal is armed.
 * 4. A repeat is asked for in speech. The gate cannot be read as the words arrive or as they are
 *    routed, so the turn is not reported, and outside the context of a confirmation a spoken repeat
 *    says the last answer again: the readback of step 2 came after a decline in step 1, so the repeat
 *    does not say that request's status. The gate holds the removal for these words.
 * 5. The gate can be read again by the time the line is sent.
 * A 1 pressed as soon as the line has been heard then sends nothing: the caller is told so and hears
 * the question again. Another 1 before that was heard sends nothing either, and a fresh 1 after it
 * sends the removal once.
 *
 * What the gate says for a 1 that did not count is no answer, so no repeat says it again. In the
 * last test there is no step 1: words the call drops leave the removal held between steps 3 and 4,
 * the 1 pressed next has the question read again, and the repeat says the only answer the call has
 * given, that it is connected.
 *
 * The gate, the speech queue and the call session are the call's own. Only the conversation's reads
 * of the gate fail, through its view of the session, while the fault lasts.
 */

/* ------------------------------------------------------------------------------------------ *
 * Time, and the caller's words
 * ------------------------------------------------------------------------------------------ */

/** Long enough for everything the call says by itself after a key to be sent. */
const AFTER_MS = 5_000;

const DROPPED: Resolution = Object.freeze({ kind: 'abandoned' });
const HELP: Resolution = Object.freeze({ kind: 'help' });
const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });

/** Help or a repeat, asked for in speech. */
interface Asking {
  /** As the test names say it. */
  readonly asking: string;
  readonly words: string;
  readonly resolution: Resolution;
  /** The line said for it before the question that waits is read again; null for none. */
  readonly line: string | null;
  /**
   * The last answer of the call after it, which a later repeat says again: the help line, worded as
   * it is sent, or, as a repeat is no answer, what the call said as it was linked.
   */
  readonly lastAnswer: string;
}

/** What a staffed call says once it is linked: its first answer. */
const CONNECTED = 'Connected. Ask about your bill, for example, what is my total.';

const ASKINGS: readonly Asking[] = [
  {
    asking: 'spoken help',
    words: HELP_IN_OTHER_WORDS,
    resolution: HELP,
    line: WAITING_HELP,
    lastAnswer: WAITING_HELP,
  },
  {
    asking: 'a spoken repeat',
    words: REPEAT_IN_OTHER_WORDS,
    resolution: REPEAT,
    line: null,
    lastAnswer: CONNECTED,
  },
];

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
    next: DROPPED,
    mark(resolution) {
      marked.add(resolution);
    },
    resolve(input) {
      return Promise.resolve(input.signal.aborted ? DROPPED : resolver.next);
    },
    reset: () => undefined,
    asksAboutChange: (resolution) => marked.has(resolution),
    forgetQuestion: () => undefined,
  };
  return resolver;
}

/* ------------------------------------------------------------------------------------------ *
 * A gate the conversation cannot always read
 * ------------------------------------------------------------------------------------------ */

/**
 * How the conversation can read the gate: at every read, or only while a line it queued is being
 * sent.
 */
type GateReading = 'readable' | 'readableOnlyAsSent';

/** How the conversation can read the gate now. The test changes it as the call goes on. */
interface GateAccess {
  reading: GateReading;
  /** What `reading` becomes as the next confirmation opens at the gate; null to leave it. */
  onOpen: GateReading | null;
}

/**
 * The conversation over a view of the session whose gate it can read only as `access` says. A line
 * is being sent while the speech queue renders it, a line said again included. The gate itself, the
 * speech queue and everything else are the call's own.
 */
function gateReadAs(flow: CallFlow, access: GateAccess): CallFlow {
  let wrapped: FlowSession | null = null;
  let sending = 0;
  const readable = (): boolean => access.reading === 'readable' || sending > 0;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const speech: SpeechQueue = Object.freeze({
      say: (utterance: Utterance): UtteranceId =>
        session.speech.say({
          ...utterance,
          render: () => {
            sending += 1;
            try {
              return utterance.render();
            } finally {
              sending -= 1;
            }
          },
        }),
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
    });
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => {
        const opened = session.gate.begin(request);
        if (access.onOpen !== null) {
          access.reading = access.onOpen;
          access.onOpen = null;
        }
        return opened;
      },
      pending: () => {
        if (!readable()) throw new Error('The gate cannot be read.');
        return session.gate.pending();
      },
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn, reason) => {
        session.gate.understood(turn, reason);
      },
    });
    wrapped = Object.freeze({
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

interface GateCall {
  readonly h: ConversationHarness;
  readonly resolver: TestResolver;
  readonly access: GateAccess;
}

/** A staffed call with the test's resolver, whose gate the conversation can read until told. */
async function callWithGateAccess(): Promise<GateCall> {
  const access: GateAccess = { reading: 'readable', onOpen: null };
  const resolver = testResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateReadAs(createConversationFlow(deps, { ...partsWithoutReading(deps), resolver }), access),
  });
  return { h, resolver, access };
}

/* ------------------------------------------------------------------------------------------ *
 * Reading the call
 * ------------------------------------------------------------------------------------------ */

function viewOf(h: ConversationHarness): BasketView {
  return h.fakes.query.view();
}

/** The line on the bill for a SKU. */
function lineOf(h: ConversationHarness, sku: string): LineFacts {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error('expected the item on the bill');
  return line;
}

/** An item of the store's catalog, as the call speaks of it. */
function catalogItem(h: ConversationHarness, sku: string): SpokenItem {
  const view = viewOf(h);
  if (!view.available) throw new Error('expected the bill to be readable');
  const item = view.catalog.find((candidate) => candidate.sku === sku);
  if (item === undefined) throw new Error('expected the item in the catalog');
  return item;
}

function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('expected a confirmation pending');
  return pending;
}

/** The request the call sent last, as it stands now. */
function latestRequest(h: ConversationHarness): Request {
  const latest = h.fakes.requests.sent().at(-1);
  if (latest === undefined) throw new Error('expected a request sent');
  return latest;
}

/** The status of every request, oldest first. */
function statuses(h: ConversationHarness): string[] {
  return h.fakes.requests.sent().map((request) => request.status);
}

/** The facade calls since `mark` that send or withdraw a request. */
function sendsAndWithdrawals(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls
    .slice(mark)
    .map((made) => made.method)
    .filter((method) => method === 'request.submit' || method === 'request.withdraw');
}

/** The steps the conversation logged as failed, oldest first. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** True when the turn of the latest words was reported to the gate as worked out. */
function workedOut(h: ConversationHarness): boolean {
  const turn = h.turns.at(-1);
  if (turn === undefined) throw new Error('expected the turn of the words');
  return h.understood.includes(turn.turn);
}

/** The caller says `words`, which the resolver answers with `resolution`; what was said. */
async function say(c: GateCall, resolution: Resolution, words: string): Promise<string[]> {
  c.resolver.next = resolution;
  c.h.fresh();
  c.h.speak(words);
  await c.h.settle();
  return c.h.fresh();
}

/** The caller presses a key; what the caller heard until the call was quiet again. */
async function pressedAndHeard(h: ConversationHarness, key: string): Promise<string[]> {
  h.fresh();
  h.press(key);
  await h.settle(AFTER_MS);
  return h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * What the call says
 * ------------------------------------------------------------------------------------------ */

/** What the caller is told for a 1 that did not count, before the question is read again. */
const NOT_SENT = 'Nothing was sent yet. Let me ask again.';

/* ------------------------------------------------------------------------------------------ *
 * The steps
 * ------------------------------------------------------------------------------------------ */

/** An earlier answer that a spoken repeat says again. */
interface EarlierAnswer {
  /** As the test names say it. */
  readonly name: string;
  /**
   * Step 1: says the answer in answer to words reported as worked out, and leaves the call with
   * nothing waiting for a key and that answer as the last one said.
   */
  readonly stepOne: (c: GateCall) => Promise<void>;
  /**
   * The same answer said again for words not known to have been reported, with the removal of
   * rice armed.
   */
  readonly saidAgain: (h: ConversationHarness) => string;
}

/**
 * A refusal by the resolver, said with nothing waiting for a key: the first time in a row that the
 * call could not take the words up, so it names no key. `canDo` is what the line then says that the
 * call can do. Said again while the removal waits, it is the refusal alone.
 */
function refusalSaid(
  name: string,
  words: string,
  refusal: (h: ConversationHarness) => Extract<Resolution, { kind: 'refuse' }>,
  canDo: string | null = null,
): EarlierAnswer {
  return {
    name,
    stepOne: async (c) => {
      const answer = refusal(c.h);
      expect(await say(c, answer, words), 'what the caller heard for the words of step 1').toEqual([
        refusalText(viewOf(c.h), answer.reason, answer.item, 'first', canDo),
      ]);
      expect(workedOut(c.h), 'the turn of step 1 was reported as worked out').toBe(true);
    },
    saidAgain: (h) => {
      const answer = refusal(h);
      return refusalText(viewOf(h), answer.reason, answer.item, 'waiting');
    },
  };
}

const REFUSAL_NOT_ON_BILL = refusalSaid(
  'a refusal of an item not on the bill, said with nothing waiting',
  'Remove the filter coffee.',
  (h) => ({ kind: 'refuse', reason: 'notOnBill', item: catalogItem(h, 'COF-F') }),
);

const REFUSAL_UNSUPPORTED = refusalSaid(
  'the refusal of something the call cannot do, said with nothing waiting',
  'Sing me a song.',
  () => ({ kind: 'refuse', reason: 'unsupported', item: null }),
  'I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change.',
);

/**
 * The open-request line said in place of a question back about a change, while the removal of
 * instant coffee is open; the cashier then declines it, which is said at the priority of an outcome
 * and so is never the last answer. Said again, the line keeps its own sentence about the open
 * request.
 */
const OPEN_REQUEST_LINE: EarlierAnswer = {
  name: 'the open-request line, said in place of a question back while a request was open, which the cashier then declined',
  stepOne: async (c) => {
    await sendRemovalOfFirstItem(c.h);
    const open = c.h.fakes.request.open();
    if (open === null) throw new Error('expected an open request');
    const question: Resolution = {
      kind: 'clarify',
      question: { kind: 'howManyRemain', item: lineOf(c.h, 'COF-I').item },
    };
    c.resolver.mark(question);
    expect(
      await say(c, question, 'Take some coffee off.'),
      'what the caller heard for the words of step 1',
    ).toEqual([statusSentence(draftRefusalText(viewOf(c.h), 'requestOpen', null), 'words')]);
    expect(workedOut(c.h), 'the turn of step 1 was reported as worked out').toBe(true);

    const declined = c.h.fakes.requests.update(open.requestId, {
      status: 'DECLINED',
      decision: 'declined',
    });
    await c.h.settle();
    expect(c.h.fresh(), 'what the call said as the cashier declined the request').toEqual([
      requestStatusAnswer(declined, viewOf(c.h)),
    ]);
    expect(c.h.fakes.request.open(), 'an open request').toBeNull();
  },
  saidAgain: (h) => statusSentence(draftRefusalText(viewOf(h), 'requestOpen', null), 'words'),
};

/**
 * Help or a spoken repeat while the removal of instant coffee waits, heard to the end: help says
 * what the caller can say, worded as it is sent, and a repeat says no line of its own. After either
 * the question is read again, and is heard to the end. A 1 then sends the removal and the cashier
 * declines it; each status is said at the priority of an outcome, which is never the last answer.
 */
function helpLineSaid(asking: Asking): EarlierAnswer {
  return {
    name: `${asking.asking}, said while the removal of instant coffee waited heard to the end, which a 1 then sent and the cashier declined`,
    stepOne: async (c) => {
      c.h.press('#');
      c.h.press('1');
      c.h.press('2');
      await c.h.armReadback();
      expect(pendingOf(c.h).state, 'the removal of instant coffee, heard to the end').toBe('armed');
      const removal = c.h.fakes.draft.current();
      if (removal === null) throw new Error('expected the removal of instant coffee drafted');
      expect(
        await say(c, asking.resolution, asking.words),
        'what the caller heard for the words of step 1',
      ).toEqual(
        asking.line === null ? [draftReadback(removal)] : [asking.line, draftReadback(removal)],
      );
      expect(workedOut(c.h), 'the turn of step 1 was reported as worked out').toBe(true);
      expect(pendingOf(c.h).state, 'the removal, read again').toBe('reading');
      await c.h.armReadback();
      expect(pendingOf(c.h).state, 'the removal, heard to the end again').toBe('armed');
      expect(c.h.fresh(), 'what the call said until then').toEqual([]);

      c.h.press('1');
      await c.h.settle();
      const sent = latestRequest(c.h);
      expect(sent.status, 'the request the 1 sent').toBe('QUEUED');
      expect(c.h.fresh(), 'what the call said as the 1 sent the request').toEqual([
        requestStatusAnswer(sent, viewOf(c.h)),
      ]);
      const declined = c.h.fakes.requests.update(sent.requestId, {
        status: 'DECLINED',
        decision: 'declined',
      });
      await c.h.settle();
      expect(c.h.fresh(), 'what the call said as the cashier declined the request').toEqual([
        requestStatusAnswer(declined, viewOf(c.h)),
      ]);
    },
    saidAgain: () => asking.lastAnswer,
  };
}

/**
 * The same earlier answer with repeat alerts on, where the alert for bread scanned again, which is
 * no answer either, is the last line of step 1, said after the decline.
 */
function thenAnAlert(
  earlier: EarlierAnswer,
  saidAgain: EarlierAnswer['saidAgain'] = earlier.saidAgain,
): EarlierAnswer {
  return {
    name: `${earlier.name}, followed by a repeat alert for bread, turned on before`,
    stepOne: async (c) => {
      await repeatAlertsOn(c);
      await earlier.stepOne(c);
      await breadAlert(c.h);
    },
    saidAgain,
  };
}

/** That repeat alerts are on, the answer to the words that turned them on, worded as the bill is. */
function alertsOnLine(h: ConversationHarness): string {
  return alertsChanged({ repeats: { on: true, changed: true } }, repeatsPresent(viewOf(h)));
}

/**
 * The draft dialog's refusal of a change to the quantity the bill already shows, said with nothing
 * waiting. The draft dialog words this line itself.
 */
const DRAFT_DIALOG_REFUSAL: EarlierAnswer = {
  name: "the draft dialog's refusal of a change to the quantity the bill already shows, said with nothing waiting",
  stepOne: async (c) => {
    const coffee = lineOf(c.h, 'COF-I');
    const change: Resolution = {
      kind: 'change',
      change: {
        lineId: coffee.lineId,
        proposal: { kind: 'setQuantity', quantity: coffee.quantity },
      },
    };
    expect(
      await say(c, change, 'Make the coffee two.'),
      'what the caller heard for the words of step 1',
    ).toEqual([draftRefusalText(viewOf(c.h), 'noChange', coffee.item)]);
    expect(workedOut(c.h), 'the turn of step 1 was reported as worked out').toBe(true);
  },
  saidAgain: (h) => draftRefusalText(viewOf(h), 'noChange', lineOf(h, 'COF-I').item),
};

/**
 * Steps 2 and 3: "Remove the rice." is drafted and read back, and from the moment the removal
 * opens at the gate the conversation can read the gate only while a line it queued is being sent;
 * the readback is then heard to the end. The line of rice.
 */
async function riceRemovalArmed(c: GateCall): Promise<LineFacts> {
  const rice = lineOf(c.h, 'RIC');
  const failed = failedSteps(c.h).length;
  c.access.onOpen = 'readableOnlyAsSent';
  const heard = await say(
    c,
    { kind: 'change', change: { lineId: rice.lineId, proposal: { kind: 'remove' } } },
    'Remove the rice.',
  );
  expect(c.access, 'how the conversation can read the gate once the removal opened').toEqual({
    reading: 'readableOnlyAsSent',
    onOpen: null,
  });
  const draft = c.h.fakes.draft.current();
  if (draft === null) throw new Error('expected the removal of rice drafted');
  expect(lineChange(draft.draft).lineId, 'the line the draft is for').toBe(rice.lineId);
  expect(heard, 'what the caller heard for the words of step 2').toEqual([draftReadback(draft)]);
  expect(failedSteps(c.h).slice(failed), 'the steps that failed for the words of step 2').toContain(
    'gate',
  );
  expect(workedOut(c.h), 'the turn of step 2 was reported as worked out').toBe(false);

  await c.h.armReadback();
  const pending = pendingOf(c.h);
  expect(pending.subject, 'what waits for its key').toEqual({
    kind: 'draft',
    draftId: draft.draft.draftId,
  });
  expect(pending.state, 'the removal of rice, heard to the end').toBe('armed');
  expect(c.h.fresh(), 'what the call said as the readback was heard to the end').toEqual([]);
  return rice;
}

/** Steps 4 and 5: what the caller heard for the spoken repeat, and the steps that failed for it. */
async function repeatAskedFor(c: GateCall): Promise<{ heard: string[]; failed: unknown[] }> {
  const before = failedSteps(c.h).length;
  const heard = await say(c, REPEAT, REPEAT_IN_OTHER_WORDS);
  // The line has been sent: every read of the gate works again from now on.
  c.access.reading = 'readable';
  return { heard, failed: failedSteps(c.h).slice(before) };
}

/**
 * The question about the removal of rice, as it is read again. Its ending names the keys when the 1
 * before it was the second in a row that did not count.
 */
function riceQuestion(h: ConversationHarness, ending?: typeof ANSWER_KEYS): string {
  const draft = h.fakes.draft.current();
  if (draft === null) throw new Error('expected the removal of rice drafted');
  return draftReadback(draft, ending);
}

/** A 1 while the removal is held sends nothing: the caller is told so and hears `question`. */
async function heldOne(c: GateCall, question: string): Promise<void> {
  const mark = c.h.fakes.calls.length;
  const before = statuses(c.h);
  expect(await pressedAndHeard(c.h, '1'), 'what the held 1 led to').toEqual([NOT_SENT, question]);
  expect(pendingOf(c.h).state, 'the removal of rice, read again').toBe('reading');
  expect(sendsAndWithdrawals(c.h, mark), 'sent or withdrawn by that 1').toEqual([]);
  expect(statuses(c.h), 'the requests after that 1').toEqual(before);
}

/**
 * A 1 pressed as soon as the line has been heard sends nothing and has the question read again, as
 * `question`; another 1 before that was heard sends nothing either, and a fresh 1 once it was heard
 * to its end sends the removal of rice, once.
 */
async function heldOneThenFreshOne(
  c: GateCall,
  rice: LineFacts,
  question = riceQuestion(c.h),
): Promise<void> {
  const mark = c.h.fakes.calls.length;
  const before = statuses(c.h);
  const line = c.h.tracker.lastSent();
  if (line === null) throw new Error('expected a line sent');
  c.h.tracker.finish(line.id);

  await heldOne(c, question);
  await pressedAndHeard(c.h, '1');
  expect(statuses(c.h), 'the requests after a 1 before the question was heard').toEqual(before);
  await c.h.armReadback();
  expect(pendingOf(c.h).state, 'the removal of rice, heard again').toBe('armed');
  expect(sendsAndWithdrawals(c.h, mark), 'sent or withdrawn until then').toEqual([]);

  const next = await pressedAndHeard(c.h, '1');
  expect(sendsAndWithdrawals(c.h, mark), 'sent or withdrawn by the next fresh 1').toEqual([
    'request.submit',
  ]);
  const sent = lineChange(latestRequest(c.h));
  expect(sent.lineId, 'the line the request is for').toBe(rice.lineId);
  expect(sent.kind, 'what the request asks for').toBe('remove');
  expect(statuses(c.h), 'the requests after the next fresh 1').toEqual([...before, 'QUEUED']);
  expect(next, 'what the next fresh 1 led to').toEqual([requestStatusAnswer(sent, viewOf(c.h))]);
  expect(
    c.h.callSession.gate.pending(),
    'a confirmation pending after the next fresh 1',
  ).toBeNull();
}

/** The five steps, the first of them `earlier`'s, then the held 1 and the next fresh 1. */
async function walk(earlier: EarlierAnswer): Promise<void> {
  const c = await callWithGateAccess();
  await earlier.stepOne(c);
  expect(c.h.callSession.gate.pending(), 'a confirmation pending after step 1').toBeNull();

  const rice = await riceRemovalArmed(c);
  const { heard, failed } = await repeatAskedFor(c);
  // Soft, so that the rest is checked as well: a wrong line still fails the test.
  expect
    .soft(heard, 'what the caller heard for the words of step 4')
    .toEqual([earlier.saidAgain(c.h)]);
  expect.soft(heard.join(' '), 'no key is named').not.toMatch(/\bpress\b|\bkey\b/iu);
  expect(failed, 'the steps that failed for the words of step 4').toContain('gate');
  expect(workedOut(c.h), 'the turn of step 4 was reported as worked out').toBe(false);
  await heldOneThenFreshOne(c, rice);
}

const STEPS =
  'then the removal of rice drafted and heard to the end, and a spoken repeat, with the gate unreadable from the moment the removal opened until the line for the repeat was sent: the repeat is not reported and says the last answer again naming no key, a 1 pressed as soon as it has been heard sends nothing and has the question read again, and a 1 sends the removal once only when that was heard';

/** Said before a request that the call sent and the cashier declined. */
const BEFORE_A_DECLINE: readonly EarlierAnswer[] = [
  OPEN_REQUEST_LINE,
  ...ASKINGS.map(helpLineSaid),
];

const EARLIER_ANSWERS: readonly EarlierAnswer[] = [
  REFUSAL_NOT_ON_BILL,
  REFUSAL_UNSUPPORTED,
  ...BEFORE_A_DECLINE,
  thenAnAlert(OPEN_REQUEST_LINE),
  ...ASKINGS.map((asking) =>
    // A repeat is no answer, so the last answer is then the one that turned the alerts on.
    thenAnAlert(helpLineSaid(asking), asking.line === null ? alertsOnLine : undefined),
  ),
];

describe('[T06][F03] an earlier answer said again for words the call did not report names no key', () => {
  for (const earlier of EARLIER_ANSWERS) {
    it(`[T06][F03] ${earlier.name}; ${STEPS}`, async () => {
      await walk(earlier);
    });
  }
});

describe("[T06][F03] the draft dialog's own refusal of a change, said again for words the call did not report, names no key", () => {
  it(`[T06][F03] ${DRAFT_DIALOG_REFUSAL.name}; ${STEPS}`, async () => {
    await walk(DRAFT_DIALOG_REFUSAL);
  });
});

describe('[T06][F03] the line for a 1 that did not count is no answer, so no repeat says it again', () => {
  it('[T06][F03] the removal of rice drafted and heard to the end, with the gate unreadable from the moment it opened; words the call drops, and a 1 that sends nothing and has the question read again, which is heard to the end; then a spoken repeat, with the gate unreadable until the line for it was sent: the repeat is not reported and says the only answer of the call so far, that it is connected, with nothing of the 1 or the removal that still waits, a 1 pressed as soon as it has been heard sends nothing and has the question read again, and a 1 sends the removal once only when that was heard', async () => {
    const c = await callWithGateAccess();
    const rice = await riceRemovalArmed(c);

    // Words the call drops are not reported, so the gate holds the removal for them.
    expect(
      await say(c, DROPPED, 'Hmm.'),
      'what the caller heard for words the call dropped',
    ).toEqual([]);
    expect(workedOut(c.h), 'the turn of the dropped words was reported as worked out').toBe(false);
    await heldOne(c, riceQuestion(c.h));
    await c.h.armReadback();
    expect(pendingOf(c.h).state, 'the removal of rice, heard again').toBe('armed');

    const { heard, failed } = await repeatAskedFor(c);
    // Soft, so that the rest is checked as well: a wrong line still fails the test.
    expect.soft(heard, 'what the caller heard for the words of step 4').toEqual([CONNECTED]);
    expect(failed, 'the steps that failed for the words of step 4').toContain('gate');
    expect(workedOut(c.h), 'the turn of step 4 was reported as worked out').toBe(false);
    // The second 1 in a row that did not count: the question names its keys.
    await heldOneThenFreshOne(c, rice, riceQuestion(c.h, ANSWER_KEYS));
  });
});
