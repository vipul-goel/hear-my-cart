import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  RequestIdSchema,
  type Draft,
  type IntentProposal,
  type Request,
  type Sku,
} from '@hear-my-cart/contracts';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { IntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type { LineFacts, QueryFacade, VoiceFacades } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConfirmationSubject,
  type FlowSession,
  type ScriptedPlaybackTracker,
  type SessionPrompts,
  type SpeechTurn,
  type Utterance,
  type UtteranceId,
} from '../../session/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { DtmfKey, OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import { contextInputs, keypad } from '../keypad/index.js';
import { yesNo } from '../spoken/index.js';
import type {
  CallMode,
  DialogDeps,
  GuidedMenu,
  GuidedStep,
  KeypadContext,
  ProposedChange,
} from '../types.js';
import { createGuidedMenu } from './index.js';

/*
 * The guided menu of one call over the fake facades and the fake scheduler, in two settings:
 * - `menuHarness`: the menu alone, with a stand-in session that records what is said and what is
 *   asked of the gate, and fails on any other use of the session;
 * - `callHarness`: the menu inside a real call session with the scripted playback tracker, behind
 *   a stand-in conversation that routes keys through the key tables, applies the input of each
 *   context, and hands every change to a stand-in readback through the consent gate.
 * In both, the model is a provider that only counts requests: the menu must never make one. After
 * each test, every log line of every harness is searched for a keypad character and an item word.
 * Nothing here is used by production code.
 */

/** Item words of the sample basket that must never appear in a log line. */
const ITEM_WORDS = /\b(?:coffee|bread|rice|tea|packets?|loaf|loaves|bags?|box(?:es)?)\b/i;

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    const lines = capture.textWithoutLoggerNumbers().split('\n');
    expect(lines.filter((line) => KEYPAD_CHARACTER.test(line))).toEqual([]);
    expect(lines.filter((line) => ITEM_WORDS.test(line))).toEqual([]);
  }
});

function configForTests(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  return loaded.config;
}

/** A model that is never answered: the guided menu must not ask it anything. */
function countingModel(): { readonly intents: IntentProvider; readonly calls: () => number } {
  let calls = 0;
  return {
    intents: {
      provider: 'fake',
      propose: (): Promise<IntentProposal> => {
        calls += 1;
        return new Promise<IntentProposal>(() => undefined);
      },
    },
    calls: () => calls,
  };
}

/**
 * The facade wrapped so that every method called on it is recorded as `name.method`, in `calls`
 * and in `order`.
 */
function recorded<T extends object>(name: string, target: T, calls: string[], order: string[]): T {
  return new Proxy(target, {
    get(object, property, receiver): unknown {
      const value: unknown = Reflect.get(object, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        calls.push(`${name}.${String(property)}`);
        order.push(`${name}.${String(property)}`);
        return Reflect.apply(value, object, args) as unknown;
      };
    },
  });
}

interface Built {
  readonly facades: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly deps: DialogDeps;
  readonly facadeCalls: string[];
  /** The facade calls and, for the menu alone, the gate calls, in the order they were made. */
  readonly order: string[];
  readonly modelCalls: () => number;
}

export interface BuildOptions {
  /** The basket's lines. Default: the sample basket, instant coffee 2, rice 1, bread 1, tea 1. */
  readonly lines?: readonly FakeLineSeed[];
  /** How the call starts. Default: linked to a staffed lane. */
  readonly start?: 'linked' | 'solo' | 'unpaired';
  /** Asked at every read of the view; while it answers true, the view throws. */
  readonly viewFails?: () => boolean;
}

