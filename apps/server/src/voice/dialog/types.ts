import type {
  BasketMode,
  IntentFailure,
  LineId,
  ReadingLevel,
  Request,
  RequestTopic,
  Version,
} from '@hear-my-cart/contracts';
import type { Result } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';

import type {
  BasketView,
  DraftFacts,
  DraftRefusal,
  ItemKey,
  LineDraftFacts,
  OpenQuestion,
  Question,
  SoloSignal,
  SpokenItem,
  TopicToRaise,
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
import type { ReadingDialog } from './reading/types.js';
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
 * What else can be read back for the cashier, beside a change of a line: an item of the store to be
 * added to the bill, or a topic. It holds nothing of what the caller said: the item is the catalog's,
 * the count is 1 to 99, and the topic is one of the fixed list.
 */
export type CashierAsk =
  | { readonly kind: 'addition'; readonly item: ItemKey; readonly quantity: number }
  | { readonly kind: 'topic'; readonly topic: TopicToRaise };

/**
 * Why a confirmation that the call opened by itself (an offer, `DraftDialog.offer`) is dropped:
 * - `silence`: the caller said nothing for the offer's time after its message was played. The call
 *   says "All right, nothing was sent.";
 * - `words`: the caller said something that is no yes and no no to it. Nothing is said about it, and
 *   the words are answered as if nothing had waited.
 */
export type OfferDropped = 'silence' | 'words';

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
 * When the view cannot give the fact, the words say it is unavailable, never zero. `mayAsk` says
 * whether the call would take up a request now: false while one of the caller is open, and when that
 * cannot be told. The words then do not say what the cashier can be asked for. Left out, it is true.
 */
export type QueryAnswerText = (view: BasketView, question: Question, mayAsk?: boolean) => string;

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
  'notOnBill',
  'quantityOutOfRange',
  'noChange',
  'unavailable',
  'notAllHeard',
  'notARequest',
  'declined',
  'noOwnPrice',
] as const;
/**
 * Why an utterance leads to nothing but words saying so. Nothing is drafted. While a confirmation
 * waits for its answer, its question is read again after the line (`ConsentGate.understood`), unless
 * the gate has given up on it (`Confirmation.gaveUp`).
 * - `unsupported`: not something the call can do; no fact is invented. While a confirmation waits
 *   whose question follows, the line names no key (`refusalText`).
 * - `notOnBill`: the item named is not on the bill.
 * - `quantityOutOfRange`: the quantity, or the target a relative change gives, is outside 0 to 99,
 *   or the number of an item to be added is outside 1 to 99 (the resolution's `toAdd`).
 * - `noChange`: the line already has that quantity.
 * - `unavailable`: the basket's facts cannot be given now, so nothing can be checked.
 * - `notAllHeard`: the length limit cut the words, or the redaction took something out of them.
 * - `notARequest`: a question, a report or a negation, whatever was proposed for it. The item is set
 *   when the words name one.
 * - `declined`: the answer to the call's question declines it.
 * - `noOwnPrice`: a price the caller wants set. Only a check of the price can be asked for.
 */
export type ResolveRefusal = (typeof RESOLVE_REFUSALS)[number];

/**
 * Why the call gives the recovery prompt: the intent provider's failure, a second consecutive
 * clarification on the same task, or words in which the provider found no sense (`notUnderstood`),
 * which is no failure of the provider. From the second failure in a row on it is followed by the keypad
 * options. While a confirmation is pending, the question of that confirmation is read again after it,
 * or, once the gate has given up on that question (`Confirmation.gaveUp`), it says from the second
 * failure in a row on how to hear the question again and how to say no.
 */
export type RecoveryReason = IntentFailure | 'clarificationLimit' | 'notUnderstood';

/**
 * A request of the same sentence that the call does not take up now. It is named, so that the caller
 * can ask for it again.
 */
