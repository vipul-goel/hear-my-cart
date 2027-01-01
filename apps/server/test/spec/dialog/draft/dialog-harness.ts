import {
  CallHandleSchema,
  CallSidSchema,
  type DraftId,
  type Request,
  type Sku,
} from '@hear-my-cart/contracts';
import type { Result } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  createFakeIntentProvider,
  type FakeIntentProvider,
  type FakeIntentStep,
} from '../../../../src/ai/index.js';
import { loadConfig, type AppConfig } from '../../../../src/config/index.js';
import {
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../../src/logging/index.js';
import type {
  DraftRefusal,
  LineDraftFacts,
  LineFacts,
  VoiceFacades,
} from '../../../../src/services/facade.js';
import { lineChange } from '../../../../src/services/requests/test-support.js';
import { createAlertsDialog } from '../../../../src/voice/dialog/alerts/index.js';
import { createDraftDialog } from '../../../../src/voice/dialog/draft/index.js';
import { createGuidedMenu } from '../../../../src/voice/dialog/guided/index.js';
import { createHelpDialog } from '../../../../src/voice/dialog/help/index.js';
import {
  contextInputs,
  keypad,
  type ContextInput,
} from '../../../../src/voice/dialog/keypad/index.js';
import { createPauseDialog } from '../../../../src/voice/dialog/pause/index.js';
import { yesNo } from '../../../../src/voice/dialog/spoken/index.js';
import type {
  AlertsDialog,
  CallMode,
  DialogDeps,
  DraftDialog,
  GuidedKeyAction,
  GuidedMenu,
  GuidedStep,
  HelpDialog,
  KeyAction,
  KeypadContext,
  PauseDialog,
  ProposedChange,
} from '../../../../src/voice/dialog/types.js';
import {
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConsumedKeyResult,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SentUtterance,
  type SpeechTurn,
  type Turn,
  type UtteranceId,
} from '../../../../src/voice/session/index.js';
import { sessionPrompts } from '../../../../src/voice/templates/index.js';
import { relayMessages } from '../../../../src/voice/twilio/messages/index.js';
import type {
  AcceptedCall,
  CallEndSource,
  DtmfKey,
  OutboundRelayMessage,
  RelayCallMessage,
  RelaySocketPort,
} from '../../../../src/voice/twilio/types.js';
import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacadeCall,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import { relayFrame } from '../../../../../../tests/support/mock-relay-caller/frames.js';
import { wholeWords } from '../queries/spoken.js';

/*
 * One call of the conversation's dialog modules, for specification tests at module level: a real
 * call session with a playback tracker the test controls and the call's own reading of a spoken yes
 * and no, the fake facades over an in-memory basket, and the dialogs built from their typed entry
 * points. Time moves only on the fake scheduler.
 *
 * In place of the conversation controller a small test flow routes, and does nothing else: it
 * resolves keys with the keypad tables for the context it is in, applies each context's input when
 * the context changes, hands a guided change to the draft dialog, routes the consent gate's reports
 * to the draft dialog, routes `*` to the pause dialog and 0 and 7 to the help dialog, and calls the
 * gate's `understood` for every speech turn it handles. What a test checks is what the dialogs, the
 * gate and the session do: the calls recorded by the fake facades, the requests sent, the gate's
 * pending confirmation, the confirmations the session reported ended, and the texts sent.
 *
 * After each test, every dialog call the test flow made must have returned without throwing.
 */

/** The clock time at which every call starts. */
export const START_MS = 1_000_000;
/** The guard window after a finished readback: 300 milliseconds by default (FEATURES 6.5). */
export const GUARD_MS = 300;
/** The quiet window after the caller stops speaking: 1.5 seconds by default (FEATURES 6.6). */
export const QUIET_MS = 1500;
/** Updates within this many milliseconds give one announcement (FEATURES 6.6). */
export const COALESCE_MS = 750;
/** How long a draft lives without consent (FEATURES 6.5). */
export const DRAFT_LIFETIME_MS = 45_000;
/**
 * How long after a sign that the caller is speaking, with no final prompt after it, an
 * interrupted readback is read again: the hold limit, or the quiet window when that is longer.
 */
export const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);
/** How long a caller utterance over a readback lasts, from its `interrupt` to its final prompt. */
export const UTTERANCE_MS = 800;
/** Long enough for every announcement that is due to have been spoken: the windows above, twice. */
export const SPEECH_DRAIN_MS = 2 * (QUIET_MS + COALESCE_MS + GUARD_MS);

