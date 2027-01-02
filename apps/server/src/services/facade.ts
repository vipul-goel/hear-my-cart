/**
 * The four facades through which voice code reaches the rest of the system: query, draft, request
 * and session. Voice code imports this module and no other part of the services.
 *
 * The composition root builds the four for one call and binds them to it. Voice code never names
 * a lane, a basket scope or another call, so it cannot reach another call's basket.
 *
 * None of the four writes to the register:
 * - the query facade reads;
 * - the draft facade keeps the shopper's proposal in the request book, which nothing on the
 *   register reads;
 * - the request facade sends a request only with a consent from the consent gate, and what it sends
 *   is a card for the cashier, who alone decides and edits the bill; a withdrawal needs a consent
 *   too;
 * - the session facade takes the pairing steps, starts a solo demo, and passes the two solo signals
 *   (`SoloSignal`) to the simulated cashier, which acts through the cashier's own path.
 * Ending a call is not a facade call: the call session sends the platform's `end` message itself.
 *
 * Rules every implementation keeps:
 * - No method throws for anything a caller or a register can do. An expected failure is a typed
 *   refusal, and a refusal changes nothing.
 * - Listeners run synchronously, in the order in which the register made the changes, and only
 *   read. Inside a delivery the register may still be performing the step that caused it, and the
 *   request book refuses changes until the step returns. So a listener never calls `create`,
 *   `submit`, `withdraw`, a pairing step or a solo signal itself: it puts that off with a timer of
 *   delay zero on the call's scheduler. `DraftFacade.discard` is the one exception (see there),
 *   because the consent gate's `end` reports synchronously and a draft must end with it.
 * - Every fact comes from the register's state as it is when the method is called. Nothing is
 *   cached beyond the call's own view of its basket, which the query facade keeps fresh or reports
 *   as unavailable.
 */
import {
  VersionSchema,
  isLineChange,
  type AddItemDraft,
  type BasketMode,
  type BasketState,
  type CallHandle,
  type DraftId,
  type Event,
  type LaneLabel,
  type LineChangeCause,
  type LineDraft,
  type LineId,
  type LineTopic,
  type LineTopicDraft,
  type OpenAsk,
  type Paise,
  type PlainTopicDraft,
  type Quantity,
  type QueryField,
  type QuestionScope,
  type ReadbackState,
  type Request,
  type RequestId,
  type RequestTopic,
  type Revision,
  type SizeLabel,
  type Sku,
  type Variant,
  type Version,
} from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import type { Result, Scheduler } from '@hear-my-cart/domain/kernel';
import type { DraftDiscardReason, Proposal } from '@hear-my-cart/domain/requests';

import type {
  CallMessage,
  DraftService,
  PairingServiceRefusal,
  RequestServiceRefusal,
  Unsubscribe,
} from './ports.js';

export type { CallMessage, Unsubscribe } from './ports.js';

/* ------------------------------------------------------------------------------------------ *
 * What the call hears about its basket
 * ------------------------------------------------------------------------------------------ */

/** An item as the call speaks of it. Every field comes from the catalog, never from the model. */
export interface SpokenItem {
  readonly sku: Sku;
  readonly variant: Variant;
  /** The name the register shows, for example "Instant coffee". */
  readonly name: string;
  /** The name the call speaks, for example "instant coffee". */
  readonly spokenName: string;
  readonly size: SizeLabel;
  /** The counting unit, singular and plural, for example "packet" and "packets". */
  readonly unit: string;
  readonly unitPlural: string;
}

/** One line of the call's basket as the register shows it. */
export interface LineFacts {
  readonly lineId: LineId;
  /** The line's version: a draft and its readback are bound to it. */
  readonly version: Version;
  readonly item: SpokenItem;
  /** Zero only for a line removed from the bill. */
  readonly quantity: Quantity;
  /** The price of one unit. */
  readonly unitPricePaise: Paise;
  /** The discount applied to the line; zero when none is applied. */
  readonly discountPaise: Paise;
  /** The line price: the quantity times the unit price, less the discount. */
  readonly linePricePaise: Paise;
  /**
   * True when the store's catalog has an offer for the line's item, whether or not it can be applied
   * now or is already on the line, and also once the line was removed. False when the catalog has
   * none or could not be read, so false alone never says that there is no offer. Only the words about
   * a discount review read it; it is not on `SpokenItem`, from which the model's candidates are made.
   */
  readonly hasOffer: boolean;
}

