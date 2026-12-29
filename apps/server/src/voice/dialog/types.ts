import type { BasketMode, IntentFailure, LineId, Request, Version } from '@hear-my-cart/contracts';
import type { Result } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';

import type {
  BasketView,
  DraftFacts,
  DraftRefusal,
  Question,
  SoloSignal,
  SpokenItem,
  VoiceFacades,
} from '../../services/facade.js';
import type {
  CallFlow,
  CallFlowDeps,
  CollectedDigits,
  Confirmation,
  ConfirmationEndReason,
  ConsumedKeyResult,
  FlowSession,
  PendingAnswerResult,
  ReadAgainReason,
} from '../session/types.js';
import type { DtmfKey } from '../twilio/types.js';
import type { Waiting } from './draft/waiting.js';
import type { WelcomeChoice } from './spoken/types.js';

/*
 * The contracts of the conversation: the keypad contexts and key tables, and one typed entry point
 * for each dialog module, so that each module can be built and tested alone and the controller
 * only routes between them.
 *
 * Every module receives the call's facades (`DialogDeps`) and never reaches the services any other
 * way. Every module method that can speak takes the flow's view of the session, the same one the
 * call session hands to the call flow. Every word spoken is a template filled from the facades,
 * rendered when it is sent; nothing the model or the caller said is ever spoken.
 */

/** Whether the call is a staffed checkout or a solo demo. */
export type CallMode = BasketMode;

/* ------------------------------------------------------------------------------------------ *
 * Keypad
 * ------------------------------------------------------------------------------------------ */

export const KEYPAD_CONTEXTS = [
  'welcome',
  'pairingCode',
  'pairingReadback',
  'pairingWait',
  'linked',
  'guidedItems',
  'guidedAction',
  'guidedQuantity',
  'draftConfirmation',
  'withdrawalConfirmation',
] as const;
/**
 * Where the call stands, for its keypad. Each context has its own key table; the key map in
 * docs/FEATURES.md (section 6.2) is checked against the tables. Its rows map to these contexts:
 * - `welcome`: "Welcome".
 * - `pairingCode`: "Pairing code". The code entry collects the digits and `*` before any key is
 *   read as a hotkey.
 * - `pairingReadback`: "Pairing readback": the store and lane were read back.
 * - `pairingWait`: the shopper chose to connect at the pairing readback and the cashier has not
 *   accepted yet. The key map lists no key for it.
 * - `linked`: "Linked call" and "Open request", on a staffed call linked to its lane or in a solo
 *   demo. 8 and 9 follow the rows "Solo only" and "Staffed".
 * - `guidedItems`, `guidedAction`, `guidedQuantity`: the three "Guided request" rows. The quantity
 *   entry collects digits until `#`.
 * - `draftConfirmation`: "Readback complete" and "Confirmation pending", for a draft.
 * - `withdrawalConfirmation`: "Withdraw offer complete" and "Confirmation pending", for a
 *   withdrawal.
 * In the two confirmation contexts the consent gate takes the keys before the call flow sees them,
 * except `*` at any time and `#` once the replays have stopped.
 */
export type KeypadContext = (typeof KEYPAD_CONTEXTS)[number];

export const GUIDED_ACTIONS = ['quantity', 'remove', 'priceReview', 'discountReview'] as const;
/** The guided menu's action keys: 1 quantity, 2 remove, 3 price review, 4 discount review. */
export type GuidedAction = (typeof GUIDED_ACTIONS)[number];

