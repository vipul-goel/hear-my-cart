/**
 * Request lifecycle: drafts, submitted requests, cashier decisions, deadlines and settlement for
 * one basket generation.
 *
 * Rules the implementation keeps:
 * - One book per basket generation. At most one draft and at most one open request (QUEUED,
 *   DELIVERED, DISCUSS, APPROVED_PENDING, UNCERTAIN). Closed requests stay in `closed`.
 * - Every request the reducer produces passes `RequestSchema`; every card passes
 *   `RequestCardSchema`; every event draft passes the contracts event schemas once numbered.
 * - Six kinds of request, bound to one of three things. The four line kinds (quantity, removal,
 *   price review, discount review) and a topic about an item on the bill are bound to a line. An
 *   addition is bound to an item of the store that has no active line. A topic alone is bound to
 *   nothing on the bill. All six share one lifecycle: one open request, the same statuses,
 *   receipt, deadlines, withdrawal, expiry and card. `draft`, `submit` and `approve` take what
 *   the register shows of the target now: the line; the item's active line (or null) with the
 *   basket revision; or nothing.
 * - Draft: refused while a request is open (`requestOpen`) and on a CLOSED basket
 *   (`basketClosed`), whatever its kind. A new draft replaces the previous one. A draft lives
 *   `DRAFT_EXPIRY_MS` and is discarded by its deadline, by `discardDraft` (2, pause, target
 *   changed, the end of the call's link) and by `terminate`. Speech alone never discards a draft;
 *   the gate owns the readback state and the book's copy stays `reading`. A draft has expired
 *   once `ctx.now` reaches its `expiresAt`, even before its deadline is delivered: a submit at or
 *   after that time is `draftExpired`.
 *   - Bound to a line: refused on a tombstone (`lineNotActive`), for a quantity outside 0 to 99
 *     (`quantityOutOfRange`) and for the quantity the line already has (`noChange`: no draft, no
 *     card). An absolute quantity of zero is a removal. A topic about a line names one of
 *     `LINE_TOPICS` (`notAllowed` otherwise).
 *   - An addition: refused when the catalog does not list the item (`unknownItem`), when the
 *     item has an active line (`itemOnBill`: more of an item on the bill is a quantity request
 *     for its line), and for a quantity outside 1 to 99 (`quantityOutOfRange`).
 *   - A topic alone names one of `REQUEST_TOPICS` (`notAllowed` otherwise).
 * - Submit (the consent gate accepted a fresh 1): only the stored draft, before it expires, with
 *   no request open and the target as the draft was read back from (`targetChanged` otherwise):
 *   the line still at the draft's line ID and version; the item of an addition still without an
 *   active line; for a topic alone, no target. It creates the request QUEUED at
 *   `FIRST_REQUEST_VERSION`, mints its ID, emits the new card, publishes `requestChanged`,
 *   announces it, and starts the receipt-notice and pre-approval-expiry timers. An addition
 *   records the basket revision it was sent at.
 * - Transitions are exactly those of the lifecycle table: receipt QUEUED to DELIVERED; Check with
 *   shopper, approve, decline, withdraw and close review from QUEUED, DELIVERED or DISCUSS;
 *   deadlines; settlement; terminate. Every other pair of state and action changes no status: it
 *   is refused or ignored, except that the end of the call while the request is APPROVED_PENDING
 *   or UNCERTAIN is recorded (see Terminate). A terminal request is never changed again: a late
 *   receipt, deadline or verdict for it is ignored.
 * - The version rises by one on every status change and only then. Cashier decisions and
 *   withdrawal carry the version they were made against; any other version is `staleVersion`.
 *   Serial order decides between a withdrawal and an approval: the first to reach the reducer wins
 *   and the second is refused.
 * - A second receipt, and Check with shopper while already in DISCUSS, are ignored. A receipt
 *   changes only a QUEUED request: in any other state it is ignored and never moves a request back
 *   to DELIVERED.
 * - Approve: refused for a price review, for a discount review without an offer and for a topic
 *   (`notAllowed`), and when the bound line is no longer at the expected version or the item of
 *   an addition has an active line (`lineChanged`; the server then reconciles). It mints the
 *   command ID, emits exactly one bound command (`SetQuantity` to the absolute target, zero for a
 *   removal; `ApplyRiceOffer`; or `AddItem` with the item and the quantity asked for), cancels
 *   the pre-approval timers and starts the approved-notice and uncertain timers. Nothing else
 *   emits a command, and a topic never does.
 * - Close review: price and discount reviews, and topics, giving REVIEWED_NO_CHANGE; for a topic
 *   it is the cashier's "done". An addition is approved or declined, never closed this way
 *   (`notAllowed`). Closing rests on the version check alone: it reads no line and records no
 *   observed line. The check that nothing changed on the bill is made when the outcome is spoken
 *   (docs/TRD.md section 6.6, and EC-APPR-17 in docs/EDGE_CASES.md).
 * - Deadlines (constants, never configuration): receipt notice 5 s after QUEUED, announced only
 *   if still QUEUED; pre-approval expiry 120 s after QUEUED, not reset by DISCUSS, giving EXPIRED
 *   (timeout); approved notice 2 s after approval, announced only if still APPROVED_PENDING and
 *   the request's call has not ended; uncertain 10 s after approval, APPROVED_PENDING to
 *   UNCERTAIN. Leaving a state cancels its timers. A deadline for a state already left is ignored.
 * - Settle applies a reconcile verdict. Before approval it accepts `verified` with origin MANUAL
 *   and `stale`. After approval (APPROVED_PENDING, UNCERTAIN) it accepts `verified` with either
 *   origin, `stale` and `failed`. A `verified` verdict needs an observed line at a later version
 *   than expected that meets the request (`meetsRequest`); a `stale` one an observed line at a
 *   later version that does not meet the request (`meetsRequest`). Anything else is `unproven`.
 *   - An addition is settled by what a snapshot later than the revision it was sent at shows of
 *     its item. `verified` needs an active line of the item with exactly the quantity asked for
 *     (`meetsAddition`). `stale` needs an active line with another quantity, or, after approval
 *     only, no active line. Anything else is `unproven`.
 *   - A topic is never settled: every verdict for it is `unproven`, so it is never VERIFIED,
 *     STALE or FAILED, whatever the bill shows.
 * - Terminate (call ended, lane reset, lane cancelled): discards the draft; a request without a
 *   cashier approval becomes EXPIRED with that reason; an APPROVED_PENDING or UNCERTAIN request
 *   stays open for reconciliation and is never expired. Its deadlines, status changes, card
 *   updates and `requestChanged` events go on as before.
 *   - Call ended: when a linked call hangs up, the server gives this book `terminate`
 *     (`callEnded`) before it gives pairing `callEnded` (the order in `effects.ts`). The step adds
 *     the ID of an open APPROVED_PENDING or UNCERTAIN request to `callEnded`, once, and from then
 *     on this book announces nothing more about that request.
 *   - Lane reset or cancelled: an APPROVED_PENDING or UNCERTAIN request stays open and the step
 *     says nothing about it. The server gives this book that `terminate` in the same serial step
 *     as the lane's End or Reset, after the lane step's effects and before pairing's. A request
 *     without a cashier approval becomes EXPIRED with that reason, and its `requestStatus`, queued
 *     for the basket, reaches the call the lane's `laneEnded` was queued for, after it. That
 *     `laneEnded`, queued for the call linked when the lane step's effects are performed, is the
 *     one announcement of that end: its words must also tell the shopper that a request still
 *     APPROVED_PENDING or UNCERTAIN is unresolved. That request is the one this book's
 *     `checkCodeIssue` names as `settlingRequest`, read in the same serial step (F08 in
 *     docs/FEATURES.md, and the Sessions row of docs/TRD.md section 14).
 *   - End from READY gives this book no `terminate`: the lane refuses it while a request is open,
 *     so none is open then. A submit of a draft left in the book is refused on the CLOSED basket
 *     (`basketClosed`), and the draft ends at its own deadline at the latest: when the call's link
 *     ends, the server asks on its scheduler's next turn to discard that call's own draft
 *     (`discardDraft`, `cancelled`), which can be refused.
 * - This book announces nothing about a request in `callEnded`. With the hang-up order in
 *   `effects.ts`, the server gives this book `terminate` (`callEnded`) before it gives pairing
 *   `callEnded`, so such a request was approved while its call was still linked, when the lane
 *   held no code, and once pairing frees the lane it issues no code there while the request is
 *   open (`requestSettling`, from `checkCodeIssue`). So while it is open no later call is linked
 *   to this generation, and neither the lane's `closeBlocked` nor the commands module's
 *   `reviewWithdrawn` reaches a later call about it. This holds only with that order: a request
 *   not yet approved at the hang-up was expired by that `terminate`, so it can no longer be
 *   approved. Neither `approve` nor pairing's `cashierAccept` reads the other book, so if pairing
 *   freed the lane first, a code could be issued while the request was still unapproved, and the
 *   call it links could hear about the request once the cashier approved it. Once the request
 *   settles, a call linked later is told only about requests sent on that call (EC-CALL-08 in
 *   docs/EDGE_CASES.md).
 * - Every status change emits a card update and publishes `requestChanged` with the previous
 *   status. Every status change also queues a `requestStatus` announcement to the basket's call,
 *   except the change to APPROVED_PENDING, which is spoken only by the 2-second notice, and any
 *   change of a request in `callEnded`.
 * - `checkCodeIssue` gives the book's basket ID and generation and, as `settlingRequest`, the open
 *   request while it is APPROVED_PENDING or UNCERTAIN, whether or not its call has ended; otherwise
 *   null, as in a new book such as a Reset's new generation. It is taken in the same serial step as
 *   the Issue code it goes with, after every action already given to this book, and is never
 *   reused.
 */