function build(handle: string, options: BuildOptions): Built {
  const scheduler = createFakeScheduler();
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const call = CallHandleSchema.parse(handle);
  const logger = createLogger({ level: 'debug', destination: capture.destination }).child({ call });
  const facades = createFakeFacades({
    clock: scheduler,
    call,
    ...(options.lines === undefined ? {} : { lines: options.lines }),
    ...(options.start === undefined ? {} : { start: options.start }),
  });
  const facadeCalls: string[] = [];
  const order: string[] = [];
  const query: QueryFacade = {
    view() {
      if (options.viewFails?.() === true) throw new Error('The view failed.');
      return facades.query.view();
    },
    onNotice: (listener) => facades.query.onNotice(listener),
    close() {
      facades.query.close();
    },
  };
  const seen: VoiceFacades = {
    query: recorded('query', query, facadeCalls, order),
    draft: recorded('draft', facades.draft, facadeCalls, order),
    request: recorded('request', facades.request, facadeCalls, order),
    session: recorded('session', facades.session, facadeCalls, order),
  };
  const model = countingModel();
  const deps: DialogDeps = {
    call,
    config: configForTests(),
    logger,
    clock: scheduler,
    scheduler,
    intents: model.intents,
    facades: seen,
  };
  return { facades, scheduler, capture, deps, facadeCalls, order, modelCalls: model.calls };
}

/* ------------------------------------------------------------------------------------------ *
 * The menu alone
 * ------------------------------------------------------------------------------------------ */

export interface MenuHarness {
  readonly facades: FakeFacades;
  readonly scheduler: FakeScheduler;
  /** What the menu was built with: the recorded facades, the counting model and the logger. */
  readonly deps: DialogDeps;
  readonly menu: GuidedMenu;
  /** The stand-in session handed to every menu method. */
  readonly session: FlowSession;
  /** Every utterance the menu asked to say, in order. */
  readonly said: Utterance[];
  /** Every facade method the menu called, as `facade.method`, in order. */
  readonly facadeCalls: string[];
  /** Every call the menu made to the session's gate: `pending`, or `end:` and the reason. */
  readonly gateCalls: string[];
  /** The facade calls and the gate calls together, in the order they were made. */
  readonly order: string[];
  /** Every other part of the session the menu used. Each of them also throws. */
  readonly misuse: string[];
  readonly capture: LineCapture;
  /** How many times the model was asked. */
  modelCalls(): number;
  /** What the session's gate reports as pending. Ending it clears it. */
  pending: Confirmation | null;
  /** The words of the utterances said since the last call, rendered now. */
  heard(): string[];
  /** The line on the bill for a SKU. */
  line(sku: Sku): LineFacts;
}

export function menuHarness(options: BuildOptions = {}): MenuHarness {
  const built = build('guidedmenucall', options);
  const said: Utterance[] = [];
  const gateCalls: string[] = [];
  const misuse: string[] = [];
  let heardUpTo = 0;

  const forbidden = (name: string) => (): never => {
    misuse.push(name);
    throw new Error(`The guided menu used ${name}.`);
  };

  const session: FlowSession = Object.freeze({
    handle: built.deps.call,
    turns: {
      current: forbidden('turns.current'),
      begin: forbidden('turns.begin'),
      invalidate: forbidden('turns.invalidate'),
    },
    input: {
      mode: forbidden('input.mode'),
      setMode: forbidden('input.setMode'),
      collect: forbidden('input.collect'),
    },
    speech: {
      say(utterance: Utterance): UtteranceId {
        said.push(utterance);
        return `said${'x'.repeat(said.length)}` as UtteranceId;
      },
      repeat: forbidden('speech.repeat'),
      cancel: forbidden('speech.cancel'),
      waiting: forbidden('speech.waiting'),
    },
    playback: { observedShapes: forbidden('playback.observedShapes') },
    gate: {
      begin: forbidden('gate.begin'),
      pending(): Confirmation | null {
        gateCalls.push('pending');
        built.order.push('gate.pending');
        return h.pending;
      },
      end(reason: ConfirmationEndReason): void {
        gateCalls.push(`end:${reason}`);
        built.order.push(`gate.end:${reason}`);
        h.pending = null;
      },
      interrupted: forbidden('gate.interrupted'),
      understood: forbidden('gate.understood'),
    },
    ended: false,
    paused: forbidden('paused'),
    setPaused: forbidden('setPaused'),
    end: forbidden('end'),
  });

  const h: MenuHarness = {
    facades: built.facades,
    scheduler: built.scheduler,
    deps: built.deps,
    menu: createGuidedMenu(built.deps),
    session,
    said,
    facadeCalls: built.facadeCalls,
    gateCalls,
    order: built.order,
    misuse,
    capture: built.capture,
    modelCalls: built.modelCalls,
    pending: null,
    heard() {
      const words = said.slice(heardUpTo).map((utterance) => utterance.render());
      heardUpTo = said.length;
      return words;
    },
    line(sku) {
      const line = built.facades.register.line(sku);
      if (line === null) throw new Error(`No ${sku} is on the bill.`);
      return line;
    },
  };
  return h;
}