/** What a key does, as a key table gives it. */
export type KeyAction =
  /** Welcome 1 and 2. */
  | { readonly kind: 'chooseMode'; readonly mode: CallMode }
  /** Welcome 0. */
  | { readonly kind: 'repeatChoices' }
  /** A digit of the pairing code: the code entry collects it. */
  | { readonly kind: 'codeDigit' }
  /** `*` during code entry: the code entry clears what was typed. */
  | { readonly kind: 'clearCode' }
  /** Pairing readback 1. */
  | { readonly kind: 'connect' }
  /** Pairing readback 2. */
  | { readonly kind: 'reject' }
  /** Linked 0. */
  | { readonly kind: 'help' }
  /** Linked 3. */
  | { readonly kind: 'total' }
  /** Linked 4. */
  | { readonly kind: 'latestChanges' }
  /** Linked 5. */
  | { readonly kind: 'discounts' }
  /** Linked 6: the status, then an offer to withdraw while the request is still unapproved. */
  | { readonly kind: 'requestStatus' }
  /** Linked 7. */
  | { readonly kind: 'repeat' }
  /** `*`: pause or resume speech interpretation. */
  | { readonly kind: 'pause' }
  /** Linked `#`: the guided request menu. */
  | { readonly kind: 'guidedMenu' }
  /** Solo 9 (`advance`) and 8 (`reviewTotal`). */
  | { readonly kind: 'soloSignal'; readonly signal: SoloSignal }
  /** Guided item list 1. */
  | { readonly kind: 'chooseItem' }
  /** Guided item list 2: the next item; at the last item, back to the first, saying so. */
  | { readonly kind: 'nextItem' }
  /** Guided 0: back one level; from the item list this leaves the guided menu. */
  | { readonly kind: 'back' }
  /** Guided action 1 to 4. */
  | { readonly kind: 'chooseAction'; readonly action: GuidedAction }
  /** A digit of the guided quantity: the quantity entry collects it. */
  | { readonly kind: 'quantityDigit' }
  /** `#` after the guided quantity: the quantity entry completes. */
  | { readonly kind: 'endQuantity' }
  /** 1 after a draft's readback, as a clear spoken yes: the consent gate sends once. */
  | { readonly kind: 'send' }
  /** 2 at a draft's readback, as a clear spoken no: the consent gate cancels. */
  | { readonly kind: 'cancel' }
  /** 7 at a readback or a withdraw offer: the consent gate reads it again. */
  | { readonly kind: 'repeatReadback' }
  /** A fresh 1 after the withdraw offer, as a clear spoken yes: the consent gate withdraws. */
  | { readonly kind: 'withdraw' }
  /** 2 at the withdraw offer, as a clear spoken no: the offer is cancelled and the request stays. */
  | { readonly kind: 'keepRequest' };

export type KeyActionKind = KeyAction['kind'];

/** What a key does in a context. */
export type KeyResolution =
  | { readonly kind: 'action'; readonly action: KeyAction }
  /**
   * The key has no action here: the call says the one short fixed prompt that points to what 0
   * does in this context, where 0 does anything, at most once every
   * `NO_ACTION_PROMPT_INTERVAL_MS`.
   */
  | { readonly kind: 'noAction' }
  /**
   * The key does nothing and nothing is said: 8 and 9 on a staffed call, and the digits the
   * consent gate takes without acting on them.
   */
  | { readonly kind: 'silent' };

/** At most one fixed prompt for a key with no action in this many milliseconds. */
export const NO_ACTION_PROMPT_INTERVAL_MS = 10_000;

/** The key map of one context, for a call of one mode: data, not code. */
export interface KeyTable {
  readonly context: KeypadContext;
  /** The mode the table is for, or null before a mode is chosen. */
  readonly mode: CallMode | null;
  /** The keys that act, and what each does. */
  readonly keys: Readonly<Partial<Record<DtmfKey, KeyAction>>>;
  /** The keys that do nothing without a word. Every key in neither list has no action. */
  readonly silent: readonly DtmfKey[];
}

/** The key tables, and the one lookup the controller uses. */
export interface Keypad {
  /** The key table of a context, for a call of a mode, or null before a mode is chosen. */
  table(context: KeypadContext, mode: CallMode | null): KeyTable;
  /** What a key does in a context, for a call of a mode: the table's answer. */
  resolve(context: KeypadContext, mode: CallMode | null, key: DtmfKey): KeyResolution;
}

/* ------------------------------------------------------------------------------------------ *
 * What every dialog module receives
 * ------------------------------------------------------------------------------------------ */

/** A call flow's dependencies and the call's facades: the seam where tests put the fake facades. */
export interface DialogDeps extends CallFlowDeps {
  readonly facades: VoiceFacades;
}

/** A change to read back: one line and the absolute proposal. */
export interface ProposedChange {
  readonly lineId: LineId;
  /**
   * Always absolute: a relative change has already become the quantity that should remain, and a
   * quantity of zero is a removal.
   */
  readonly proposal: Proposal;
}

/**
 * The coalescing key of every announcement about one register write to one line: an alert, a
 * watch and a request outcome about the same change share it, so the call speaks once.
 */