/**
 * What the store's catalog says of one of its items, whether the item is on the bill or not. A line
 * on the bill has its own price, and its own discount once an offer is applied.
 */
export interface StoreItemFacts {
  readonly item: SpokenItem;
  /** The price of one unit, without any offer. */
  readonly unitPricePaise: Paise;
  /** What the store's offer takes off a line of this item, once; null when it has no offer for it. */
  readonly offerPaise: Paise | null;
}

/** One register write to a line of the call's basket, as the latest-changes answer tells it. */
export interface LineChangeFacts {
  /** The basket revision the write produced. */
  readonly revision: Revision;
  readonly cause: LineChangeCause;
  /** The line before the write; null when a scan or an approved addition created it. */
  readonly before: LineFacts | null;
  readonly after: LineFacts;
}

/** How many of the latest changes the call keeps: the latest-changes answer says at most three. */
export const MAX_LATEST_CHANGES = 3;

export const FACTS_UNAVAILABLE_REASONS = ['notLinked', 'stale', 'gap'] as const;
/**
 * Why no fact about the basket can be given now.
 * - `notLinked`: the call has no basket: before pairing completes or a solo demo starts, and after
 *   the link has ended.
 * - `stale`: the register source is stale: its heartbeats have stopped.
 * - `gap`: the call's view missed an event or saw a new generation, and is waiting for a fresh
 *   snapshot.
 */
export type FactsUnavailableReason = (typeof FACTS_UNAVAILABLE_REASONS)[number];

/**
 * The call's basket as the register shows it now, or why no fact can be given. Read again for
 * every answer and every render, so a repeat speaks the latest state.
 */
export type BasketView =
  { readonly available: false; readonly reason: FactsUnavailableReason } | BasketFacts;

/** A basket the call may hear about: fresh, from a live source, of the generation it follows. */
export interface BasketFacts {
  readonly available: true;
  readonly mode: BasketMode;
  readonly state: BasketState;
  readonly revision: Revision;
  /** The lines on the bill, with a quantity above zero, in register order. */
  readonly lines: readonly LineFacts[];
  /** The lines removed from the bill in this generation (quantity zero), in register order. */
  readonly removed: readonly LineFacts[];
  /** The register total: the sum of the line prices. */
  readonly totalPaise: Paise;
  /**
   * The store declares its price data complete. When false, no price or total is spoken: it is
   * unavailable, never zero.
   */
  readonly pricesComplete: boolean;
  /**
   * The store declares its discount data complete. That the bill has no discount is said only when
   * this is true, `store` could be read, and no item on the bill has an offer that is not applied.
   */
  readonly discountsComplete: boolean;
  /**
   * The latest register writes to lines of this generation since the call was linked to it,
   * oldest first, at most `MAX_LATEST_CHANGES`. None from before the link or from another
   * generation.
   */
  readonly changes: readonly LineChangeFacts[];
  /**
   * Every item of the store's catalog, in catalog order: what a caller may name, whether it is on
   * the bill or not. Only `lines` are on the bill.
   */
  readonly catalog: readonly SpokenItem[];
  /**
   * The price and the offer of every item of the store's catalog, in catalog order; null when the
   * catalog could not be read whole. Null says nothing about prices or offers: they are unknown, and
   * never none. Only the words of an answer read it: it is not logged, and the model gets none of it.
   */
  readonly store: readonly StoreItemFacts[] | null;
}