/** A confirmation as the gate reports one whose replays have stopped. */
export function stoppedConfirmation(
  h: Pick<MenuHarness, 'facades' | 'scheduler'>,
  subject: 'draft' | 'withdrawal',
): Confirmation {
  const about: ConfirmationSubject =
    subject === 'draft'
      ? { kind: 'draft', draftId: DraftIdSchema.parse('stub-draft') }
      : { kind: 'withdrawal', requestId: RequestIdSchema.parse('stub-request') };
  const confirmation: Confirmation = {
    id: 'stubconfirmation' as ConfirmationId,
    call: h.facades.callHandle,
    subject: about,
    targetVersion: 1,
    state: 'reading',
    utteranceId: null,
    interruptions: MAX_INTERRUPTED_READBACKS,
    expiresAt: h.scheduler.now() + DRAFT_EXPIRY_MS,
  };
  return Object.freeze(confirmation);
}

/* ------------------------------------------------------------------------------------------ *
 * The menu in a call
 * ------------------------------------------------------------------------------------------ */

export const GUARD_MS = 300;
export const QUIET_MS = 1_500;
/** How long an interrupted readback waits to be read again when no final prompt follows. */
export const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

export const STOPPED_LINE = 'Test line: the readback was interrupted, nothing was sent.';
export const WITHDRAW_OFFER = 'Test offer: withdraw the open request? Press 1 after the prompt.';

const PROMPTS: SessionPrompts = {
  consentUncertain: () => 'Test line: it is not certain the readback was heard.',
  answerNotCounted: () => 'Test line: the yes did not count.',
  answerTooEarly: () => 'Test line: the yes may have come too early.',
  readbackStopped: () => STOPPED_LINE,
  feedLoss: () => 'Test line: the register feed was lost.',
};

/** The stand-in readback of a draft: it names the kind of request only. */
export function readbackOf(kind: Draft['kind']): string {
  return `Test readback: ${kind}. Press 1 after the prompt.`;
}

/** A socket port that keeps every message it accepted. */
class RecordingPort implements RelaySocketPort {
  #open = true;
  readonly sent: OutboundRelayMessage[] = [];

  get open(): boolean {
    return this.#open;
  }