export function lineChangeKey(lineId: LineId, version: Version): string {
  return `line:${lineId}:${String(version)}`;
}

/* ------------------------------------------------------------------------------------------ *
 * Queries
 * ------------------------------------------------------------------------------------------ */

/**
 * The words for one question about the bill, from the view as it is when the words are rendered.
 * When the view cannot give the fact, the words say it is unavailable, never zero.
 */
export type QueryAnswerText = (view: BasketView, question: Question) => string;

/** The words for the status of the caller's latest request, or that it has none. */
export type RequestStatusText = (request: Request | null, view: BasketView) => string;

/* ------------------------------------------------------------------------------------------ *
 * Resolution of caller speech
 * ------------------------------------------------------------------------------------------ */

/** A question the call asks back. */
export type ClarifyQuestion =
  /** Several items match, or a reference is missing or unclear: which item is meant. */
  | { readonly kind: 'whichItem'; readonly items: readonly SpokenItem[] }
  /** A relative change named no count: "How many should remain?" */
  | { readonly kind: 'howManyRemain'; readonly item: SpokenItem };

export const RESOLVE_REFUSALS = [
  'unsupported',
  'oneThingAtATime',
  'notOnBill',
  'quantityOutOfRange',
  'noChange',
  'unavailable',
] as const;
/**
 * Why an utterance leads to nothing but words saying so. Nothing is drafted. While a confirmation
 * waits for its answer, the same line can go on with what is still waiting, depending on the state of
 * that confirmation (`refusalText`).
 * - `unsupported`: not something the call can do; no fact is invented. While a confirmation waits,
 *   its question is read again after the line, which says nothing more then.
 * - `oneThingAtATime`: two tasks in one utterance.
 * - `notOnBill`: the item named is not on the bill.
 * - `quantityOutOfRange`: the quantity, or the target a relative change gives, is outside 0 to 99.
 * - `noChange`: the line already has that quantity.
 * - `unavailable`: the basket's facts cannot be given now, so nothing can be checked.
 */
export type ResolveRefusal = (typeof RESOLVE_REFUSALS)[number];

/**
 * Why the call gives the recovery prompt: the intent provider's failure, or a second consecutive
 * clarification on the same task. It is followed by the keypad options, or, while a confirmation is
 * pending, by the question of that confirmation, read again.
 */
export type RecoveryReason = IntentFailure | 'clarificationLimit';

/** What one utterance leads to, after the proposal was checked against the basket as it stands. */
export type Resolution =
  /** A question about the bill. A question never creates a draft. */
  | { readonly kind: 'query'; readonly question: Question }
  /** The status of the caller's request. */
  | { readonly kind: 'status' }
  /** A change to read back. */
  | { readonly kind: 'change'; readonly change: ProposedChange }
  | { readonly kind: 'watch'; readonly lineId: LineId }
  | { readonly kind: 'stopWatch' }
  /** Alerts on or off. When a request names neither kind, the alerts dialog decides. */
  | { readonly kind: 'alerts'; readonly repeats?: boolean; readonly discounts?: boolean }
  | { readonly kind: 'help' }
  | { readonly kind: 'repeat' }
  /** The caller is done with the call's questions. It never means payment. */
  | { readonly kind: 'finish' }
  | { readonly kind: 'clarify'; readonly question: ClarifyQuestion }
  /** The item is set when the words name it, for example for `notOnBill`. */
  | { readonly kind: 'refuse'; readonly reason: ResolveRefusal; readonly item: SpokenItem | null }
  | { readonly kind: 'recover'; readonly reason: RecoveryReason }
  /** The turn was invalidated before the proposal came back: nothing is done or remembered. */
  | { readonly kind: 'abandoned' };

/** One final caller utterance to resolve. */
export interface ResolveInput {
  /** The transcript. Untrusted: never logged and never spoken. */
  readonly utterance: string;
  /** The turn's signal: aborted when the turn is invalidated. */
  readonly signal: AbortSignal;
}

/**
 * Turns caller speech into a resolution, with the intent provider and the query facade. It keeps
 * the call's references and pending clarification, and remembers nothing from a turn that was
 * invalidated.
 */
