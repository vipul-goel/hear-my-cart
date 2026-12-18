/**
 * Request lifecycle: drafts, submitted requests, cashier decisions, deadlines and settlement for
 * one basket generation.
 *
 * Rules the implementation keeps:
 * - One book per basket generation. At most one draft and at most one open request (QUEUED,
 *   DELIVERED, DISCUSS, APPROVED_PENDING, UNCERTAIN). Closed requests stay in `closed`.
 * - Every request the reducer produces passes `RequestSchema`; every card passes
 *   `RequestCardSchema`; every event draft passes the contracts event schemas once numbered.
 * - Draft: refused while a request is open (`requestOpen`), on a CLOSED basket (`basketClosed`),
 *   on a tombstone (`lineNotActive`), for a quantity outside 0 to 99 (`quantityOutOfRange`) and
 *   for the quantity the line already has (`noChange`: no draft, no card). An absolute quantity of
 *   zero is a removal. A new draft replaces the previous one. A draft lives `DRAFT_EXPIRY_MS` and
 *   is discarded by its deadline, by `discardDraft` (2, pause, target changed, the end of the
 *   call's link) and by `terminate`. Speech alone never discards a draft; the gate owns the
 *   readback state and the book's copy stays `reading`. A draft has expired once `ctx.now` reaches
 *   its `expiresAt`, even before its deadline is delivered: a submit at or after that time is
 *   `draftExpired`.
 * - Submit (the consent gate accepted a fresh 1): only the stored draft, before it expires, with
 *   the target line still at the draft's line ID and version (`targetChanged` otherwise) and no
 *   request open. It creates the request QUEUED at `FIRST_REQUEST_VERSION`, mints its ID, emits
 *   the new card, publishes `requestChanged`, announces it, and starts the receipt-notice and
 *   pre-approval-expiry timers.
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
 * - Approve: refused for a price review and for a discount review without an offer
 *   (`notAllowed`), and when the bound line is no longer at the expected version
 *   (`lineChanged`; the server then reconciles). It mints the command ID, emits exactly one bound
 *   command (`SetQuantity` to the absolute target, zero for a removal, or `ApplyRiceOffer`),
 *   cancels the pre-approval timers and starts the approved-notice and uncertain timers.
 * - Close review: price and discount reviews only, giving REVIEWED_NO_CHANGE. Closing a review
 *   rests on the version check alone: it reads no line and records no observed line. The check
 *   that nothing changed on the bill is made when the outcome is spoken (docs/TRD.md section 6.6,
 *   and EC-APPR-17 in docs/EDGE_CASES.md).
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
  BasketState,
  Draft,
  DraftId,
  Line,
  Quantity,
  Request,
  RequestCard,
  RequestId,
  RequestObservedLine,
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

/** What the shopper asked for, before it is bound to a line version. */
export type Proposal =
  | { readonly kind: 'setQuantity'; readonly quantity: Quantity }
  | { readonly kind: 'remove' }
  | { readonly kind: 'priceReview' }
  | { readonly kind: 'discountReview' };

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

/** The draft with the line it was read back from. */
export interface DraftEntry {
  readonly draft: Draft;
  readonly line: Line;
  readonly facts: CardFacts;
}

/** A submitted request with the line it is bound to, as it was at submission, and its card facts. */
export interface RequestEntry {
  readonly request: Request;
  readonly line: Line;
  readonly facts: CardFacts;
}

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

export type RequestAction =
  /** Prepares a draft from the target line as the register shows it now. */
  | {
      readonly type: 'draft';
      readonly line: Line;
      readonly proposal: Proposal;
      readonly facts: CardFacts;
      readonly basketState: BasketState;
    }
  | {
      readonly type: 'discardDraft';
      readonly draftId: DraftId;
      readonly reason: DraftDiscardReason;
    }
  /** The consent gate accepted a fresh 1 for this draft. `line` is the target line now. */
  | {
      readonly type: 'submit';
      readonly draftId: DraftId;
      readonly line: Line;
      readonly basketState: BasketState;
    }
  /** The paired register rendered the card, or the simulated inbox accepted it. */
  | { readonly type: 'receipt'; readonly requestId: RequestId }
  | { readonly type: 'discuss'; readonly requestId: RequestId; readonly expectedVersion: Version }
  /** The cashier approved the exact operation. `line` is the bound line now. */
  | {
      readonly type: 'approve';
      readonly requestId: RequestId;
      readonly expectedVersion: Version;
      readonly line: Line;
    }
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

/** The card for a request as it stands; the same card ID for its whole life. */
export type CardFor = (entry: RequestEntry) => RequestCard;

/**
 * True when the observed bound line satisfies what the request asks: the requested absolute
 * quantity; quantity zero for a removal; for a discount review, a positive quantity carrying
 * exactly the offer's discount. Never true for a price review.
 */
export type MeetsRequest = (entry: RequestEntry, observed: RequestObservedLine) => boolean;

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