  send(message: OutboundRelayMessage): boolean {
    if (!this.#open) return false;
    this.sent.push(message);
    return true;
  }

  close(): void {
    this.#open = false;
  }
}

/** What the stand-in conversation saw and did. */
export interface KeypadFlowRecord {
  /** Where the call stands, for its keypad. */
  context: KeypadContext;
  /** Every step the menu returned, in order. */
  readonly steps: GuidedStep[];
  /** Keys that reached the conversation and were not routed to the menu. */
  readonly otherKeys: DtmfKey[];
  /** Completed digit entries that reached the conversation outside the quantity entry. */
  readonly otherEntries: CollectedDigits[];
  /** Every change the menu handed on, in order. */
  readonly changes: ProposedChange[];
  /** Why a change was not drafted, for each one refused. */
  readonly refusals: string[];
  readonly consents: Confirmation[];
  readonly endings: {
    readonly confirmation: Confirmation;
    readonly reason: ConfirmationEndReason;
  }[];
  /** Every request sent through the request facade, as it was sent. */
  readonly requests: Request[];
}

export interface CallHarness {
  readonly facades: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly session: CallSession;
  readonly menu: GuidedMenu;
  readonly record: KeypadFlowRecord;
  readonly capture: LineCapture;
  /** How many times the model was asked. */
  modelCalls(): number;
  /** Runs the timers due now: speech queued now has been sent afterwards. */
  settle(): void;
  /** Delivers keys one by one, letting the timers due at each instant run after each. */
  press(...keys: DtmfKey[]): void;
  /** Every text sent to the caller from message `from` on. */
  texts(from?: number): string[];
  /** How many messages the port has accepted. */
  sentCount(): number;
  /** Declares the readback in flight finished and waits out the guard window: the gate is armed. */
  armReadback(): void;
  /**
   * Interrupts the readback in flight with caller speech and waits for the replay, as many times
   * as given. After `MAX_INTERRUPTED_READBACKS` rounds the replays have stopped.
   */
  interruptReadbacks(times: number): void;
  /** Hands a change to the stand-in readback, as the conversation does with a menu step. */
  propose(change: ProposedChange): void;
  /** Opens a withdraw offer for a request the call sent, through the gate. */
  offerWithdrawal(request: Request): Confirmation;
}

export function callHarness(
  options: BuildOptions & { readonly mode?: CallMode } = {},
): CallHarness {
  const built = build('guidedcall', options);
  const { facades, scheduler } = built;
  const mode: CallMode = options.mode ?? 'staffed';
  const menu = createGuidedMenu(built.deps);
  const inputs = contextInputs({ codeEntryIdleMs: built.deps.config.timing.codeEntryIdleMs });
  const tracker = createScriptedPlaybackTracker();
  const port = new RecordingPort();
  const record: KeypadFlowRecord = {
    context: 'linked',
    steps: [],
    otherKeys: [],
    otherEntries: [],
    changes: [],
    refusals: [],
    consents: [],
    endings: [],
    requests: [],
  };
  /** The confirmation the stand-in opened most recently. */
  let opened: ConfirmationId | null = null;
  let flowSession: FlowSession | null = null;

  const sessionOf = (): FlowSession => {
    if (flowSession === null) throw new Error('The call has not started.');
    return flowSession;
  };

  const enter = (context: KeypadContext, session: FlowSession): void => {
    record.context = context;
    const input = inputs[context];
    if (input.kind === 'mode') session.input.setMode(input.mode);
    else session.input.collect(input.collection);
  };

  /** The stand-in readback: a draft of the change, read back through the gate. */
  const propose = (change: ProposedChange, session: FlowSession): void => {
    record.changes.push(change);
    const made = facades.draft.create(change.lineId, change.proposal);
    if (!made.ok) {
      record.refusals.push(made.error);
      enter('linked', session);
      return;
    }
    const { draft, line } = made.value;
    opened = session.gate.begin({
      subject: { kind: 'draft', draftId: draft.draftId },
      targetVersion: line.version,
      currentTargetVersion: () => facades.draft.targetVersion(draft.draftId),
      readback: () => readbackOf(draft.kind),
      expiresAt: draft.expiresAt,
    }).id;
    enter('draftConfirmation', session);
  };

  const apply = (step: GuidedStep, session: FlowSession): void => {
    record.steps.push(step);
    if (step.kind === 'menu') enter(step.context, session);
    else if (step.kind === 'closed') enter('linked', session);
    else propose(step.change, session);
  };

  const flow: CallFlow = {
    prompts: PROMPTS,
    started(session) {
      flowSession = session;
      enter('linked', session);
    },
    key(key, session) {
      const resolution = keypad.resolve(record.context, mode, key);
      if (resolution.kind !== 'action') {
        record.otherKeys.push(key);
        return;
      }
      const { action } = resolution;
      if (action.kind === 'guidedMenu') {
        apply(menu.open(session), session);
      } else if (
        action.kind === 'chooseItem' ||
        action.kind === 'nextItem' ||
        action.kind === 'back' ||
        action.kind === 'chooseAction'
      ) {
        apply(menu.act(action, session), session);
      } else {
        record.otherKeys.push(key);
      }
    },
    digitsCollected(entry, session) {
      if (record.context === 'guidedQuantity') apply(menu.quantity(entry, session), session);
      else record.otherEntries.push(entry);
    },
    speech(turn: SpeechTurn, session) {
      session.gate.understood(turn.turn);
    },
    consented(confirmation, session) {
      record.consents.push(confirmation);
      if (confirmation.subject.kind === 'draft') {
        const sent = facades.request.submit(confirmation);
        if (sent.ok) record.requests.push(sent.value);
      } else {
        void facades.request.withdraw(confirmation);
      }
      if (confirmation.id === opened) enter('linked', session);
    },
    confirmationEnded(confirmation, reason, session) {
      record.endings.push({ confirmation, reason });
      const { subject } = confirmation;
      if (
        subject.kind === 'draft' &&
        (reason === 'cancelled' || reason === 'paused' || reason === 'targetChanged')
      ) {
        facades.draft.discard(subject.draftId, reason);
      }
      // A confirmation that ended because the keypad menu opened is reported after the menu has
      // opened: the call stays in the menu.
      const waiting =
        record.context === 'draftConfirmation' || record.context === 'withdrawalConfirmation';
      if (confirmation.id === opened && waiting) enter('linked', session);
    },
    ended() {
      flowSession = null;
    },
  };

  const session = createCallSession({
    call: { handle: built.deps.call, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger: built.deps.logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: 750 },
    tracker,
    flow,
    readAnswer: yesNo,
  });

  const settle = (): void => {
    scheduler.advanceBy(0);
  };

  const inFlight = (): UtteranceId => {
    settle();
    const id = session.gate.pending()?.utteranceId ?? null;
    if (id === null) throw new Error('No readback is in flight.');
    return id;
  };

  session.start();
  settle();

  return {
    facades,
    scheduler,
    tracker,
    session,
    menu,
    record,
    capture: built.capture,
    modelCalls: built.modelCalls,
    settle,
    press(...keys) {
      for (const digit of keys) {
        session.onMessage({ type: 'dtmf', digit });
        settle();
      }
    },
    texts(from = 0) {
      return port.sent
        .slice(from)
        .flatMap((message) => (message.type === 'text' ? [message.token] : []));
    },
    sentCount: () => port.sent.length,
    armReadback() {
      tracker.finish(inFlight());
      scheduler.advanceBy(GUARD_MS);
      expect(session.gate.pending()?.state).toBe('armed');
    },
    interruptReadbacks(times) {
      for (let round = 0; round < times; round += 1) {
        inFlight();
        session.onMessage({
          type: 'interrupt',
          utteranceUntilInterrupt: null,
          durationUntilInterruptMs: null,
        });
        settle();
        scheduler.advanceBy(HOLD_WAIT_MS);
      }
    },
    propose(change) {
      propose(change, sessionOf());
    },
    offerWithdrawal(request) {
      const current = sessionOf();
      const offer = current.gate.begin({
        subject: { kind: 'withdrawal', requestId: request.requestId },
        targetVersion: request.version,
        currentTargetVersion: () => {
          const now = facades.requests.sent().find((sent) => sent.requestId === request.requestId);
          return now === undefined ? null : now.version;
        },
        readback: () => WITHDRAW_OFFER,
        expiresAt: scheduler.now() + DRAFT_EXPIRY_MS,
      });
      opened = offer.id;
      enter('withdrawalConfirmation', current);
      settle();
      return offer;
    },
  };
}