/** A transcript that is a question, not a request. */
export const QUESTION = 'what is the total';

/* ------------------------------------------------------------------------------------------ *
 * The socket
 * ------------------------------------------------------------------------------------------ */

/** A socket port that keeps every message it accepted. It closes only when told to. */
export class TextPort implements RelaySocketPort {
  #open = true;
  readonly messages: OutboundRelayMessage[] = [];

  get open(): boolean {
    return this.#open;
  }

  send(message: OutboundRelayMessage): boolean {
    if (!this.#open) return false;
    this.messages.push(message);
    return true;
  }

  close(): void {
    this.#open = false;
  }

  /** A position in the messages: the texts sent after it are `texts(mark)`. */
  mark(): number {
    return this.messages.length;
  }

  /** The texts of the text messages accepted from index `from` on. */
  texts(from = 0): string[] {
    return this.messages
      .slice(from)
      .flatMap((message) => (message.type === 'text' ? [message.token] : []));
  }
}

/* ------------------------------------------------------------------------------------------ *
 * The dialogs and the test flow
 * ------------------------------------------------------------------------------------------ */

/** The dialog modules of the call, each built from its entry point the first time it is used. */
export interface Dialogs {
  readonly draft: DraftDialog;
  readonly guided: GuidedMenu;
  readonly alerts: AlertsDialog;
  readonly help: HelpDialog;
  readonly pause: PauseDialog;
}

function lazyDialogs(deps: DialogDeps): Dialogs {
  let draft: DraftDialog | undefined;
  let guided: GuidedMenu | undefined;
  let alerts: AlertsDialog | undefined;
  let help: HelpDialog | undefined;
  let pause: PauseDialog | undefined;
  return {
    get draft() {
      draft ??= createDraftDialog(deps);
      return draft;
    },
    get guided() {
      guided ??= createGuidedMenu(deps);
      return guided;
    },
    get alerts() {
      alerts ??= createAlertsDialog(deps);
      return alerts;
    },
    get help() {
      help ??= createHelpDialog(deps);
      return help;
    },
    get pause() {
      pause ??= createPauseDialog(deps);
      return pause;
    },
  };
}

/** A confirmation the session reported ended without consent, and why. */
export interface Ending {
  readonly confirmation: Confirmation;
  readonly reason: ConfirmationEndReason;
}

/** What the consent gate did with a key it took, and the confirmation as it stood right after. */
export interface GateKeyReport {
  readonly result: ConsumedKeyResult;
  readonly pending: Confirmation | null;
}

/** What the test flow does with one transcript, standing in for the resolver and the controller. */
export type SpokenAction = (session: FlowSession) => void;

/** The statuses of a request that is still unapproved: 6 offers to withdraw it (FEATURES 6.2). */
const WITHDRAWABLE: ReadonlySet<Request['status']> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/** A transcript as the test flow looks it up: lower case, one space apart, no end punctuation. */
function phraseKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '')
    .trim();
}