/** A question about the bill, with its line already resolved. The request status is not one. */
export interface Question {
  readonly field: Exclude<QueryField, 'status'>;
  /**
   * The line asked about. Required for the quantity, the size, the unit price and the line price.
   * Absent for the total, the repeats and the latest changes. For a discount: the line asked
   * about, or absent to list every discount.
   */
  readonly lineId?: LineId;
  /**
   * Only on what a line states of the bill (`Utterance.states`). Set when its words rest on this fact
   * and do not say it: the price of a line that lost a comparison, or that went into a sum. The words
   * can become false by it, and nobody has been told it by them.
   */
  readonly unnamed?: true;
}

/** An item of the store's catalog, whether it is on the bill or not. */
export interface ItemKey {
  readonly sku: Sku;
  readonly variant: Variant;
}

/**
 * One question that is more than a single fact of one line, with its items already resolved. `items`
 * lists them when it is about named ones, and is empty for every other scope and for the bill as a
 * whole. `number` is the quantity of `totalIfQuantity`, the change of `totalIfChange`, and 0 for
 * every other ask. `unclear` marks a question about a named item where the words do not say which one:
 * `items` is then empty, and the answer says that, and not that the item could not be found.
 */
export interface OpenQuestion {
  readonly ask: OpenAsk;
  readonly of: QuestionScope;
  readonly items: readonly ItemKey[];
  readonly number: number;
  readonly unclear?: true;
}

/**
 * Something that happened to the call's view of its basket. The view already shows it when the
 * listener runs.
 */
export type BasketNotice =
  /**
   * An event of the call's basket was applied to the view: a register change, a change of the
   * basket's state or of the source health. A duplicate, an older event and an event that was not
   * applied are never reported.
   */
  | { readonly kind: 'applied'; readonly event: Event }
  /**
   * The view became unavailable or available again, or the reason changed: a gap, a resync, a
   * link that went live or ended. `view` is the view after the change.
   */
  | { readonly kind: 'availability'; readonly view: BasketView };

/**
 * Read-only facts with freshness guards.
 *
 * The facade keeps the call's own view of its basket: it starts from a snapshot when the call gets
 * its basket, and applies the basket's events in sequence. The view is unavailable while the
 * register source is stale, and after a gap or a new generation until a fresh snapshot makes it
 * whole again.
 */