import type {
  AddItemCard,
  AddItemDraft,
  AddItemRequest,
  BasketState,
  DraftId,
  Line,
  LineDraft,
  LineRequest,
  LineRequestCard,
  LineTopic,
  LineTopicCard,
  LineTopicDraft,
  LineTopicRequest,
  PlainTopicCard,
  PlainTopicDraft,
  PlainTopicRequest,
  Quantity,
  RequestCard,
  RequestId,
  RequestObservedItem,
  RequestObservedLine,
  RequestTopic,
  Revision,
  SizeLabel,
  Sku,
  Variant,
  Version,
} from '@hear-my-cart/contracts';
import type { BasketScope, DomainContext, DraftTimer, RequestTimer, Step } from '../effects.js';
import type { Settlement } from '../reconcile/api.js';

/** How long a draft waits for consent. */
export const DRAFT_EXPIRY_MS = 45_000;
/** After QUEUED without a render receipt, the shopper hears that the acknowledgement is outstanding. */
export const RECEIPT_NOTICE_MS = 5_000;
/** After approval without a result, the shopper hears that the register is awaited. */
export const APPROVED_NOTICE_MS = 2_000;
/** After approval without a verified result, the request becomes UNCERTAIN. */
export const UNCERTAIN_AFTER_MS = 10_000;
/** After QUEUED without a cashier approval, the request expires. Check with shopper does not reset it. */
export const PRE_APPROVAL_EXPIRY_MS = 120_000;
/** The version of a newly submitted request. */
export const FIRST_REQUEST_VERSION = 1;