function described(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

interface FlowDeps {
  readonly dialogs: Dialogs;
  readonly facades: VoiceFacades;
  readonly inputs: Readonly<Record<KeypadContext, ContextInput>>;
  readonly mode: CallMode;
}

/**
 * The call flow of these tests: it records what the session hands it and routes it to the dialogs,
 * and nothing more.
 */
export class DialogFlow implements CallFlow {
  readonly prompts = sessionPrompts;
  readonly mode: CallMode;
  /** The keypad context the flow is in. */
  context: KeypadContext = 'linked';
  /** Every key the session handed to the flow: keys neither the gate nor a digit entry took. */
  readonly keys: DtmfKey[] = [];
  /** Every completed digit entry. */
  readonly entries: CollectedDigits[] = [];
  /** Every step the guided menu returned, in order. */
  readonly steps: GuidedStep[] = [];
  /** What the draft dialog's `propose` returned, in order. */
  readonly proposals: Result<LineDraftFacts, DraftRefusal>[] = [];
  readonly consents: Confirmation[] = [];
  readonly endings: Ending[] = [];
  readonly gateKeys: GateKeyReport[] = [];
  readonly speechTurns: SpeechTurn[] = [];
  readonly callEnds: CallEndSource[] = [];
  /** Errors thrown by the dialogs while the flow routed to them. */
  readonly failures: unknown[] = [];
  /**
   * While true, the flow keeps each speech turn without telling the gate it has worked out the
   * words, as a flow does while it is still resolving them; `understandPending` tells it later.
   */
  deferUnderstanding = false;
  /** Runs in `started`, after the flow has applied the linked call's input. */
  onStarted: SpokenAction = () => undefined;

  readonly #dialogs: Dialogs;
  readonly #facades: VoiceFacades;
  readonly #inputs: Readonly<Record<KeypadContext, ContextInput>>;
  readonly #spoken = new Map<string, SpokenAction>();
  readonly #deferred: Turn[] = [];
  #session: FlowSession | null = null;

  constructor(deps: FlowDeps) {
    this.#dialogs = deps.dialogs;
    this.#facades = deps.facades;
    this.#inputs = deps.inputs;
    this.mode = deps.mode;
  }

  /** The session the flow was handed in `started`. */
  get session(): FlowSession {
    if (this.#session === null) throw new Error('The call has not started.');
    return this.#session;
  }

  /** From now on, a final transcript of these words runs the action before the gate is told. */
  whenSaid(phrase: string, action: SpokenAction): void {
    this.#spoken.set(phraseKey(phrase), action);
  }

  /** Hands a change to the draft dialog, as the controller does with a resolved change. */
  propose(change: ProposedChange, session: FlowSession): void {
    const result = this.#guard(() => this.#dialogs.draft.propose(change, session));
    if (result !== undefined) this.proposals.push(result);
    this.#syncFromGate(session);
  }

  /** Tells the gate that the words of every kept speech turn have been worked out. */
  understandPending(): void {
    for (const turn of this.#deferred.splice(0)) this.session.gate.understood(turn);
  }

  started(session: FlowSession): void {
    this.#session = session;
    this.#apply('linked', session);
    this.#guard(() => {
      this.onStarted(session);
    });
  }

  key(key: DtmfKey, session: FlowSession): void {
    this.keys.push(key);
    const resolution = keypad.resolve(this.context, this.mode, key);
    if (resolution.kind === 'action') this.#act(resolution.action, session);
  }

  digitsCollected(entry: CollectedDigits, session: FlowSession): void {
    this.entries.push(entry);
    if (this.context !== 'guidedQuantity') return;
    this.#step(
      this.#guard(() => this.#dialogs.guided.quantity(entry, session)),
      session,
    );
  }

  speech(turn: SpeechTurn, session: FlowSession): void {
    this.speechTurns.push(turn);
    const action = this.#spoken.get(phraseKey(turn.text));
    if (action !== undefined) {
      this.#guard(() => {
        action(session);
      });
    }
    this.#syncFromGate(session);
    if (this.deferUnderstanding) this.#deferred.push(turn.turn);
    else session.gate.understood(turn.turn);
  }

  consented(confirmation: Confirmation, session: FlowSession): void {
    this.consents.push(confirmation);
    this.#guard(() => {
      this.#dialogs.draft.consented(confirmation, session);
    });
    this.#syncFromGate(session);
  }

  confirmationEnded(
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ): void {
    this.endings.push({ confirmation, reason });
    this.#guard(() => {
      this.#dialogs.draft.confirmationEnded(confirmation, reason, session);
    });
    this.#syncFromGate(session);
  }

  gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void {
    this.gateKeys.push({ result, pending });
    this.#guard(() => {
      this.#dialogs.draft.gateKey(result, pending, session);
    });
    this.#syncFromGate(session);
  }

  ended(source: CallEndSource): void {
    // Nothing to route: the dialogs under test hold no call-wide resources.
    this.callEnds.push(source);
  }

  #act(action: KeyAction, session: FlowSession): void {
    switch (action.kind) {
      case 'help':
        this.#guard(() => {
          this.#dialogs.help.help(this.context, this.mode, session);
        });
        return;
      case 'repeat':
        this.#guard(() => {
          this.#dialogs.help.repeat(session);
        });
        return;
      case 'pause':
        this.#guard(() => {
          this.#dialogs.pause.toggle(session);
        });
        this.#syncFromGate(session);
        return;
      case 'guidedMenu':
        this.#step(
          this.#guard(() => this.#dialogs.guided.open(session)),
          session,
        );
        return;
      case 'chooseItem':
      case 'nextItem':
      case 'back':
      case 'chooseAction': {
        const guided: GuidedKeyAction = action;
        this.#step(
          this.#guard(() => this.#dialogs.guided.act(guided, session)),
          session,
        );
        return;
      }
      case 'requestStatus': {
        // The status itself is the controller's; the offer to withdraw is the draft dialog's.
        const open = this.#facades.request.open();
        if (open === null || !WITHDRAWABLE.has(open.status)) return;
        this.#guard(() => {
          this.#dialogs.draft.offerWithdrawal(open, session);
        });
        this.#syncFromGate(session);
        return;
      }
      default:
        // Totals, latest changes, discounts and solo signals are the controller's, not routed here;
        // send, cancel and the other confirmation keys are the consent gate's.
        return;
    }
  }

  /** Follows a guided step: a menu context, the linked call, or a change for the readback. */
  #step(step: GuidedStep | undefined, session: FlowSession): void {
    if (step === undefined) return;
    this.steps.push(step);
    switch (step.kind) {
      case 'menu':
        this.#enter(step.context, session);
        return;
      case 'closed':
        this.#enter('linked', session);
        return;
      case 'change':
        this.#enter('linked', session);
        this.propose(step.change, session);
        return;
    }
  }

  /** Enters the confirmation context of the pending confirmation, or leaves one that ended. */
  #syncFromGate(session: FlowSession): void {
    const pending = session.gate.pending();
    if (pending !== null) {
      const context =
        pending.subject.kind === 'draft' ? 'draftConfirmation' : 'withdrawalConfirmation';
      this.#enter(context, session);
    } else if (this.context === 'draftConfirmation' || this.context === 'withdrawalConfirmation') {
      this.#enter('linked', session);
    }
  }

  #enter(context: KeypadContext, session: FlowSession): void {
    if (context === this.context) return;
    this.context = context;
    this.#apply(context, session);
  }

  #apply(context: KeypadContext, session: FlowSession): void {
    const input = this.#inputs[context];
    if (input.kind === 'mode') session.input.setMode(input.mode);
    else session.input.collect(input.collection);
  }

  #guard<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      this.failures.push(error);
      return undefined;
    }
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Building a call
 * ------------------------------------------------------------------------------------------ */

