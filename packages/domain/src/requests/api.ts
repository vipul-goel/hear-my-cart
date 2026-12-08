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
 *   is discarded by its deadline, by `discardDraft` (2, pause, target changed) and by
 *   `terminate`. Speech alone never discards a draft; the gate owns the readback state and the
 *   book's copy stays `reading`. A draft has expired once `ctx.now` reaches its `expiresAt`, even
 *   before its deadline is delivered: a submit at or after that time is `draftExpired`.
 * - Submit (the consent gate accepted a fresh 1): only the stored draft, before it expires, with
 *   the target line still at the draft's line ID and version (`targetChanged` otherwise) and no
 *   request open. It creates the request QUEUED at `FIRST_REQUEST_VERSION`, mints its ID, emits
 *   the new card, publishes `requestChanged`, announces it, and starts the receipt-notice and
 *   pre-approval-expiry timers.
 * - Transitions are exactly those of the lifecycle table: receipt QUEUED to DELIVERED; Check with
 *   shopper, approve, decline, withdraw and close review from QUEUED, DELIVERED or DISCUSS;
 *   deadlines; settlement; terminate. Every other pair of state and action is refused or ignored,
 *   never applied. A terminal request is never changed again: a late receipt, deadline or verdict
 *   for it is ignored.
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
 * - Close review: price and discount reviews only, giving REVIEWED_NO_CHANGE.
 * - Deadlines (constants, never configuration): receipt notice 5 s after QUEUED, announced only
 *   if still QUEUED; pre-approval expiry 120 s after QUEUED, not reset by DISCUSS, giving EXPIRED
 *   (timeout); approved notice 2 s after approval, announced only if still APPROVED_PENDING;
 *   uncertain 10 s after approval, APPROVED_PENDING to UNCERTAIN. Leaving a state cancels its
 *   timers. A deadline for a state already left is ignored.
 * - Settle applies a reconcile verdict. Before approval it accepts `verified` with origin MANUAL
 *   and `stale`. After approval (APPROVED_PENDING, UNCERTAIN) it accepts `verified` with either
 *   origin, `stale` and `failed`. A `verified` verdict needs an observed line at a later version
 *   than expected that meets the request (`meetsRequest`); a `stale` one an observed line at a
 *   later version that does not meet the request (`meetsRequest`). Anything else is `unproven`.
 * - Terminate (call ended, lane reset, lane cancelled): discards the draft; a request without a
 *   cashier approval becomes EXPIRED with that reason; an approved one stays open for
 *   reconciliation and is never expired.
 * - Every status change emits a card update and publishes `requestChanged` with the previous
 *   status. Every status change also queues a `requestStatus` announcement to the basket's call,
 *   except the change to APPROVED_PENDING, which is spoken only by the 2-second notice.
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