export interface QueryFacade {
  /** The basket as the register shows it now, or why no fact can be given. */
  view(): BasketView;
  /** Hears every notice about the view, in order. */
  onNotice(listener: (notice: BasketNotice) => void): Unsubscribe;
  /**
   * Stops following the basket and ends every subscription, when the call is over. Calling it
   * again does nothing.
   */
  close(): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Drafts
 * ------------------------------------------------------------------------------------------ */

/**
 * The target version of a topic that is bound to no line of the bill, and of an addition of an item
 * that was never on the bill. A topic alone has nothing whose version could change, and a consent is
 * always bound to a number, so it is always this one. An addition is bound to one more than the number
 * of lines the bill has ever had of its item, removed ones included: this number for an item that is
 * new to the bill, and a higher one for an item that was on it before. While the item is on the bill
 * there is no number (`targetVersion` is null); once it was on the bill and is taken off again, the
 * number is another one than the draft's, so a consent for what was read back before no longer counts.
 */
export const NO_LINE_TARGET_VERSION: Version = VersionSchema.parse(1);

/** What every draft's facts hold: the draft, and the number its consent is bound to. */
interface FactsOf<D> {
  readonly draft: D;
  /**
   * The line's version for a draft bound to a line; for an addition, one more than the number of lines
   * the bill has ever had of the item (`NO_LINE_TARGET_VERSION` for an item new to the bill); and
   * `NO_LINE_TARGET_VERSION` for a topic alone. A consent for the draft names it
   * (`Consent.targetVersion`).
   */
  readonly targetVersion: Version;
}

/** A draft that changes or reviews a line, and that line as it stood when the draft was made. */
export interface LineDraftFacts extends FactsOf<LineDraft> {
  readonly line: LineFacts;
}

/** A draft of a topic about a line, and that line as it stood when the draft was made. */
export interface LineTopicDraftFacts extends FactsOf<LineTopicDraft> {
  readonly line: LineFacts;
}

/** A draft of an addition, and what the store's catalog says of its item. It has no line. */
export interface AddItemDraftFacts extends FactsOf<AddItemDraft> {
  readonly storeItem: StoreItemFacts;
}

/** A draft of a topic alone. It holds nothing of the bill. */
export type PlainTopicDraftFacts = FactsOf<PlainTopicDraft>;

/**
 * A draft with the facts it was made from: one member for each thing a draft can be bound to. Only
 * the first two have a `line`, and only an addition has a `storeItem`.
 */
export type DraftFacts =
  LineDraftFacts | LineTopicDraftFacts | AddItemDraftFacts | PlainTopicDraftFacts;

/** True for a draft of one of the four kinds that change or review a line. */
export function isLineDraftFacts(facts: DraftFacts): facts is LineDraftFacts {
  return isLineChange(facts.draft);
}

/** A topic for the cashier: about a line of the bill, which two topics may be, or about none. */
export type TopicToRaise =
  | { readonly topic: LineTopic; readonly lineId: LineId }
  | { readonly topic: RequestTopic; readonly lineId: null };

export const DRAFT_REFUSALS = [
  'notLinked',
  'unavailable',
  'requestOpen',
  'basketClosed',
  'notOnBill',
  'itemOnBill',
  'unknownItem',
  'quantityOutOfRange',
  'noChange',
] as const;
/**
 * Why no draft was made. Nothing was created, read back or sent.
 * - `notLinked`: the call has no basket of the current generation.
 * - `unavailable`: the call's view of the basket cannot give facts now (stale source or a gap),
 *   so no readback can state the current quantity.
 * - `requestOpen`: a request is already open; 6 gives its status.
 * - `basketClosed`: the basket is closed.
 * - `notOnBill`: the line is not on the bill: removed, or not in the basket.
 * - `itemOnBill`: an addition, and its item is on the bill.
 * - `unknownItem`: an addition, and the store's catalog does not have the item.
 * - `quantityOutOfRange`: the quantity is outside 0 to 99, or for an addition outside 1 to 99.
 * - `noChange`: the line already has that quantity: no draft and no card.
 */
export type DraftRefusal = (typeof DRAFT_REFUSALS)[number];

/** Create, read back, expire, cancel. A draft is never sent from here. */
export interface DraftFacade {
  /**
   * Prepares a draft of the shopper's proposal for one line of the call's basket, from the line as
   * the register shows it now. It replaces an earlier draft of the call. An absolute quantity of
   * zero is a removal. The draft expires `DRAFT_EXPIRY_MS` after it is made.
   */
  create(lineId: LineId, proposal: Proposal): Result<LineDraftFacts, DraftRefusal>;
  /**
   * Prepares a draft that asks for an item of the store, 1 to 99 of it, to be added to the bill. The
   * item has no line on the bill now. It replaces an earlier draft of the call, and expires like any
   * other. What is not in the catalog cannot be asked for, and an item that is on the bill cannot be
   * added: that is a change of its line.
   */
  createAddition(item: ItemKey, quantity: Quantity): Result<AddItemDraftFacts, DraftRefusal>;
  /**
   * Prepares a draft of a topic for the cashier, about a line of the bill or about none. It never asks
   * for a change of the bill. It replaces an earlier draft of the call, and expires like any other.
   */
  createTopic(
    topic: TopicToRaise,
  ): Result<LineTopicDraftFacts | PlainTopicDraftFacts, DraftRefusal>;
  /** The call's draft, or null when it has none: never made, sent, discarded or expired. */
  current(): DraftFacts | null;
  /**
   * The number a consent for this draft must name now (`DraftFacts.targetVersion`), or null when there
   * is nothing left to consent to. The consent gate asks at the moment of consent. Null for every draft
   * while the register cannot be read.
   * - For a draft bound to a line: the line's version now, or null when the draft or its line no
   *   longer exists.
   * - For an addition: one more than the number of lines the bill has ever had of the item, or null
   *   when the draft no longer exists or the item is on the bill. It is the draft's own number only
   *   while no line of the item has come on the bill since the draft was made.
   * - For a topic alone: `NO_LINE_TARGET_VERSION` while the draft exists and the register can be read,
   *   otherwise null.
   */
  targetVersion(draftId: DraftId): Version | null;
  /**
   * Ends a draft without sending it: the caller pressed 2, paused, or its target changed. A draft
   * that is not the call's current one is ignored. It may be called at any time, also from inside a
   * delivery: when it returns the draft is gone for this facade, and the request book drops it no
   * later than the scheduler's next turn.
   */
  discard(draftId: DraftId, reason: DraftDiscardReason): void;
}

/* ------------------------------------------------------------------------------------------ *
 * Requests
 * ------------------------------------------------------------------------------------------ */

/**
 * What the consent gate reports for a confirmation: the only proof `submit` and `withdraw`
 * accept. A `Confirmation` of the call session is one.
 */
export interface Consent {
  /** The confirmation's ID. A consent is used once. */
  readonly id: string;
  readonly call: CallHandle;
  readonly subject:
    | { readonly kind: 'draft'; readonly draftId: DraftId }
    | { readonly kind: 'withdrawal'; readonly requestId: RequestId };
  /**
   * For a draft, the number its facts state (`DraftFacts.targetVersion`): the target line's version,
   * the number of an addition, or `NO_LINE_TARGET_VERSION` for a topic bound to no line. The request's
   * version for a withdrawal.
   */
  readonly targetVersion: Version;
  /** Only `consumed`, the gate's state after the one fresh consent, is accepted. */
  readonly state: ReadbackState;
}

/**
 * Why a submit or a withdrawal was refused. Nothing was sent or withdrawn.
 * - `notConsented`: the consent is not a consumed confirmation of this call for this subject, or
 *   it was already used.
 * - `notLinked`: the call has no basket of the current generation.
 * - any refusal of the request service, for example `draftExpired`, `targetChanged`,
 *   `requestOpen`, `basketClosed` or `staleVersion`.
 */
export type SubmitRefusal = 'notConsented' | 'notLinked' | RequestServiceRefusal;
export type WithdrawRefusal = SubmitRefusal;

/** Submit through the gate, status, withdraw through the gate. */
export interface RequestFacade {
  /** The open request of the call's basket, or null. */
  open(): Request | null;
  /** The request this call sent most recently, as it stands now, open or closed; null when none. */
  latest(): Request | null;
  /**
   * Sends the request of the draft the consent names. The consent must be the gate's consumed
   * confirmation of this call for that draft, and is used up whatever the outcome.
   */
  submit(consent: Consent): Result<Request, SubmitRefusal>;
  /**
   * Withdraws the request the consent names, at the version its offer was read from. It is a task
   * of the basket's serial queue, so it races an approval fairly: the first to arrive wins.
   */
  withdraw(consent: Consent): Promise<Result<Request, WithdrawRefusal>>;
}

/* ------------------------------------------------------------------------------------------ *
 * The call's session
 * ------------------------------------------------------------------------------------------ */

/** The store and lane read back after a code matched. */
export interface LaneReadback {
  /** The store's name, from the catalog. */
  readonly store: string;
  readonly lane: LaneLabel;
}

/**
 * Where the call stands.
 * - `unpaired`: no mode chosen yet, or the staffed path before a code matched.
 * - `reserved`: a code matched; the store and lane wait for the shopper's 1 or 2.
 * - `confirmed`: the shopper pressed 1; the cashier has not accepted yet. Nothing about the basket
 *   is disclosed.
 * - `linked`: the cashier accepted: the call may hear about its lane's basket.
 * - `solo`: the call's own solo demo basket.
 */
export type CallStanding =
  | { readonly state: 'unpaired'; readonly failedAttempts: number }
  | { readonly state: 'reserved'; readonly readback: LaneReadback }
  | { readonly state: 'confirmed'; readonly readback: LaneReadback }
  | { readonly state: 'linked'; readonly lane: LaneLabel }
  | { readonly state: 'solo' };

/** Why a pairing step was refused: the pairing service's refusals, or a call in a solo demo. */
export type PairingStepRefusal = PairingServiceRefusal | 'solo';

export const SOLO_SIGNALS = ['advance', 'reviewTotal', 'scanNext'] as const;
/**
 * The signals of a solo demo to its simulated cashier.
 * - `advance`: the simulated cashier acts on what is waiting for it. Key 9 gives it, and so does
 *   the solo dialog by itself, some seconds after the receipt of a request.
 * - `reviewTotal`: the synthetic checkout is marked ready, so the review total can be read. Key 8
 *   gives it, and so does a caller who says that they are finished. When either came before the last
 *   scan, the solo dialog gives it by itself once nothing is left to scan.
 * - `scanNext`: the simulated cashier scans the next item of its list, which makes the sample bill
 *   one item at a time. An item that the register does not take is tried again at the next signals,
 *   and left out after the third try. Only the solo dialog gives the signal, by itself, when the
 *   caller can hear about the next item. No key and no words do.
 */
export type SoloSignal = (typeof SOLO_SIGNALS)[number];

export const SOLO_SIGNAL_REFUSALS = [
  'notSolo',
  'nothingWaiting',
  'requestOpen',
  'stillScanning',
  'alreadyReady',
  'allScanned',
  'basketClosed',
] as const;
/**
 * Why a solo signal did nothing.
 * - `notSolo`: the call is not a solo demo. On a staffed call neither key 8 or 9 nor a caller who
 *   says that they are finished reaches the facade, and nothing there asks for a scan.
 * - `nothingWaiting`: `advance`, and nothing is waiting for the simulated cashier.
 * - `requestOpen`: `reviewTotal` or `scanNext` while a request is open.
 * - `stillScanning`: `reviewTotal` before the last item of the simulated cashier's list is on the
 *   bill or left out, also while the scan of that item is under way.
 * - `alreadyReady`: `reviewTotal` again on a checkout that is marked ready. Nothing is announced
 *   for it, so the call says the review total again itself.
 * - `allScanned`: `scanNext`, and nothing is left to scan: every item of the list was scanned or left
 *   out, or the checkout is marked ready.
 * - `basketClosed`: the demo's checkout is closed.
 *
 * `reviewTotal` looks at a closed checkout first, then at an open request, then at items still to be
 * scanned, then at a checkout already marked ready. `scanNext` looks at a closed checkout first, then
 * at whether anything is left to scan, then at an open request.
 */
export type SoloSignalRefusal = (typeof SOLO_SIGNAL_REFUSALS)[number];

export const SOLO_START_REFUSALS = ['callBusy', 'unavailable'] as const;
/**
 * Why no solo demo was started. The call stays as it was.
 * - `callBusy`: the call already holds a pairing, a link or a solo basket.
 * - `unavailable`: no demo could be built for the call.
 */
export type SoloStartRefusal = (typeof SOLO_START_REFUSALS)[number];

/** Pairing steps, starting a solo demo, the solo signals, and the call's messages. */
export interface SessionFacade {
  /** Where the call stands now. */
  standing(): CallStanding;
  /**
   * A full code as typed on the keypad. A match reserves the lane's code for this call and gives
   * the store and lane to read back. Any failure is the same refusal and reveals nothing.
   */
  enterCode(code: string): Result<LaneReadback, PairingStepRefusal>;
  /**
   * 1 at the store and lane readback: the shopper connects. The link goes live only when the
   * cashier accepts.
   */
  confirmLane(): Result<null, PairingStepRefusal>;
  /** 2 at the store and lane readback: the code is void and nothing is linked. */
  rejectLane(): Result<null, PairingStepRefusal>;
  /**
   * The demo chosen at the welcome: a fresh, empty basket for this call alone. Its simulated cashier
   * then scans the sample items one by one (`scanNext`).
   */
  startSolo(): Result<null, SoloStartRefusal>;
  /** A signal to the simulated cashier of a solo demo: see `SoloSignal` for what gives each. */
  soloSignal(signal: SoloSignal): Result<null, SoloSignalRefusal>;
  /**
   * Hears every message for this call, in order: announcements (request outcomes, pairing, lane
   * and basket events) and changes of its link.
   */
  onMessage(listener: (message: CallMessage) => void): Unsubscribe;
}

/* ------------------------------------------------------------------------------------------ *
 * The four together
 * ------------------------------------------------------------------------------------------ */

/** The facades of one call. */
export interface VoiceFacades {
  readonly query: QueryFacade;
  readonly draft: DraftFacade;
  readonly request: RequestFacade;
  readonly session: SessionFacade;
}

/** Builds the facades of one call: the composition root's part. */
export type CreateVoiceFacades = (call: CallHandle) => VoiceFacades;

/* ------------------------------------------------------------------------------------------ *
 * Solo demos, between the composition root and the solo module
 * ------------------------------------------------------------------------------------------ */

/**
 * The solo demo of one call: what the call's facades give once it has started. It holds nothing of
 * a staffed call. The composition root hands its facades to the call (`wiring/solo-calls.ts`), says
 * that the call stands as `solo`, and refuses every pairing step. Voice code never has one.
 */
export interface SoloDemo extends Pick<VoiceFacades, 'query' | 'draft' | 'request'> {
  /** A signal of the call, for the simulated cashier. */
  signal(signal: SoloSignal): Result<null, Exclude<SoloSignalRefusal, 'notSolo'>>;
  /** Every announcement of the demo's register, in order, as a message for the call. */
  onMessage(listener: (message: CallMessage) => void): Unsubscribe;
  /** True while a delivery to the call, or a step taken for it, is under way. */
  busy(): boolean;
  /**
   * The call ended: nothing more reaches its listeners, and no facade takes a new step. A second
   * call does nothing.
   */
  mute(): void;
  /**
   * The demo is over: its basket, its requests, its timers and its cashier are gone, and what was
   * under way has no effect. A second call does nothing.
   */
  close(): void;
}

/** The solo demos of the app: each one is built for one call and shares nothing with another. */
export interface SoloMode {
  /**
   * Builds the demo of a call: a register of its own, the facades over it and its simulated cashier.
   * A demo that cannot be built is `unavailable`, and then nothing of it is left: no basket, timer or
   * subscription, also when this throws.
   *
   * The bill is open and empty when this returns, and the demo's facades follow it from then on. So
   * the first facts can be given at once: nothing is on the bill, and the total is zero. Nothing is
   * scanned by itself. Each `scanNext` puts one item of the simulated cashier's list on the bill, as
   * a register write like any other: it settles after the signal has returned and waits for no timer,
   * the listeners hear it as a change of the bill, and it is one of the bill's latest changes.
   */
  start(call: CallHandle): Result<SoloDemo, 'unavailable'>;
}

/**
 * The basket one call may hear about, as the composition root gives it to that call's query and
 * draft facades. Read only.
 */
export interface CallBasketSource {
  /** The basket generation the call is linked to now, or its solo basket; null when it has none. */
  scope(): BasketScope | null;
  /** Hears every change of scope: a link that went live or ended, or a solo basket that started. */
  onScope(listener: (scope: BasketScope | null) => void): Unsubscribe;
  /**
   * The basket of a generation the register still holds, the last event sequence it includes and
   * the health of its source; null when it holds none.
   */
  snapshot(scope: BasketScope): Snapshot | null;
  /** Every numbered event of one basket generation, in order. */
  events(scope: BasketScope, listener: (event: Event) => void): Unsubscribe;
}

export interface QueryFacadeDeps {
  readonly catalog: Catalog;
  readonly source: CallBasketSource;
}

/** Builds the query facade of one call. */
export type CreateQueryFacade = (deps: QueryFacadeDeps) => QueryFacade;

export interface DraftFacadeDeps {
  readonly catalog: Catalog;
  readonly source: CallBasketSource;
  /** The call's view of its basket: no draft is made from a view that cannot give facts. */
  readonly query: Pick<QueryFacade, 'view'>;
  readonly requests: DraftService;
  /** Puts off a discard that the request book cannot take yet. */
  readonly scheduler: Scheduler;
}

/** Builds the draft facade of one call. */
export type CreateDraftFacade = (deps: DraftFacadeDeps) => DraftFacade;