/**
 * How the fake model answers whatever it is asked: it is never asked on the paths these tests
 * take, and each answer is one that would be no use.
 */
export type ModelBehaviour = 'unavailable' | 'timeout' | 'malformed';

function modelStep(behaviour: ModelBehaviour, timeoutMs: number): FakeIntentStep {
  switch (behaviour) {
    case 'unavailable':
      return { kind: 'failure', failure: 'unavailable' };
    case 'timeout':
      return { kind: 'intent', intent: { kind: 'help' }, delayMs: 2 * timeoutMs };
    case 'malformed':
      return {
        kind: 'raw',
        value: { kind: 'quantityDraft', ref: 'r99', quantity: 500, note: 'unexpected' },
      };
  }
}

export interface DialogHarnessOptions {
  /** The basket's lines, in register order. Default: the sample basket. */
  readonly lines?: readonly FakeLineSeed[];
  /** How the fake model answers. Default: it is unavailable. */
  readonly model?: ModelBehaviour;
  /** The facades the dialogs are given, built over the fakes. Default: the fakes themselves. */
  readonly facades?: (fake: FakeFacades) => VoiceFacades;
  /** Starts the alerts dialog when the call starts. */
  readonly alerts?: boolean;
  /** A change the flow hands to the draft dialog when the call starts. */
  readonly propose?: (fake: FakeFacades) => ProposedChange;
}

