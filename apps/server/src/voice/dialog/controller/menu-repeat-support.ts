import { isLineChange, type InputMode, type Request, type Sku } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import {
  isLineDraftFacts,
  type CallMessage,
  type LineFacts,
  type SpokenItem,
} from '../../../services/facade.js';
import type {
  CallFlow,
  FlowConsentGate,
  FlowSayOptions,
  FlowSession,
  FlowSpeechQueue,
  SpeechTurn,
  Turn,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import { alertsChanged, onRegister, repeatsPresent } from '../../templates/alerts/index.js';
import { closeBlockedWords } from '../../templates/outcomes/index.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { ANSWER_TO_SEND, draftReadback } from '../../templates/readback/index.js';
import type { DtmfKey } from '../../twilio/types.js';
import { quantityRangePrompt } from '../guided/index.js';
import { keypad } from '../keypad/index.js';
import type { CallMode, GuidedMenu, GuidedStep, KeypadContext, Resolution } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  REPEAT_IN_OTHER_WORDS,
  RICE,
  askQuantity,
  chooseCoffee,
  draftRemoval,
  endingNow,
  hearToTheEnd,
  lineOf,
  openMenu,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  type KeyLinesCall,
  type WordsResolver,
} from './key-lines-support.js';
import { CONNECTED, SOLO_STARTED, keypadMenuSpeech, noActionWords } from './words.js';

/*
 * Helpers for the tests of what 7 and a repeat asked for in speech say around the keypad menu
 * (menu-repeat.test.ts). They build on the helpers of the tests of the lines that name keys
 * (key-lines-support.ts): every step gives the call one input, lets the call's timers run, and
 * checks every line sent for it, so that a call is brought to a state by the lines that state is
 * known by.
 *
 * The calls are those of the conversation tests: the sample basket, whose first item is instant
 * coffee (two packets), then rice, bread and tea (one each), with a test resolver for speech.
 *
 * Nothing here is used by production code. It imports no test harness: it works on any call that
 * has the members of `MenuCall`, as the conversation harness has.
 */

/** What these helpers use of a call under test. */
export interface MenuCall extends KeyLinesCall {
  /** Declares a line heard to the end, by default the one sent most recently. */
  readonly tracker: {
    finish(id?: UtteranceId): void;
    /** Every line sent, oldest first. */
    sent(): readonly { readonly id: UtteranceId }[];
  };
  /** The call's input mode now. */
  inputMode(): InputMode;
  readonly fakes: KeyLinesCall['fakes'] & {
    readonly register: { scan(sku: Sku): LineFacts };
    readonly requests: {
      update(requestId: Request['requestId'], changes: Partial<Request>): Request;
    };
    readonly pairing: { deliver(message: CallMessage): void };
  };
  readonly capture: { records(): readonly Readonly<Record<string, unknown>>[] };
  /** Every final caller utterance the session handed to the flow, oldest first. */
  readonly turns: readonly SpeechTurn[];
  /** Every turn the flow told the gate it had worked out, in order. */
  readonly understood: readonly Turn[];
}

export const MODES: readonly CallMode[] = ['solo', 'staffed'];

/** A linked call with a resolver the test drives. */
export interface Call {
  readonly h: MenuCall;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** The first line of the linked call: the solo start line, or "Connected.". */
export function firstLine(mode: CallMode): string {
  return mode === 'solo' ? SOLO_STARTED : CONNECTED;
}

/** The answer to 3: the total of the bill now. */
export function totalNow(h: MenuCall): string {
  return queryAnswer(h.fakes.query.view(), { field: 'total' });
}

/** The prompt for a key with no action in a context of the keypad menu. */
export function noActionIn(context: KeypadContext, mode: CallMode): string {
  return noActionWords(keypad.table(context, mode));
}

/** The keypad menu's answer to speech in one of its contexts. */
export function menuKeys(context: KeypadContext, mode: CallMode): string {
  return keypadMenuSpeech(keypad.table(context, mode), false);
}

/* ------------------------------------------------------------------------------------------ *
 * A repeat, by key or in speech
 * ------------------------------------------------------------------------------------------ */

const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });

/** A repeat asked for in speech, which the resolver answers as one: every line sent for it. */
export function askAgain(c: Call): Promise<string[]> {
  c.resolver.next = REPEAT;
  return sayWords(c.h, REPEAT_IN_OTHER_WORDS);
}

/**
 * A repeat asked for in speech, which the resolver answers as one, and the answer is acted on. No
 * timer runs, so nothing queued for it, or before it, has been sent.
 */
export async function askAgainAtOnce(c: Call): Promise<void> {
  c.resolver.next = REPEAT;
  c.h.speak(REPEAT_IN_OTHER_WORDS);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

/** One way to ask for the last answer again, as the test names say it. */
export interface RepeatAsked {
  /** "7", or "a spoken repeat". */
  readonly by: string;
  /** The IDs of a test of it. */
  readonly ids: string;
  /** Asks, then lets the call's timers run: every line sent for it. */
  ask(c: Call): Promise<string[]>;
}

export const BY_SEVEN: RepeatAsked = Object.freeze({
  by: '7',
  ids: '[T12][F03]',
  ask: (c: Call) => pressKey(c.h, '7'),
});

export const BY_SPEECH: RepeatAsked = Object.freeze({
  by: 'a spoken repeat',
  ids: '[F03]',
  ask: (c: Call) => askAgain(c),
});

export const REPEATS: readonly RepeatAsked[] = [BY_SEVEN, BY_SPEECH];

/**
 * A key, then the call's timers until the window in which lines about keys the consent gate took
 * are gathered into one has passed: every line sent for it.
 */
export async function keyAndItsLine(h: MenuCall, key: DtmfKey): Promise<string[]> {
  const atOnce = await pressKey(h, key);
  const later = await saidWithin(h, h.config.timing.coalesceMs);
  return [...atOnce, ...later];
}

/* ------------------------------------------------------------------------------------------ *
 * The prompt for a key with no action, in the keypad menu
 * ------------------------------------------------------------------------------------------ */

/**
 * 7 in the item list or the action menu, a key with no action there: its prompt is sent, and the
 * menu stays open. The prompt.
 */
export async function promptForSeven(
  c: Call,
  context: 'guidedItems' | 'guidedAction',
): Promise<string> {
  const prompt = noActionIn(context, c.mode);
  expect(await pressKey(c.h, '7'), 'the prompt for a key with no action there').toEqual([prompt]);
  expect(c.h.inputMode(), 'the input mode once the prompt is sent').toBe('menu');
  return prompt;
}

/* ------------------------------------------------------------------------------------------ *
 * An answer said before the keypad menu opens
 * ------------------------------------------------------------------------------------------ */

/** The last answer the linked call says before the keypad menu opens. */
export interface EarlierAnswer {
  /** As the test names say it. */
  readonly name: string;
  /** Says it, from the linked call, and checks it word for word. */
  give(c: Call): Promise<void>;
  /** The same answer, worded from the bill as it is now. */
  words(c: Call): string;
}

/** The first line of the linked call, with nothing asked after it. */
export const FIRST_LINE: EarlierAnswer = Object.freeze({
  name: 'the first line of the call as the last answer before the menu',
  give: () => Promise.resolve(),
  words: (c: Call) => firstLine(c.mode),
});

/** The total, said for 3. */
export const TOTAL: EarlierAnswer = Object.freeze({
  name: 'the total, said for 3, as the last answer before the menu',
  give: async (c: Call) => {
    expect(await pressKey(c.h, '3'), 'the total, said for 3').toEqual([totalNow(c.h)]);
  },
  words: (c: Call) => totalNow(c.h),
});

export const EARLIER_ANSWERS: readonly EarlierAnswer[] = [FIRST_LINE, TOTAL];

/* ------------------------------------------------------------------------------------------ *
 * A request prepared in the keypad menu, and sent
 * ------------------------------------------------------------------------------------------ */

/** Checks that `said` is the readback of the draft the call holds now, and that it waits. */
export function isReadback(h: MenuCall, said: readonly string[]): void {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  expect(said, 'the readback of the request prepared in the menu').toEqual([
    draftReadback(facts, endingNow(h, ANSWER_TO_SEND)),
  ]);
  expect(pendingOf(h).subject.kind, 'a draft waits for its key').toBe('draft');
}

/**
 * Checks that the draft waiting for its key is the removal of instant coffee: the consent gate holds
 * the draft the call holds now, and that draft is for the line of instant coffee and removes it.
 */
export function coffeeRemovalWaits(h: MenuCall): void {
  const draft = h.fakes.draft.current()?.draft;
  if (draft === undefined || !isLineChange(draft)) {
    throw new Error('expected the removal of instant coffee drafted');
  }
  expect(pendingOf(h).subject, 'what waits for its key').toEqual({
    kind: 'draft',
    draftId: draft.draftId,
  });
  expect(draft.lineId, 'the line the draft is for').toBe(lineOf(h, COFFEE).lineId);
  expect(draft.kind, 'what the draft asks for').toBe('remove');
}

/** A request prepared in the keypad menu, from the linked call to its readback being read. */
export interface MenuRequest {
  /** As the test names say it: what was prepared, and the menu's line said last before it. */
  readonly what: string;
  prepare(c: Call): Promise<void>;
}

/** In the action menu, 2: the removal of instant coffee. The menu said the action line last. */
export const REMOVAL: MenuRequest = Object.freeze({
  what: 'a removal chosen in the action menu, after the action line',
  prepare: async (c: Call) => {
    await draftRemoval(c.h);
  },
});

/** In the action menu, 1, then one and the hash key. The menu said the quantity prompt last. */
export const NEW_QUANTITY: MenuRequest = Object.freeze({
  what: 'a new quantity entered after the quantity prompt',
  prepare: async (c: Call) => {
    await askQuantity(c.h);
    expect(await pressKey(c.h, '1'), 'what is said for the digit').toEqual([]);
    isReadback(c.h, await pressKey(c.h, '#'));
  },
});

/**
 * In the action menu, 1, one hundred and the hash key, then one and the hash key. The menu said the
 * range prompt last.
 */
export const QUANTITY_AFTER_RANGE: MenuRequest = Object.freeze({
  what: 'a new quantity entered after the range prompt',
  prepare: async (c: Call) => {
    await askQuantity(c.h);
    for (const digit of ['1', '0', '0'] as const) {
      expect(await pressKey(c.h, digit), `what is said for the digit ${digit}`).toEqual([]);
    }
    const item = lineOf(c.h, COFFEE).item;
    expect(await pressKey(c.h, '#'), 'the range prompt').toEqual([quantityRangePrompt(item)]);
    expect(await pressKey(c.h, '1'), 'what is said for the digit').toEqual([]);
    isReadback(c.h, await pressKey(c.h, '#'));
  },
});

/** In the action menu, speech, then 2. The menu said its keys, in answer to the speech, last. */
export const REMOVAL_AFTER_SPEECH: MenuRequest = Object.freeze({
  what: "a removal chosen in the action menu, after the menu's keys said in answer to speech",
  prepare: async (c: Call) => {
    await chooseCoffee(c.h);
    expect(await sayWords(c.h, 'Remove it.'), "the menu's keys").toEqual([
      menuKeys('guidedAction', c.mode),
    ]);
    isReadback(c.h, await pressKey(c.h, '2'));
  },
});

/**
 * The readback being read is heard to the end, and a fresh 1 sends the request: the call says its
 * status, which is heard to the end, so that no later interruption keeps it for a replay. Nothing
 * waits for a key afterwards, and the call is in open conversation.
 */
export async function sendHeard(h: MenuCall): Promise<void> {
  await hearToTheEnd(h);
  const said = await pressKey(h, '1');
  const sent = h.fakes.request.open();
  if (sent === null) throw new Error('expected the request open');
  expect(said, 'the status of the request sent').toEqual([
    requestStatusAnswer(sent, h.fakes.query.view()),
  ]);
  h.tracker.finish();
  expect(h.callSession.gate.pending(), 'nothing waits for a key').toBeNull();
  expect(h.inputMode(), 'the input mode once the request is sent').toBe('conversation');
}

/** The request prepared in the keypad menu, read back, heard to the end and sent. */
export async function sendFromMenu(c: Call, request: MenuRequest): Promise<void> {
  await request.prepare(c);
  await sendHeard(c.h);
}

/* ------------------------------------------------------------------------------------------ *
 * A step of the keypad menu that fails
 * ------------------------------------------------------------------------------------------ */

/** Whether the next step of the wrapped keypad menu fails. */
export interface Fault {
  armed: boolean;
}

/**
 * The real keypad menu, whose next step fails, once armed, as it returns: by then the step has
 * queued its line and moved on, as the real module does.
 */
export function failingMenu(real: GuidedMenu, fault: Fault): GuidedMenu {
  const returning = (step: GuidedStep): GuidedStep => {
    if (fault.armed) {
      fault.armed = false;
      throw new Error('The keypad menu failed.');
    }
    return step;
  };
  return {
    ...real,
    open: (session) => returning(real.open(session)),
    act: (action, session) => returning(real.act(action, session)),
    quantity: (entry, session) => returning(real.quantity(entry, session)),
  };
}

/** A step of the keypad menu that fails once it has queued its line. */
export interface MenuFault {
  /** The step and the line it queued, as the test names say them. */
  readonly step: string;
  /** The lines of the menu said before the step, as the test names say them. */
  readonly before: string;
  /** Brings the linked call to where the step is taken, every line said on the way read. */
  reach(c: Call): Promise<void>;
  /** The keys that take the step. */
  readonly keys: string;
}

export const MENU_FAULTS: readonly MenuFault[] = [
  {
    step: 'the hash key, which opens it, once it has queued the item line',
    before: 'no line of the menu said before',
    reach: () => Promise.resolve(),
    keys: '#',
  },
  {
    step: '1 in the item list, once it has queued the action line',
    before: 'the item line said before',
    reach: (c) => openMenu(c.h),
    keys: '1',
  },
  {
    step: '0 in the item list, once it has queued the line that the menu was left',
    before: 'the item line said before',
    reach: (c) => openMenu(c.h),
    keys: '0',
  },
  {
    step: 'one hundred and the hash key in the quantity entry, once it has queued the range prompt',
    before: 'the item line, the action line and the quantity prompt said before',
    reach: (c) => askQuantity(c.h),
    keys: '100#',
  },
];

/* ------------------------------------------------------------------------------------------ *
 * What the cashier does with the request sent
 * ------------------------------------------------------------------------------------------ */

/**
 * The request sent reaches the cashier's screen, which is said as an outcome; the caller cuts into
 * it before it finishes, so it is kept to be said again. Nothing is said for the cut, and the quiet
 * window after it has not run out, so the outcome is not said again yet. The outcome's words.
 */
export async function outcomeCutAndKept(h: MenuCall): Promise<string> {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  h.fakes.requests.update(open.requestId, { status: 'DELIVERED' });
  const outcome = requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
  expect(await saidWithin(h, 0), 'the outcome').toEqual([outcome]);
  h.interrupt();
  expect(await saidWithin(h, 0), 'what is said for the cut').toEqual([]);
  return outcome;
}

/**
 * What a solo demo says after the outcome of every request that closed, word for word
 * (docs/FEATURES.md, F06, "Solo mode").
 */
export const ASK_ANOTHER = "Ask about another item, or say, I'm finished.";

/** The lines that follow the outcome of a request that closed: one in a solo demo, else none. */
export function afterClosed(mode: CallMode): readonly string[] {
  return mode === 'solo' ? [ASK_ANOTHER] : [];
}

/** The `count` lines sent last are heard to the end, in the order they were sent. */
export function lastLinesHeard(h: Pick<MenuCall, 'tracker'>, count: number): void {
  for (const { id } of h.tracker.sent().slice(-count)) h.tracker.finish(id);
}

/**
 * The cashier declines the request sent, which is said as an outcome and, with the line that follows
 * it in a solo demo, heard to the end: no request is open afterwards, so a new change can be drafted.
 */
export async function cashierDeclines(h: MenuCall): Promise<void> {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  const declined = h.fakes.requests.update(open.requestId, {
    status: 'DECLINED',
    decision: 'declined',
  });
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const after = afterClosed(view.mode);
  expect(await saidWithin(h, 0), 'what is said as the cashier declines the request').toEqual([
    requestStatusAnswer(declined, h.fakes.query.view()),
    ...after,
  ]);
  lastLinesHeard(h, 1 + after.length);
  expect(h.fakes.request.open(), 'an open request').toBeNull();
}

/* ------------------------------------------------------------------------------------------ *
 * A line after a request's outcome that is no answer
 *
 * When the outcome of a request is the last thing the call said, a repeat says that request's
 * status. After another line it says the last answer, as it does on a call with no request. The two
 * lines below come after an outcome and are no answers, so the last answer stays what it was.
 * ------------------------------------------------------------------------------------------ */

/** The status of the call's latest request, worded from the request and the bill as they are now. */
export function statusNow(h: MenuCall): string {
  return requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
}

/**
 * The cashier's Ready is refused, as the request sent is still open: the call says why, at the
 * priority of an outcome, and it is heard to the end. The call is in the linked call, so the line
 * says how to get the status: the call says it by itself, so in words ("You can ask for its
 * status."), and with the key only while speech is paused. Its words. The announcement is
 * delivered alone, as the lane would deliver it; in a solo
 * demo no lane refuses Ready, since 8 gets an answer of its own there, so on that call the line
 * stands for any line that is neither an answer nor the outcome of a request.
 */
export async function readyRefused(h: MenuCall): Promise<string> {
  const open = h.fakes.request.open();
  if (open === null || !isLineChange(open)) throw new Error('expected the request open');
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const line = view.lines.find((candidate) => candidate.lineId === open.lineId);
  if (line === undefined) throw new Error("expected the request's item on the bill");
  h.fakes.pairing.deliver({
    kind: 'announcement',
    announcement: { kind: 'closeBlocked', requestId: open.requestId, action: 'ready' },
  });
  const words = closeBlockedWords('ready', view, line.item, true, !h.callSession.paused());
  expect(await saidWithin(h, 0), 'why Ready was refused').toEqual([words]);
  h.tracker.finish();
  return words;
}

/**
 * "Tell me about repeats.": repeat alerts are turned on, which the call answers with the items
 * already on the bill more than once. Any call whose resolver answers with what the test sets will
 * do.
 */
export async function repeatAlertsOn(c: {
  readonly h: MenuCall;
  readonly resolver: { next: Resolution };
}): Promise<void> {
  c.resolver.next = { kind: 'alerts', repeats: true };
  expect(await sayWords(c.h, 'Tell me about repeats.'), 'that repeat alerts are on').toEqual([
    alertsChanged({ repeats: { on: true, changed: true } }, repeatsPresent(c.h.fakes.query.view())),
  ]);
}

/**
 * With repeat alerts on, bread is scanned once more: the alert, said once its hold has passed and
 * heard to the end. Its words. With `totalCorrected`, the call told the total so shortly before that
 * it may still be saying it as the scan makes it false, so the corrected total follows the alert.
 */
export async function breadAlert(
  h: MenuCall,
  { totalCorrected = false }: { readonly totalCorrected?: boolean } = {},
): Promise<string> {
  h.fakes.register.scan(BREAD);
  const words = onRegister(lineOf(h, BREAD));
  expect(await saidWithin(h, AFTER_MS), 'the alert for bread').toEqual(
    totalCorrected ? [words, totalNow(h)] : [words],
  );
  h.tracker.finish();
  return words;
}

/**
 * The caller hears everything said so far to the end, by the call's own estimate of how long its
 * lines take: nothing is said meanwhile. A change of the bill after it is a routine one, which gets
 * no words (docs/FEATURES.md, F03; docs/EDGE_CASES.md, EC-SPEECH-01), so the line said last stays
 * the last.
 */
export async function allHeardOut(h: MenuCall & { said(): string[] }): Promise<void> {
  const estimate = h.said().reduce((ms, words) => ms + estimatedSpeakingMs(words), 1);
  expect(await saidWithin(h, estimate), 'what is said while the caller listens').toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * A new change asked for in speech
 * ------------------------------------------------------------------------------------------ */

/** "Remove the rice.": a spoken change, as the resolver hands it back. */
export function riceRemoval(h: MenuCall): Resolution {
  return {
    kind: 'change',
    change: { lineId: lineOf(h, RICE).lineId, proposal: { kind: 'remove' } },
  };
}

/** An item of the store's catalog, as the call speaks of it. */
export function catalogItem(h: MenuCall, sku: string): SpokenItem {
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const item = view.catalog.find((candidate) => candidate.sku === sku);
  if (item === undefined) throw new Error('expected the item in the catalog');
  return item;
}

/* ------------------------------------------------------------------------------------------ *
 * A gate the conversation cannot always read
 * ------------------------------------------------------------------------------------------ */

/**
 * How the conversation can read the consent gate: at every read, or only while a line it queued is
 * being sent.
 */
type GateReading = 'readable' | 'readableOnlyAsSent';

/** How the conversation can read the gate now. The test changes it as the call goes on. */
export interface GateAccess {
  reading: GateReading;
  /** What `reading` becomes as the next confirmation opens at the gate; null to leave it. */
  onOpen: GateReading | null;
}

/**
 * The conversation over a view of the session whose gate it can read only as `access` says. A line
 * is being sent while the speech queue renders it, a line said again included. The gate itself, the
 * speech queue and everything else are the call's own.
 */
export function gateReadAs(flow: CallFlow, access: GateAccess): CallFlow {
  let wrapped: FlowSession | null = null;
  let sending = 0;
  const readable = (): boolean => access.reading === 'readable' || sending > 0;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const speech: FlowSpeechQueue = Object.freeze({
      say: (utterance: Utterance, options?: FlowSayOptions): UtteranceId => {
        const line: Utterance = {
          ...utterance,
          render: () => {
            sending += 1;
            try {
              return utterance.render();
            } finally {
              sending -= 1;
            }
          },
        };
        return options === undefined ? session.speech.say(line) : session.speech.say(line, options);
      },
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
      askedBackLast: (): boolean => session.speech.askedBackLast?.() === true,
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
      understood: (turn, then) => {
        if (then === undefined) session.gate.understood(turn);
        else session.gate.understood(turn, then);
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
    gateAnswer(result, pending, session) {
      flow.gateAnswer?.(result, pending, view(session));
    },
    ended(source, session) {
      flow.ended(source, view(session));
    },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * A speech queue that loses the id of a line
 * ------------------------------------------------------------------------------------------ */

/** A line the conversation hands to the speech queue and gets no id for. */
export interface LostLine {
  /** Whether the queue took the line before it failed: a line it took is said. */
  readonly taken: boolean;
  /** Whether the queue throws, or gives back no id. */
  readonly throws: boolean;
}

/** What becomes of the next line the conversation queues: null, as ever. Set back once met. */
export interface QueueFault {
  next: LostLine | null;
}

/**
 * The conversation over a view of the session whose speech queue loses the next line the test says.
 * Everything else, and every other line, is the call's own.
 */
export function queueLosing(flow: CallFlow, fault: QueueFault): CallFlow {
  let wrapped: FlowSession | null = null;
  const view = (session: FlowSession): FlowSession => {
    wrapped ??= Object.freeze({
      handle: session.handle,
      turns: session.turns,
      input: session.input,
      speech: Object.freeze({
        say: (utterance: Utterance, options?: FlowSayOptions): UtteranceId => {
          const handOn = (): UtteranceId =>
            options === undefined
              ? session.speech.say(utterance)
              : session.speech.say(utterance, options);
          const lost = fault.next;
          if (lost === null) return handOn();
          fault.next = null;
          if (lost.taken) handOn();
          if (lost.throws) throw new Error('The speech queue failed.');
          return undefined as unknown as UtteranceId;
        },
        repeat: (): UtteranceId | null => session.speech.repeat(),
        cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
        waiting: (): number => session.speech.waiting(),
        askedBackLast: (): boolean => session.speech.askedBackLast?.() === true,
      }),
      playback: session.playback,
      gate: session.gate,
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
    digitsCleared(session) {
      flow.digitsCleared?.(view(session));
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

/** A staffed call over `gateReadAs`, whose gate the conversation can read until the test says. */
export interface GateCall extends Call {
  readonly access: GateAccess;
}

/** The steps the conversation logged as failed, oldest first. */
export function failedSteps(h: MenuCall): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** True when the turn of the latest words was reported to the gate as worked out. */
export function workedOut(h: MenuCall): boolean {
  const turn = h.turns.at(-1);
  if (turn === undefined) throw new Error('expected the turn of the words');
  return h.understood.includes(turn.turn);
}

/**
 * "Remove the rice." is drafted and read back, and from the moment the removal opens at the gate
 * the conversation can read the gate only while a line it queued is being sent, so the turn is not
 * reported and the call stays outside the context of a confirmation; the readback is then heard to
 * the end. The line of rice.
 */
export async function riceRemovalArmedUnread(c: GateCall): Promise<LineFacts> {
  const rice = lineOf(c.h, RICE);
  const failed = failedSteps(c.h).length;
  c.access.onOpen = 'readableOnlyAsSent';
  c.resolver.next = riceRemoval(c.h);
  const heard = await sayWords(c.h, 'Remove the rice.');
  expect(c.access, 'how the conversation can read the gate once the removal opened').toEqual({
    reading: 'readableOnlyAsSent',
    onOpen: null,
  });
  const draft = c.h.fakes.draft.current();
  if (draft === null || !isLineDraftFacts(draft)) {
    throw new Error('expected the removal of rice drafted');
  }
  expect(draft.draft.lineId, 'the line the draft is for').toBe(rice.lineId);
  expect(heard, 'what is said for the words').toEqual([draftReadback(draft)]);
  expect(failedSteps(c.h).slice(failed), 'the steps that failed for the words').toContain('gate');
  expect(workedOut(c.h), 'the turn of the words was reported as worked out').toBe(false);
  await hearToTheEnd(c.h);
  return rice;
}

/**
 * A repeat asked for in speech while the gate cannot be read as the words arrive or as they are
 * routed: what the caller heard for it, and the steps that failed for it. The gate can be read again
 * once the line for it has been sent.
 */
export async function unreportedRepeat(
  c: GateCall,
): Promise<{ readonly heard: string[]; readonly failed: unknown[] }> {
  const before = failedSteps(c.h).length;
  const heard = await askAgain(c);
  c.access.reading = 'readable';
  return { heard, failed: failedSteps(c.h).slice(before) };
}