export interface LeftRequest {
  /**
   * Null when the words do not say what is asked for: "and do something about the tea". `add` is an
   * item of the store to be added, and `cashier` a topic for the cashier, with its item when it has
   * one.
   */
  readonly what: 'quantity' | 'remove' | 'price' | 'discount' | 'add' | 'cashier' | null;
  /** Null when the words do not say which item is meant. */
  readonly item: SpokenItem | null;
  /**
   * The topic of a request for the cashier, one of the fixed list, when the reply named it: each
   * topic that is left is then named by its own short words, and two of them are told apart. Absent
   * for every other request, and for a request for the cashier that only the caller's words hold.
   */
  readonly topic?: RequestTopic;
}

/** What else the sentence of a request held. */
export interface Beside {
  /** The questions to answer before the request is taken up: none to three, in the order asked. */
  readonly questions: readonly OpenQuestion[];
  /** Whether the sentence held more questions than these. */
  readonly more: boolean;
  /** The requests after the first, in the order said. */
  readonly left: readonly LeftRequest[];
}

/**
 * What one utterance leads to, after the proposal was checked against the basket as it stands.
 * `beside` holds what else the sentence of a request held, whatever became of that request; it is
 * absent when the sentence held nothing else.
 */
export type Resolution =
  /** A question about the bill. A question never creates a draft. */
  | { readonly kind: 'query'; readonly question: Question }
  /**
   * One to three questions, in the order asked. With `more` the sentence held more than three, and
   * the call says that it answers three at a time.
   */
  | {
      readonly kind: 'questions';
      readonly questions: readonly OpenQuestion[];
      readonly more: boolean;
    }
  /** The status of the caller's request. */
  | { readonly kind: 'status' }
  /**
   * A change to read back. `conditional` when the caller tied it to a condition ("if it is over a
   * hundred rupees", "unless there is an offer"): the call cannot pass that on, and says so before the
   * readback.
   */
  | {
      readonly kind: 'change';
      readonly change: ProposedChange;
      readonly conditional?: true;
      readonly beside?: Beside;
    }
  /**
   * An item of the store to be added, or a topic for the cashier, to read back. The caller asked for
   * it: it has the times and the confirmation of every request.
   */
  | { readonly kind: 'cashier'; readonly asked: CashierAsk; readonly beside?: Beside }
  | { readonly kind: 'watch'; readonly lineId: LineId }
  | { readonly kind: 'stopWatch' }
  /** Alerts on or off. When a request names neither kind, the alerts dialog decides. */
  | { readonly kind: 'alerts'; readonly repeats?: boolean; readonly discounts?: boolean }
  /** How much of the bill is read aloud from now on. */
  | { readonly kind: 'reading'; readonly level: ReadingLevel }
  | { readonly kind: 'help' }
  | { readonly kind: 'repeat' }
  /** The caller is done with the call's questions. It never means payment. */
  | { readonly kind: 'finish' }
  | { readonly kind: 'clarify'; readonly question: ClarifyQuestion; readonly beside?: Beside }
  /**
   * The item is set when the words name it, for example for `notOnBill`. `toAdd` is set with
   * `quantityOutOfRange` when the number was that of an item to be added: an addition takes one to
   * ninety-nine, and its line says so.
   */
  | {
      readonly kind: 'refuse';
      readonly reason: ResolveRefusal;
      readonly item: SpokenItem | null;
      readonly toAdd?: true;
      readonly beside?: Beside;
    }
  | { readonly kind: 'recover'; readonly reason: RecoveryReason; readonly beside?: Beside }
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
   * The call answered the caller without the resolver, or opened a confirmation, and that ended the
   * task: a question back that still waits is forgotten, so the next words are never read as its
   * answer. The latest item reference stays, as after a resolution that ends a task. Never throws.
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
 * Where the conversation tells the draft dialog what became of the caller's words, for how the
 * question of the pending confirmation is worded when it is read next: with the keys that answer it
 * as well, once the caller has asked for them, or once two answers in a row have come to nothing. It
 * never opens, ends or consents a confirmation, but for a withdraw offer whose request no longer
 * stands as offered, which `again` ends as a key does.
 */