export interface DialogHarness<Tracker extends PlaybackTracker = PlaybackTracker> {
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly port: TextPort;
  readonly tracker: Tracker;
  /** The test's controls over the basket and the requests, and every facade call recorded. */
  readonly fake: FakeFacades;
  /** The facades the dialogs were given. */
  readonly facades: VoiceFacades;
  readonly intents: FakeIntentProvider;
  readonly dialogs: Dialogs;
  readonly flow: DialogFlow;
  readonly session: CallSession;
  /** The flow's view of the session, as `started` was handed it. */
  readonly flowSession: FlowSession;
  readonly log: LineCapture;
}

/** The test flows built during the running test. */
const flowsOfThisTest: DialogFlow[] = [];

afterEach(() => {
  const flows = flowsOfThisTest.splice(0);
  for (const flow of flows) {
    expect(flow.failures.map(described), 'a dialog threw while the test flow routed to it').toEqual(
      [],
    );
  }
});

function configForTests(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  const { timing } = loaded.config;
  if (
    timing.consentGuardMs !== GUARD_MS ||
    timing.alertQuietMs !== QUIET_MS ||
    timing.coalesceMs !== COALESCE_MS
  ) {
    throw new Error('The default timings are not the ones the documents give.');
  }
  return loaded.config;
}

function build<Tracker extends PlaybackTracker>(
  tracker: Tracker,
  options: DialogHarnessOptions,
): DialogHarness<Tracker> {
  const scheduler = createFakeScheduler(START_MS);
  const config = configForTests();
  const log = createLineCapture();
  const logger = createLogger({ level: 'debug', destination: log.destination });
  const handle = CallHandleSchema.parse('dialogSpecCall');
  const fake = createFakeFacades({
    clock: scheduler,
    call: handle,
    lines: options.lines ?? SAMPLE_LINES,
  });
  const facades = options.facades?.(fake) ?? fake;
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
    fallback: () => modelStep(options.model ?? 'unavailable', config.timing.modelTimeoutMs),
  });
  const deps: DialogDeps = {
    call: handle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades,
  };
  const dialogs = lazyDialogs(deps);
  const flow = new DialogFlow({
    dialogs,
    facades,
    inputs: contextInputs(config.timing),
    mode: 'staffed',
  });
  flowsOfThisTest.push(flow);
  flow.onStarted = (session) => {
    if (options.alerts === true) dialogs.alerts.start(session);
    if (options.propose !== undefined) flow.propose(options.propose(fake), session);
  };

  const port = new TextPort();
  const call: AcceptedCall = {
    handle,
    callSid: CallSidSchema.parse('CA' + '0'.repeat(31) + '1'),
  };
  const session = createCallSession({
    call,
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: COALESCE_MS },
    tracker,
    flow,
    readAnswer: yesNo,
  });
  session.start();
  scheduler.advanceBy(0);

  return {
    scheduler,
    config,
    port,
    tracker,
    fake,
    facades,
    intents,
    dialogs,
    flow,
    session,
    flowSession: flow.session,
    log,
  };
}

/** A started call with the scripted tracker: the test says when an utterance finished playing. */
export function createDialogHarness(
  options: DialogHarnessOptions = {},
): DialogHarness<ScriptedPlaybackTracker> {
  return build(createScriptedPlaybackTracker(), options);
}

/** A started call with the fail-closed tracker: no utterance is ever known to have finished. */
export function createFailClosedDialogHarness(options: DialogHarnessOptions = {}): DialogHarness {
  return build(createFailClosedPlaybackTracker(), options);
}