export interface Resolver {
  /** Never rejects. */
  resolve(input: ResolveInput): Promise<Resolution>;
  /** Forgets every reference, pending question and clarification count. */
  reset(): void;
  /**
   * The call answered the caller without the resolver, and that ended the task: a question back
   * that still waits is forgotten, so the next words are never read as its answer. The latest item
   * reference stays, as after a resolution that ends a task. Never throws.
   */
  endTask?(): void;
  /**
   * True when the resolution is a question back that this resolver gave and that belongs to a
   * change: "How many should remain?", or which item a change is about. While a request is open,
   * such a question is not asked (docs/FEATURES.md, F05). The mark is held by the resolver for that
   * resolution object: the resolution's own shape carries nothing more. A resolver without this
   * method marks no question, and needs no `forgetQuestion`.
   */
  asksAboutChange?(resolution: Resolution): boolean;
  /**
   * The question back of a resolution that `asksAboutChange` marks was not asked: the resolver
   * forgets it, as after a refusal that ends the task, so the next words are never read as its
   * answer. Bound to that one resolution: it does nothing once a later utterance has begun or the
   * resolver was reset, and nothing for any other resolution. Never throws.
   */
  forgetQuestion?(resolution: Resolution): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Drafts, readback and consent
 * ------------------------------------------------------------------------------------------ */

/** How many failures a dialog module has logged and caught itself, read when it is needed. */
export interface FailureCount {
  /** Every such failure since the module was built. */
  readonly count: number;
}

/**
 * Tells a dialog module when the conversation acts on the answer to a speech turn, and then whether
 * that turn was reported to the consent gate as worked out (docs/TRD.md, section 9.4). A line the
 * module queues in between answers that turn: it names 1 for a confirmation waiting for its answer
 * only once the turn is known to have been reported, since until then the gate may still hold the
 * confirmation for that turn, and a 1 would not count.
 */
export interface SpokenAnswers {
  /** The conversation starts acting on the answer to a speech turn. */
  begin(): void;
  /**
   * It has acted on that answer. `reported` is true when it told the gate that the turn was worked
   * out; false when it did not, for example because a step failed while it handled the turn.
   */
  end(reported: boolean): void;
}

/**
 * Where the conversation tells the draft dialog what became of the caller's words, for how the
 * question of the pending confirmation is worded when it is read next: with the keys that answer it
 * as well, once the caller has asked for them, or once the call has failed to understand the caller
 * twice in a row and is known to be one on which a 1 can count. It never opens, ends or consents a
 * confirmation, but for a withdraw offer whose request no longer stands as offered, which any of this
 * ends as a key does.
 */
export interface QuestionAsking {
  /**
   * What the caller said has the question read again, and for this reason (`ConsentGate.understood`).
   * Told right before the gate is.
   */
  again(reason: ReadAgainReason, session: FlowSession): void;
  /** The call has answered a question about the bill: whatever failed before is past. */
  answered(): void;
}

/**
 * Drafts, their readback, and the confirmations of drafts and withdrawals at the consent gate. A
 * request is sent and withdrawn only from `consented`.
 */
export interface DraftDialog {
  /**
   * Makes a draft of the change and opens its confirmation, which reads it back. It replaces a
   * pending draft. When the draft is refused the call says why, and nothing is read back. While a
   * confirmation waits for its answer, the same line can go on with what is still waiting, depending
   * on the reason and on the state of that confirmation (`draftRefusalText`), and, when the line
   * answers a speech turn, on whether that turn was reported to the gate (`answers`). The line
   * answers the turn the change was asked for in, or none for a change asked for by key, until the
   * conversation tells of a repeat asked for in speech that went to the last answer again after the
   * line was first worded, whether or not that repeat says the line; from then, it answers the turn
   * of the latest such repeat, however the change was asked for.
   */
  propose(change: ProposedChange, session: FlowSession): Result<DraftFacts, DraftRefusal>;
  /** Opens the confirmation that offers to withdraw a request that is still unapproved. */
  offerWithdrawal(request: Request, session: FlowSession): void;
  /**
   * The one fresh consent for a confirmation this dialog opened. For a consent to withdraw,
   * `withdrawn` is told once whether the request was withdrawn, as soon as that is known: when the
   * request facade has answered, with false for a refusal and for a step that failed; and at once,
   * with false, when the facade was not asked at all. It is a report, and changes nothing here. It is
   * not told of a consent to send.
   */
  consented(
    confirmation: Confirmation,
    session: FlowSession,
    withdrawn?: (went: boolean) => void,
  ): void;
  /** A confirmation this dialog opened ended without consent. */
  confirmationEnded(
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ): void;
  /** What the consent gate did with a key it took, as the call flow's `gateKey` reports it. */
  gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void;
  /**
   * What the consent gate did with a clear yes or no, as the call flow's `gateAnswer` reports it: a
   * report, never consent. A dialog without it words every question as before the answer, and every
   * ending as for a key.
   */
  gateAnswer?(
    result: PendingAnswerResult,
    pending: Confirmation | null,
    session: FlowSession,
  ): void;
  /**
   * How the question of the pending confirmation is worded when it is read next (`QuestionAsking`). A
   * value, not a method: telling it is no step of the dialog. A dialog without it always reads the
   * question alone.
   */
  readonly asking?: QuestionAsking;
  /**
   * The confirmation waiting for its answer now, as a line said now words it: what waits, the item its
   * request is for, and the state it is in. That is the gate's own state, with two exceptions that
   * name no key. A draft whose reading was not read, because the bill could not be checked, with no
   * reading of it said since (a reading lost to the caller's speech before it was sent is not
   * said), is being read, also once the replays have stopped: the gate then tries the reading again
   * by itself once the caller has spoken. An offer whose request no longer stands as offered is
   * being read, in every state: any key ends it. It reads the gate's pending confirmation when
   * called, and the open request for an offer; it changes nothing and never throws. Null when
   * nothing is pending, when the pending confirmation is not one this dialog opened, or when the
   * gate cannot be read.
   */
  waiting(session: FlowSession): Waiting | null;
  /**
   * The failures this dialog has logged and caught itself (`draftDialogFailed`), counted as they
   * are logged. The conversation compares the count as a speech turn arrives and while its answer
   * is acted on, so that such a failure is a failed step of that turn. A value, not a method:
   * reading it is no step of the dialog. A dialog without it counts as never failing.
   */
  readonly failures?: FailureCount;
  /**
   * Where the conversation tells this dialog when it acts on the answer to a speech turn, and
   * whether that turn was reported (`SpokenAnswers`). A refusal of a change asked for in speech
   * then names what still waits, with its keys, only once the turn is known to have been reported;
   * otherwise it is said alone, as while the confirmation is being read. `again` is called while
   * the conversation acts on the answer to a turn whose repeat, asked for in speech, goes to the
   * last answer again: every such time, also when the line said again is withdrawn at once and when
   * there is nothing to repeat. The dialog's refusal of a change and its line for a held 1, if
   * first worded before a call of `again`, are worded as an answer to that call's turn whenever
   * they are worded again, until a later call: they then name what still waits, with its keys, only
   * once that turn is known to have been reported. Such a line first worded after the call is
   * worded as an answer to its own turn, or to none, also when said again, until a later call. A
   * value, not a method: telling it is no step of the dialog. A dialog without it words its lines
   * as if each turn were reported, and one without `again` words a line said again by the turn it
   * was first said for.
   */
  readonly answers?: SpokenAnswers & { again?(): void };
}

/* ------------------------------------------------------------------------------------------ *
 * The guided request menu
 * ------------------------------------------------------------------------------------------ */

export type GuidedContext = Extract<
  KeypadContext,
  'guidedItems' | 'guidedAction' | 'guidedQuantity'
>;

/** The key actions of the guided menu. */
export type GuidedKeyAction = Extract<
  KeyAction,
  { readonly kind: 'chooseItem' | 'nextItem' | 'back' | 'chooseAction' }
>;

/** Where the guided menu stands after a step. */
export type GuidedStep =
  /** Open in this context, waiting for a key or the quantity. */
  | { readonly kind: 'menu'; readonly context: GuidedContext }
  /** Closed without a change. */
  | { readonly kind: 'closed' }
  /** Closed with a change, which goes to the readback like any other. */
  | { readonly kind: 'change'; readonly change: ProposedChange };

/** The keypad path to a change: it works with no model at all. */
export interface GuidedMenu {
  /** Opens the menu at the first item on the bill and says its keys. */
  open(session: FlowSession): GuidedStep;
  act(action: GuidedKeyAction, session: FlowSession): GuidedStep;
  /** A quantity entry ended with `#`. */
  quantity(entry: CollectedDigits, session: FlowSession): GuidedStep;
  /** Closes the menu without a word. */
  close(): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Alerts and the watch
 * ------------------------------------------------------------------------------------------ */

export interface AlertSettings {
  readonly repeats: boolean;
  readonly discounts: boolean;
  /** The one watched line, or null. */
  readonly watchedLineId: LineId | null;
}

/** Opt-in alerts and one watched line. Alerts are neutral and spoken at the lowest priority. */
export interface AlertsDialog {
  /** Starts following the call's basket: called when the call can hear about one. */
  start(session: FlowSession): void;
  /**
   * Turns alerts on or off and says so. On opt-in it briefly mentions matching quantities already
   * present.
   */
  set(
    change: { readonly repeats?: boolean; readonly discounts?: boolean },
    session: FlowSession,
  ): void;
  /** Watches one line, in place of any earlier watch, and says so. */
  watch(lineId: LineId, session: FlowSession): void;
  /** Stops the watch and says so. */
  stopWatch(session: FlowSession): void;
  settings(): AlertSettings;
  /** Stops following: the link ended or the call is over. */
  stop(): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Help, repeat and pause
 * ------------------------------------------------------------------------------------------ */

/** Help and repeat: both work with no model. */
export interface HelpDialog {
  /** Says the keys of the context aloud. */
  help(context: KeypadContext, mode: CallMode | null, session: FlowSession): void;
  /** Says the last answer again from the latest state, and any interrupted outcome before it. */
  repeat(session: FlowSession): void;
}

export interface PauseDialog {
  /**
   * `*`: pauses speech interpretation, or resumes it, and says so. Pausing ends a pending draft;
   * the pause message says that the microphone may still send audio to the speech providers and
   * that alerts cannot be changed while paused.
   */
  toggle(session: FlowSession): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Welcome and the controller
 * ------------------------------------------------------------------------------------------ */

/** Where the welcome stands after a step. */
export type WelcomeStep =
  /** Still waiting for a choice. */
  | { readonly kind: 'waiting' }
  /**
   * A mode was chosen. `code` holds the six digits of a pairing code the caller said at once, in
   * place of the staffed path's prompt for it: caller input, never logged.
   */
  | { readonly kind: 'chosen'; readonly mode: CallMode; readonly code?: string }
  /** No choice after the repeats: the goodbye was said and the call is ending. */
  | { readonly kind: 'ended' };

/** The welcome menu: the demo or a code from the cashier, by speech or with 1 and 2. */
export interface WelcomeDialog {
  /** Says the welcome and starts waiting for a choice. */
  start(session: FlowSession): void;
  act(
    action: Extract<KeyAction, { readonly kind: 'chooseMode' | 'repeatChoices' }>,
    session: FlowSession,
  ): WelcomeStep;
  /**
   * Speech before a mode is chosen, as application code read it from a closed list
   * (`spoken/welcome.ts`). The words themselves are not given, and never reach the model.
   */
  choose(choice: WelcomeChoice, session: FlowSession): WelcomeStep;
  /** Stops waiting: a mode was chosen or the call is over. */
  stop(): void;
}

export type CreateResolver = (deps: DialogDeps) => Resolver;
export type CreateDraftDialog = (deps: DialogDeps) => DraftDialog;
export type CreateGuidedMenu = (deps: DialogDeps) => GuidedMenu;
export type CreateAlertsDialog = (deps: DialogDeps) => AlertsDialog;
export type CreateHelpDialog = (deps: DialogDeps) => HelpDialog;
export type CreatePauseDialog = (deps: DialogDeps) => PauseDialog;
export type CreateWelcomeDialog = (deps: DialogDeps) => WelcomeDialog;

/** The whole conversation of one call: routes every key, digit entry and turn to one module. */
export type CreateConversation = (deps: DialogDeps) => CallFlow;

/**
 * What the flow of one connected call is built from: a call flow's dependencies and, when
 * something has given the call its facades, those facades: the composition root's, over the
 * register's services, or those a test builds.
 */
export interface CallFlowChoiceDeps extends CallFlowDeps {
  /** The call's facades. With them, and the voice flow `full`, the call runs the conversation. */
  readonly facades?: VoiceFacades;
}

/**
 * Builds the flow of one connected call: the probe flow when the voice flow is `probe`; otherwise
 * the conversation when the call has its facades, and the flow that says the full conversation is
 * not available yet when it has none.
 */
export type ChooseCallFlow = (deps: CallFlowChoiceDeps) => CallFlow;