/** What the shopper asked of a line, before it is bound to a line version. */
export type Proposal =
  | { readonly kind: 'setQuantity'; readonly quantity: Quantity }
  | { readonly kind: 'remove' }
  | { readonly kind: 'priceReview' }
  | { readonly kind: 'discountReview' };

/** A topic for the cashier about an item that is on the bill. */
export interface LineTopicProposal {
  readonly kind: 'topic';
  readonly topic: LineTopic;
}

/** An item of the store to add, and how many: the quantity its new line is to show, 1 to 99. */
export interface AddItemProposal {
  readonly kind: 'addItem';
  readonly sku: Sku;
  readonly variant: Variant;
  readonly quantity: Quantity;
}

/** A topic for the cashier that names nothing on the bill. */
export interface PlainTopicProposal {
  readonly kind: 'topic';
  readonly topic: RequestTopic;
}

/** What a card shows that the line does not hold, taken from the catalog by the caller. */
export interface CardFacts {
  /** The item name as the register shows it. */
  readonly itemName: string;
  /**
   * The fixed offer a discount review could apply to this line, in paise, when the line is
   * eligible (positive quantity, no discount yet); otherwise null. Ignored for other kinds.
   */
  readonly offerDiscountPaise: number | null;
}

/** What the card of an addition shows of its item, taken from the catalog by the caller. */
export interface ItemFacts {
  /** The item name as the register shows it. */
  readonly itemName: string;
  readonly size: SizeLabel;
  /** The catalog's unit price, in paise. */
  readonly unitPricePaise: number;
}

/** What the register shows now of the item an addition names. */
export interface ItemNow {
  /** The item's active line (quantity above zero), or null when the bill has none. */
  readonly activeLine: Line | null;
  /** The revision of the basket this was read from. */
  readonly revision: Revision;
}

/** A draft of one of the four line kinds, with the line it was read back from. */
export interface LineDraftEntry {
  readonly draft: LineDraft;
  readonly line: Line;
  readonly facts: CardFacts;
}

/** A draft of a topic about a line, with the line it was read back from. */
export interface LineTopicDraftEntry {
  readonly draft: LineTopicDraft;
  readonly line: Line;
  readonly facts: CardFacts;
}