/* ------------------------------------------------------------------------------------------ *
 * Caller input and time
 * ------------------------------------------------------------------------------------------ */

/**
 * Runs the timers due now. Speech that the queue holds, for its coalescing window or behind another
 * line, goes out later: `spokenAfter` and `awaitSent` wait for it.
 */
export function settle(h: DialogHarness): void {
  h.scheduler.advanceBy(0);
}

/** Lets time pass. */
export function wait(h: DialogHarness, ms: number): void {
  h.scheduler.advanceBy(ms);
}

/** Delivers keys one by one, letting the timers due at each instant run after each. */
export function press(h: DialogHarness, ...keys: DtmfKey[]): void {
  for (const digit of keys) {
    h.session.onMessage({ type: 'dtmf', digit });
    settle(h);
  }
}

export function promptMessage(text: string, final: boolean): RelayCallMessage {
  return { type: 'prompt', text, final, language: null };
}

export const INTERRUPT_MESSAGE: RelayCallMessage = {
  type: 'interrupt',
  utteranceUntilInterrupt: null,
  durationUntilInterruptMs: null,
};

/** Delivers one complete caller utterance (a final prompt). */
export function say(h: DialogHarness, text: string): void {
  h.session.onMessage(promptMessage(text, true));
  settle(h);
}

/**
 * One complete caller utterance as the platform reports it on a quiet call: the event that the caller
 * begins to speak and, `UTTERANCE_MS` later, the event that speech is over and the final prompt. So
 * the call can tell when the words began.
 */
export function speakUp(h: DialogHarness, text: string): void {
  h.session.onMessage(speakingMessage('on'));
  wait(h, UTTERANCE_MS);
  h.session.onMessage(speakingMessage('off'));
  say(h, text);
}

function speakingMessage(state: 'on' | 'off'): RelayCallMessage {
  const frame = relayFrame('callerSpeaking', { state });
  const message = relayMessages.parseInbound(JSON.stringify(frame));
  if (message.type === 'setup') throw new Error('A set-up message never reaches a session.');
  return message;
}

/** Delivers a partial transcript. */
export function sayPartly(h: DialogHarness, text: string): void {
  h.session.onMessage(promptMessage(text, false));
  settle(h);
}

/** Delivers an `interrupt` message: the caller started to speak. */
export function interruptCall(h: DialogHarness): void {
  h.session.onMessage(INTERRUPT_MESSAGE);
  settle(h);
}

/**
 * One caller utterance over the speech in flight, as the platform reports it: an `interrupt` when
 * the caller starts to speak and, `UTTERANCE_MS` later, the final prompt.
 */
export function utteranceOver(h: DialogHarness, text = QUESTION): void {
  interruptCall(h);
  wait(h, UTTERANCE_MS);
  say(h, text);
}

/**
 * Talks over the readback in flight with one utterance and waits out the quiet window after it,
 * as many times as given. Each round is one interrupted readback; at the end of each round the
 * readback is read again, or the replays stop.
 */
export function speakOverReadbacks(h: DialogHarness, times: number): void {
  for (let round = 0; round < times; round += 1) {
    settle(h);
    readbackInFlight(h);
    wait(h, 100);
    utteranceOver(h);
    wait(h, QUIET_MS);
  }
}

/* ------------------------------------------------------------------------------------------ *
 * The gate and the readback
 * ------------------------------------------------------------------------------------------ */

/** The pending confirmation; fails the test when there is none. */
export function pendingOf(h: DialogHarness): Confirmation {
  const pending = h.session.gate.pending();
  expect(pending, 'a confirmation should be pending').not.toBeNull();
  if (pending === null) throw new Error('No confirmation is pending.');
  return pending;
}

/** The readback in flight of the pending confirmation; fails the test when there is none. */
export function readbackInFlight(h: DialogHarness): UtteranceId {
  const id = pendingOf(h).utteranceId;
  expect(id, 'a readback should be in flight').not.toBeNull();
  if (id === null) throw new Error('No readback is in flight.');
  return id;
}