export interface QuestionAsking {
  /**
   * What the caller said has the question read again, and for this reason (`ConsentGate.understood`).
   * Told right before the gate is. With `answered`, the answers that failed before are past, whatever
   * the answer was about. With `unclear`, one more answer has failed, and the row of them is then at
   * least `atLeast` long: two for the line after two questions back, and one, the default, for any
   * other. No other reason reads it.
   */
  again(reason: ReadAgainReason, session: FlowSession, atLeast?: number): void;
  /**
   * The caller's words led to a question back, whether the call asks it or says in its place that a
   * request is already open: the call understood them, so the answers that failed before are past.
   * The caller's wish to hear the keys stays. It ends nothing and has nothing read. A dialog without
   * it goes on counting over such a question.
   */
  askedBack?(): void;
  /**
   * The call has answered a question about the bill: the answers that failed before are past, and so
   * is the caller's wish to hear the keys.
   */
  answered(): void;
  /**
   * How many answers in a row to the question of the pending confirmation have come to nothing, the
   * ones before the gate gave up on it included (`Confirmation.gaveUp`); 0 when none waits. Asking
   * counts nothing and ends nothing. The conversation asks as it queues its line for words the call
   * could not take up, before it tells of them with `again`, so that the line has its number in that
   * row. A dialog without it counts as having none, so that such a line is always a first one, but
   * for the one after two questions back.
   */
  failedInARow?(): number;
}

/**
 * Drafts, their readback, and the confirmations of drafts and withdrawals at the consent gate. A
 * request is sent and withdrawn only from `consented`.
 */
export interface DraftDialog {
  /**
   * Makes a draft of the change and opens its confirmation, which reads it back. It replaces a
   * pending draft. When the draft is refused the call says why (`draftRefusalText`), nothing is read
   * back here, and a confirmation that waits stays as it was: whether its question is read again
   * after the line is for the conversation to decide, by the reason, and to report
   * (`QuestionAsking`).
   */
  propose(change: ProposedChange, session: FlowSession): Result<LineDraftFacts, DraftRefusal>;
  /**
   * The same for an addition and for a topic that the caller asked for (`CashierAsk`): a draft, and its
   * confirmation, which reads it back. A dialog without it can read neither back.
   */
  proposeAsk?(asked: CashierAsk, session: FlowSession): Result<DraftFacts, DraftRefusal>;
  /**
   * The one thing the call proposes by itself: a topic for the cashier, after a question whose answer
   * it does not have. `open` makes the draft and opens its confirmation, whose every reading begins
   * with the short line that the call does not have the answer. When the draft is refused, nothing is
   * said, logged as a failure or opened, and a confirmation that waits stays. It is a confirmation of
   * the consent gate like any other: only a yes or a 1 that the gate counts sends it. `pending` is
   * true while the gate's pending confirmation is such an offer, and, when `words` are given, only
   * when they are the words of its reading as it was rendered last. `drop` ends it, and only it: for
   * any other confirmation, and with nothing pending, it does nothing and gives false. It never
   * sends, arms or reads anything.
   */
  readonly offer?: {
    open(topic: TopicToRaise, session: FlowSession): boolean;
    pending(session: FlowSession, words?: string): boolean;
    drop(why: OfferDropped, session: FlowSession): boolean;
  };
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
   * value, not a method: telling it is no step of the dialog. A dialog without it never reads
   * the question with its keys for that.
   */
  readonly asking?: QuestionAsking;
  /**
   * The failures this dialog has logged and caught itself (`draftDialogFailed`), counted as they
   * are logged. The conversation compares the count as a speech turn arrives and while its answer
   * is acted on, so that such a failure is a failed step of that turn. A value, not a method:
   * reading it is no step of the dialog. A dialog without it counts as never failing.
   */
  readonly failures?: FailureCount;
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

/**
 * Opt-in alerts and one watched line. Alerts are neutral, and only the reading of the bill is spoken
 * after them. While that reads every item and every change, they have nothing of their own to say.
 */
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
/** `reading` is the call's reading of the bill, for how much it reads. Without it, nothing is read. */
export type CreateAlertsDialog = (
  deps: DialogDeps,
  reading?: Pick<ReadingDialog, 'readsItems' | 'onLevel'>,
) => AlertsDialog;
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