/** A draft of an addition, with what its card will show of the item. It has no line. */
export interface AddItemDraftEntry {
  readonly draft: AddItemDraft;
  readonly facts: ItemFacts;
}

/** A draft of a topic alone. It has no line and no item. */
export interface PlainTopicDraftEntry {
  readonly draft: PlainTopicDraft;
}

/** The draft with what it was read back from: one member per binding. */
export type DraftEntry =
  LineDraftEntry | LineTopicDraftEntry | AddItemDraftEntry | PlainTopicDraftEntry;

/** A request of one of the four line kinds with its bound line, as it was at submission. */
export interface LineRequestEntry {
  readonly request: LineRequest;
  readonly line: Line;
  readonly facts: CardFacts;
}

/** A topic about a line with that line, as it was at submission. */
export interface LineTopicEntry {
  readonly request: LineTopicRequest;
  readonly line: Line;
  readonly facts: CardFacts;
}

/** An addition with what its card shows of the item. It has no line. */
export interface AddItemEntry {
  readonly request: AddItemRequest;
  readonly facts: ItemFacts;
}

/** A topic alone. It has no line and no item. */
export interface PlainTopicEntry {
  readonly request: PlainTopicRequest;
}

/**
 * A submitted request with what it is bound to and its card facts: one member per binding. Only
 * the first two have a `line`; the guards of this module say which member an entry is.
 */
export type RequestEntry = LineRequestEntry | LineTopicEntry | AddItemEntry | PlainTopicEntry;

export interface RequestBook extends BasketScope {
  readonly draft: DraftEntry | null;
  readonly open: RequestEntry | null;
  /** Requests of this generation that reached a terminal state, oldest first. */
  readonly closed: readonly RequestEntry[];
  /**
   * Requests of this generation whose call ended while they were APPROVED_PENDING or UNCERTAIN,
   * oldest first. They are still reconciled, but this book announces nothing more about them; an ID
   * stays here after its request settles, and a new book starts with none. `checkCodeIssue` does
   * not read this record: it names any open APPROVED_PENDING or UNCERTAIN request.
   */
  readonly callEnded: readonly RequestId[];
}

/** Why a draft was discarded by the caller. Replacement, expiry and terminate are handled here. */
export type DraftDiscardReason = 'cancelled' | 'paused' | 'targetChanged';

/** Why every unapproved request and draft of the book ends. */
export type TerminateReason = 'callEnded' | 'laneReset' | 'laneCancelled';

/** Prepares a draft bound to a line, from the target line as the register shows it now. */
export interface LineDraftAction {
  readonly type: 'draft';
  readonly line: Line;
  readonly proposal: Proposal | LineTopicProposal;
  readonly facts: CardFacts;
  readonly basketState: BasketState;
}

/**
 * Prepares a draft of an addition. `item` is what the register shows of the item now; `facts` is
 * what the catalog says of it, or null when the catalog does not list it.
 */
export interface ItemDraftAction {
  readonly type: 'draft';
  readonly item: ItemNow;
  readonly proposal: AddItemProposal;
  readonly facts: ItemFacts | null;
  readonly basketState: BasketState;
}

/** Prepares a draft of a topic alone. Nothing of the bill is read for it. */
export interface TopicDraftAction {
  readonly type: 'draft';
  readonly proposal: PlainTopicProposal;
  readonly basketState: BasketState;
}

/** The consent gate accepted a fresh 1 for this draft. `line` is the target line now. */
export interface LineSubmitAction {
  readonly type: 'submit';
  readonly draftId: DraftId;
  readonly line: Line;
  readonly basketState: BasketState;
}

/** The consent gate accepted a fresh 1 for a draft of an addition. `item` is its item now. */
export interface ItemSubmitAction {
  readonly type: 'submit';
  readonly draftId: DraftId;
  readonly item: ItemNow;
  readonly basketState: BasketState;
}

/** The consent gate accepted a fresh 1 for a draft of a topic alone. */
export interface TopicSubmitAction {
  readonly type: 'submit';
  readonly draftId: DraftId;
  readonly basketState: BasketState;
}

/** The cashier approved the exact operation. `line` is the bound line now. */
export interface LineApproveAction {
  readonly type: 'approve';
  readonly requestId: RequestId;
  readonly expectedVersion: Version;
  readonly line: Line;
}

/** The cashier approved an addition. `item` is what the register shows of its item now. */
export interface ItemApproveAction {
  readonly type: 'approve';
  readonly requestId: RequestId;
  readonly expectedVersion: Version;
  readonly item: ItemNow;
}