/** How far time moves at a time while a test waits for an utterance to be sent. */
const SEND_POLL_MS = 50;

/**
 * Lets time pass until the speech queue has sent the utterance, for at most `SPEECH_DRAIN_MS`, and
 * gives it as sent; fails the test when it is not sent by then. The queue sends one utterance at a
 * time in its own order, so an utterance queued now may go out after others that wait before it.
 */
export function awaitSent(
  h: DialogHarness<ScriptedPlaybackTracker>,
  id: UtteranceId,
): SentUtterance {
  const find = (): SentUtterance | undefined =>
    h.tracker.sent().find((utterance) => utterance.id === id);
  settle(h);
  for (let waited = 0; find() === undefined && waited < SPEECH_DRAIN_MS; waited += SEND_POLL_MS) {
    wait(h, SEND_POLL_MS);
  }
  const sent = find();
  expect(sent, 'the utterance should have been sent').toBeDefined();
  if (sent === undefined) throw new Error('The utterance was not sent.');
  return sent;
}

/** The text an utterance was sent with, once it has been sent; fails the test when it never is. */
export function textOf(h: DialogHarness<ScriptedPlaybackTracker>, id: UtteranceId): string {
  return awaitSent(h, id).text;
}

/** The text of the readback in flight, once it has been sent. */
export function readbackText(h: DialogHarness<ScriptedPlaybackTracker>): string {
  return textOf(h, readbackInFlight(h));
}

/** Declares the readback in flight finished, once it has been sent. Returns its id. */
export function finishReadback(h: DialogHarness<ScriptedPlaybackTracker>): UtteranceId {
  settle(h);
  const id = readbackInFlight(h);
  awaitSent(h, id);
  h.tracker.finish(id);
  return id;
}

/** Finishes the readback in flight and waits out the guard window: the gate is armed after. */
export function arm(h: DialogHarness<ScriptedPlaybackTracker>): void {
  finishReadback(h);
  wait(h, GUARD_MS);
  expect(pendingOf(h).state, 'the gate should be armed').toBe('armed');
}

/** The sentences of a text. */
export function sentences(text: string): string[] {
  return text
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.length > 0);
}

/**
 * Fails unless the text is a readback: it names the item, says each count given as a word, and
 * ends with its question, what to ask the cashier (FEATURES 6.5).
 */
export function expectReadback(
  text: string,
  expected: { readonly item: string; readonly counts?: readonly string[] },
): void {
  expect(text, 'the readback names the item').toMatch(wholeWords(expected.item));
  for (const count of expected.counts ?? []) {
    expect(text, `the readback says "${count}"`).toMatch(wholeWords(count));
  }
  const [question = '', howToAnswer = ''] = sentences(text).slice(-2);
  expect(question, 'the readback asks its question').toMatch(
    /^Ask the cashier (?:to change [^?]+ to [^?]+|to remove this item from the bill|for a (?:price|discount) review of this item)\?$/,
  );
  expect(howToAnswer, 'the readback ends with how to answer it').toBe(
    'Please say yes to send it, or no to cancel it.',
  );
}

/** A pattern that finds a key as the call says it: a digit alone, "star", or "the hash key". */
export function keyNamed(key: DtmfKey): RegExp {
  if (key === '*') return wholeWords('star');
  if (key === '#') return wholeWords('the hash key');
  return new RegExp(`(?<![\\p{N}])${key}(?![\\p{N}])`, 'u');
}

/** Fails unless the text names every key given. */
export function expectKeysNamed(text: string, keys: readonly DtmfKey[], what: string): void {
  for (const key of keys) expect(text, `${what} names the key ${key}`).toMatch(keyNamed(key));
}

/* ------------------------------------------------------------------------------------------ *
 * The basket, drafts and requests
 * ------------------------------------------------------------------------------------------ */

/** The line on the bill for an item; fails the test when there is none. */
export function lineOf(fake: FakeFacades, sku: Sku): LineFacts {
  const line = fake.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

/** The name the call speaks for an item on the bill. */
export function spokenNameOf(fake: FakeFacades, sku: Sku): string {
  return lineOf(fake, sku).item.spokenName;
}

/** A change of an item's line to an absolute quantity. */
export function quantityChange(fake: FakeFacades, sku: Sku, quantity: number): ProposedChange {
  return { lineId: lineOf(fake, sku).lineId, proposal: { kind: 'setQuantity', quantity } };
}

/** A removal of an item's line. */
export function removalChange(fake: FakeFacades, sku: Sku): ProposedChange {
  return { lineId: lineOf(fake, sku).lineId, proposal: { kind: 'remove' } };
}

/** The call's current draft; fails the test when there is none. */
export function currentDraftId(fake: FakeFacades): DraftId {
  const current = fake.draft.current();
  expect(current, 'a draft should be current').not.toBeNull();
  if (current === null) throw new Error('No draft is current.');
  return current.draft.draftId;
}

type CallOf<M extends FakeFacadeCall['method']> = Extract<FakeFacadeCall, { readonly method: M }>;

function callsOf<M extends FakeFacadeCall['method']>(fake: FakeFacades, method: M): CallOf<M>[] {
  return fake.calls.filter((call): call is CallOf<M> => call.method === method);
}

export function createCalls(fake: FakeFacades): CallOf<'draft.create'>[] {
  return callsOf(fake, 'draft.create');
}

/** The drafts made, oldest first. */
export function draftsMade(fake: FakeFacades): LineDraftFacts[] {
  return createCalls(fake).flatMap((call) => (call.result.ok ? [call.result.value] : []));
}

/** The discards of one draft, or of every draft. */
export function discardCalls(fake: FakeFacades, draftId?: DraftId): CallOf<'draft.discard'>[] {
  return callsOf(fake, 'draft.discard').filter(
    (call) => draftId === undefined || call.draftId === draftId,
  );
}

export function submitCalls(fake: FakeFacades): CallOf<'request.submit'>[] {
  return callsOf(fake, 'request.submit');
}

export function withdrawCalls(fake: FakeFacades): CallOf<'request.withdraw'>[] {
  return callsOf(fake, 'request.withdraw');
}

/** The requests the call sent: submits the fake accepted. */
export function requestsSent(fake: FakeFacades): Request[] {
  return submitCalls(fake).flatMap((call) => (call.result.ok ? [call.result.value] : []));
}

/** Fails if any request was sent or withdrawn. */
export function expectNothingSent(h: DialogHarness, what = 'nothing should be sent'): void {
  expect(h.fake.requests.sent(), what).toEqual([]);
  expect(requestsSent(h.fake), what).toEqual([]);
  expect(
    withdrawCalls(h.fake).filter((call) => call.result.ok),
    'nothing should be withdrawn',
  ).toEqual([]);
}

/**
 * Fails unless exactly one request was sent, for this line, kind and proposed quantity. Returns it.
 */
export function expectOneRequest(
  h: DialogHarness,
  expected: {
    readonly lineId: LineFacts['lineId'];
    readonly kind: Request['kind'];
    readonly proposedQuantity: number | null;
  },
): Request {
  const sent = h.fake.requests.sent();
  expect(sent, 'exactly one request should be sent').toHaveLength(1);
  expect(requestsSent(h.fake), 'exactly one submit should be accepted').toHaveLength(1);
  const [request] = sent;
  if (request === undefined) throw new Error('No request was sent.');
  const { lineId, kind, proposedQuantity } = lineChange(request);
  expect({ lineId, kind, proposedQuantity }).toEqual(expected);
  return request;
}

/**
 * The texts sent while the action ran and in the `SPEECH_DRAIN_MS` after it, joined with spaces.
 * The documents say what is said, not that it is said in the same instant: the speech queue may
 * hold a line for its coalescing window or behind another line.
 */
export function spokenAfter(h: DialogHarness, action: () => void): string {
  const mark = h.port.mark();
  action();
  wait(h, SPEECH_DRAIN_MS);
  return h.port.texts(mark).join(' ');
}