/** An approval of a request that is bound to nothing on the bill. Always refused: `notAllowed`. */
export interface TopicApproveAction {
  readonly type: 'approve';
  readonly requestId: RequestId;
  readonly expectedVersion: Version;
}

/**
 * `draft`, `submit` and `approve` are each a union by what the request is bound to. The member
 * says what the register shows of that target now: `line`, `item`, or neither. A `submit` or
 * `approve` whose member does not fit the draft or request is refused (`targetChanged`,
 * `lineChanged`), so a caller that cannot read the target sends nothing.
 */
export type RequestAction =
  | LineDraftAction
  | ItemDraftAction
  | TopicDraftAction
  | {
      readonly type: 'discardDraft';
      readonly draftId: DraftId;
      readonly reason: DraftDiscardReason;
    }
  | LineSubmitAction
  | ItemSubmitAction
  | TopicSubmitAction
  /** The paired register rendered the card, or the simulated inbox accepted it. */
  | { readonly type: 'receipt'; readonly requestId: RequestId }
  | { readonly type: 'discuss'; readonly requestId: RequestId; readonly expectedVersion: Version }
  | LineApproveAction
  | ItemApproveAction
  | TopicApproveAction
  | { readonly type: 'decline'; readonly requestId: RequestId; readonly expectedVersion: Version }
  | {
      readonly type: 'closeReview';
      readonly requestId: RequestId;
      readonly expectedVersion: Version;
    }
  /** The shopper withdrew through the consent gate. */
  | { readonly type: 'withdraw'; readonly requestId: RequestId; readonly expectedVersion: Version }
  /** A reconcile verdict for the open request. */
  | { readonly type: 'settle'; readonly requestId: RequestId; readonly settlement: Settlement }
  | { readonly type: 'deadline'; readonly timer: RequestTimer | DraftTimer }
  | { readonly type: 'terminate'; readonly reason: TerminateReason };

export type RequestActionType = RequestAction['type'];

export const REQUEST_REFUSALS = [
  'requestOpen',
  'basketClosed',
  'lineNotActive',
  'itemOnBill',
  'unknownItem',
  'quantityOutOfRange',
  'noChange',
  'draftNotFound',
  'draftExpired',
  'targetChanged',
  'notFound',
  'staleVersion',
  'notAllowed',
  'lineChanged',
  'unproven',
  'wrongScope',
] as const;
/** Why a request action was refused. */
export type RequestRefusal = (typeof REQUEST_REFUSALS)[number];

/** An empty book for one basket generation. */
export type CreateRequestBook = (scope: BasketScope) => RequestBook;

export type ReduceRequests = (
  book: RequestBook,
  action: RequestAction,
  ctx: DomainContext,
) => Step<RequestBook, RequestRefusal>;

/**
 * The card for a request as it stands; the same card ID for its whole life. Each member of the
 * entry union has its own member of the card union.
 */
export interface CardFor {
  (entry: LineRequestEntry): LineRequestCard;
  (entry: AddItemEntry): AddItemCard;
  (entry: LineTopicEntry): LineTopicCard;
  (entry: PlainTopicEntry): PlainTopicCard;
  (entry: RequestEntry): RequestCard;
}

/**
 * True when the observed bound line satisfies what the request asks: the requested absolute
 * quantity; quantity zero for a removal; for a discount review, a positive quantity carrying
 * exactly the offer's discount. Never true for a price review, nor for a topic, which asks
 * nothing of the bill, nor for an addition, which no single observed line settles
 * (`MeetsAddition`).
 */
export type MeetsRequest = (entry: RequestEntry, observed: RequestObservedLine) => boolean;

/**
 * True when what a snapshot shows of an addition's item satisfies the request: an active line of
 * the item with exactly the quantity asked for, in a snapshot later than the revision the request
 * was sent at.
 */
export type MeetsAddition = (entry: AddItemEntry, observed: RequestObservedItem) => boolean;

/** The open request, or the latest closed one with this ID, or null. */
export type FindRequest = (book: RequestBook, requestId: RequestId) => RequestEntry | null;

/**
 * What the request book of one basket generation says about issuing a pairing code there.
 * `settlingRequest` is the open request while it is APPROVED_PENDING or UNCERTAIN, whether or not
 * its call has ended; otherwise null. Pairing refuses a code on that generation while it is set.
 * The check is taken in the same serial step as the Issue code it goes with and is never reused.
 */
export interface CodeIssueCheck extends BasketScope {
  readonly settlingRequest: RequestId | null;
}

/** The book's check for issuing a pairing code on its generation. */
export type CheckCodeIssue = (book: RequestBook) => CodeIssueCheck;
