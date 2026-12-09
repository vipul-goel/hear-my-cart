/**
 * Pairing: codes, expiry, attempts, reservation and dual confirmation between calls and lanes.
 *
 * One book holds every lane's pairing and every call's pairing, so codes are unique across lanes.
 *
 * Rules the implementation keeps:
 * - A code is six digits drawn from `ctx.random`, unique among open codes of every lane (issued,
 *   reserved or confirmed), valid `PAIRING_CODE_VALIDITY_MS`, and used at most once. Issuing a
 *   code mints a pairing offer ID that names it, its timers and the later cashier offer.
 * - `issueCode` is accepted only when the lane is idle or void. Its checks come in this order:
 *   `unknownLane`; `staleGeneration` for the action's generation; `basketClosed` on a generation
 *   End closed; the request book's check, which must name the lane's current basket ID and
 *   generation (`staleGeneration` otherwise, also when it is missing or malformed); `callLinked`;
 *   the check's `settlingRequest`, which must be null (`requestSettling` for any other value,
 *   absent included); then `codeOpen`. A refusal changes nothing. Codes are never issued
 *   automatically: after any void the cashier must ask again.
 * - The server takes that check (`checkCodeIssue`) in the same serial step that reduces the Issue
 *   code, after every action already given to that request book, and never reuses a check.
 * - So no code is issued on a generation while no call is linked to it and its request book's open
 *   request is APPROVED_PENDING or UNCERTAIN, until that request settles or Reset starts a new
 *   generation. Such a request has outlived its call, because a request comes from a linked call
 *   and on a current generation End has not closed only a hang-up ends a link. The refusal itself
 *   does not depend on the order in which the hang-up reached the request book and pairing: it is
 *   decided only when no call is linked, from a check taken in the same serial step, and that check
 *   names such a request whether or not the book heard the hang-up.
 * - While an approved request of a call that hung up is open, no later call is linked to its
 *   generation, so nothing said about it (the lane's `closeBlocked`, the commands module's
 *   `reviewWithdrawn`) reaches a later call, provided the request book's `terminate` (`callEnded`)
 *   is performed before pairing's `callEnded`, as `effects.ts` requires. For a request already
 *   approved when pairing frees the lane, the order does not matter: no code was open while its
 *   call was linked, and the check names the request until it settles, so no code is issued there
 *   while it is open. The order matters only for a request not yet approved then: a call linked
 *   later hears nothing about it only because that `terminate` has already expired it, so it can no
 *   longer be approved. Neither `approve` nor `cashierAccept` reads the other book, so if pairing
 *   freed the lane first, a code could be issued while the request was still unapproved, and the
 *   call it links could hear about the request once the cashier approved it.
 * - `enterCode` checks a full six-digit code. A code that matches an issued, unexpired code of a
 *   lane's current generation reserves it for that call, and only that call. Every other code
 *   (wrong, expired, consumed, void, reserved by another call, from an old generation) is the
 *   same refusal, `codeNotAccepted`, with no hint of why: a failure reveals nothing. Each such
 *   failure uses one of the call's `MAX_PAIRING_ATTEMPTS`; after the last one the call's pairing
 *   is over and every later entry is `attemptsExhausted`.
 * - A failed attempt is a code entry that reserves nothing, whatever its form, including one that
 *   is not six digits. Pressing 2 at the store and lane readback (`shopperReject`) is not an
 *   attempt. An entry from a call that already holds a reservation, a confirmation or a link is
 *   `callBusy`, checks no code and uses no attempt. A call whose entries fail holds no code, so no
 *   lane's code is ever voided for `attemptsExhausted`.
 * - A code has expired once `ctx.now` reaches its `codeExpiresAt`, and the acceptance window has
 *   closed once `ctx.now` reaches `offerExpiresAt`, even before the deadline is delivered.
 * - An action on a lane past such a limit, or on the lane a call holds, first voids the code as
 *   the deadline would, so a late `cashierAccept` links nothing and is `staleOffer`; a code entry
 *   never voids. A refused step that records an attempt or such a void returns its new book.
 * - After a reservation the call hears the store and lane read back. `shopperConfirm` moves the
 *   lane to confirmed, shows the cashier the offer, cancels the code-validity timer and starts the
 *   acceptance window (configurable, `PairingConfig`). `shopperReject` voids the code
 *   (`shopperRejected`). Nothing about the basket is disclosed before the cashier accepts.
 * - `cashierAccept` with the current offer ID and generation links the call and the lane in the
 *   same step (a `link` effect and `pairingLinked`); `cashierReject` voids the code
 *   (`cashierRejected`). The acceptance deadline voids it (`notAccepted`); the code-validity
 *   deadline voids an issued or reserved code (`expired`). After the shopper confirmed, any void,
 *   and End's withdrawal of the code, tells the call `pairingNotCompleted`, except a void that
 *   comes from that call hanging up.
 * - `callEnded` while the call holds a reservation or confirmation voids the code (`abandoned`);
 *   for a linked call it removes the link and returns the lane to idle. The ended call is
 *   forgotten and told nothing. For a linked call the server first gives the request book its
 *   `terminate` (`callEnded`), in the hang-up order `effects.ts` gives.
 * - `basketClosed` reports that End closed the lane's current basket generation, from READY or
 *   from SCANNING. It must name the lane's current basket ID and generation (`staleGeneration`
 *   otherwise, changing nothing); a generation already closed is ignored. After voiding a code
 *   past its limit as above, it removes a linked call's link without announcing anything, because
 *   the lane's End step has already told that call (`checkoutCompleted`, or `laneEnded` with
 *   `laneCancelled`). It withdraws an open code: the code's timer stops, the call holding it is
 *   freed, and a call that had confirmed is told `pairingNotCompleted`. A freed or unlinked call
 *   is unpaired with its failed attempts kept, so it can enter another lane's code. The lane
 *   stays on its generation, idle with `basketClosed` set, until `laneReset` replaces it.
 * - `laneReset` names the generation Reset started: one naming the lane's current basket ID and
 *   generation is a repeat and is ignored, leaving a linked call linked, and any other naming no
 *   later generation is `staleGeneration`. It voids everything bound to the old generation
 *   (`laneReset`), removes a linked call's link without announcing anything, and starts the new
 *   generation idle and open for codes. The lane's Reset step is the one announcement: it tells
 *   the old generation's call `laneEnded` with `laneReset`, or, after End, nothing, since that
 *   call already heard how the basket ended and End removed its link. `laneClosed` (the lane's
 *   session ended, which no lane step reports) voids the same way, tells a linked call
 *   `laneEnded` with `sessionEnded`, and forgets the lane.
 * - Order, as `effects.ts` gives it: for End or Reset the server first performs the lane step's
 *   effects; then, for End from SCANNING or Reset, the request book's `terminate` and its effects;
 *   then it gives pairing `basketClosed` naming the generation End closed, or `laneReset` naming
 *   the generation Reset started, and performs its effects. The server reduces and performs these
 *   steps as one serial step: no other action for that lane, its request books or pairing runs
 *   between them. So the lane's words, and the request book's word on a request that End or Reset
 *   expired, reach the call while it is still linked, and only then does its link end.
 * - A cashier action or deadline naming another generation or offer ID is refused or ignored and
 *   changes nothing. A lane's code appears only in `pairingScreen` effects for that lane, never in
 *   an event, an announcement or a refusal.
 * - Every status change of a lane publishes `pairingChanged` on its basket generation and updates
 *   its `pairingScreen`. End on an idle lane changes no status, so it publishes nothing. Rate
 *   limits are the server's, not this module's.
 */
import type {
  BasketId,
  CallHandle,
  CallPairingState,
  EpochMs,
  Generation,
  LaneLabel,
  LanePairingStatus,
  PairingCode,
  PairingOfferId,
  PairingVoidReason,
} from '@hear-my-cart/contracts';
import type { BasketScope, DomainContext, PairingTimer, Step } from '../effects.js';
import type { CodeIssueCheck } from '../requests/api.js';

/** How long an issued code can be used. */
export const PAIRING_CODE_VALIDITY_MS = 90_000;
/** How many failed code entries a call gets. */
export const MAX_PAIRING_ATTEMPTS = 3;
/** The number of digits in a code. */
export const PAIRING_CODE_DIGITS = 6;

/** Configurable pairing intervals, from the server configuration. */
export interface PairingConfig {
  /** How long the cashier has to accept a confirmed caller. 30 000 by default. */
  readonly acceptanceWindowMs: number;
}

/** One lane's pairing for its current basket generation. */
export interface LanePairing extends BasketScope {
  readonly lane: LaneLabel;
  readonly status: LanePairingStatus;
  /** The open code; null unless issued, reserved or confirmed. */
  readonly code: PairingCode | null;
  readonly codeExpiresAt: EpochMs | null;
  /** Names the current code, its timers and the cashier offer; null when no code was issued. */
  readonly offerId: PairingOfferId | null;
  /** When the cashier's acceptance window closes; set only while confirmed. */
  readonly offerExpiresAt: EpochMs | null;
  /** The call holding the reservation, the confirmation or the link. */
  readonly call: CallHandle | null;
  readonly voidReason: PairingVoidReason | null;
  /**
   * True once End closed this generation's basket. The record is then idle with nothing live and
   * takes no code until `laneReset` replaces it. False in every other record.
   */
  readonly basketClosed: boolean;
}

/** One call's pairing. A call that is not in the book is unpaired with no attempts used. */
export interface CallPairing {
  readonly callHandle: CallHandle;
  /** `solo` is never used here; solo calls do not pair. */
  readonly state: Exclude<CallPairingState, 'solo'>;
  /** The lane the call has reserved, confirmed or linked; null when unpaired. */
  readonly lane: LaneLabel | null;
  readonly failedAttempts: number;
}

export interface PairingBook {
  readonly lanes: ReadonlyMap<LaneLabel, LanePairing>;
  readonly calls: ReadonlyMap<CallHandle, CallPairing>;
}

export type PairingAction =
  /** A lane's first generation started. */
  | {
      readonly type: 'laneOpened';
      readonly lane: LaneLabel;
      readonly basketId: BasketId;
      readonly generation: Generation;
    }
  /** Reset: the lane moved to a new basket generation. Names the generation Reset started. */
  | {
      readonly type: 'laneReset';
      readonly lane: LaneLabel;
      readonly basketId: BasketId;
      readonly generation: Generation;
    }
  /**
   * End closed the lane's current basket generation, from READY or from SCANNING. Names the
   * generation End closed.
   */
  | {
      readonly type: 'basketClosed';
      readonly lane: LaneLabel;
      readonly basketId: BasketId;
      readonly generation: Generation;
    }
  /** The lane's session ended. */
  | { readonly type: 'laneClosed'; readonly lane: LaneLabel }
  /**
   * The cashier's Issue code. `requests` is `checkCodeIssue` of the request book of the lane's
   * current basket generation, taken in the same serial step that reduces this action, after every
   * action already given to that book. A check is never reused.
   */
  | {
      readonly type: 'issueCode';
      readonly lane: LaneLabel;
      readonly generation: Generation;
      readonly requests: CodeIssueCheck;
    }
  /** A full code entered on a call's keypad, exactly as typed. */
  | { readonly type: 'enterCode'; readonly callHandle: CallHandle; readonly code: string }
  | { readonly type: 'shopperConfirm'; readonly callHandle: CallHandle }
  | { readonly type: 'shopperReject'; readonly callHandle: CallHandle }
  | {
      readonly type: 'cashierAccept';
      readonly lane: LaneLabel;
      readonly generation: Generation;
      readonly offerId: PairingOfferId;
    }
  | {
      readonly type: 'cashierReject';
      readonly lane: LaneLabel;
      readonly generation: Generation;
      readonly offerId: PairingOfferId;
    }
  | { readonly type: 'deadline'; readonly timer: PairingTimer }
  | { readonly type: 'callEnded'; readonly callHandle: CallHandle };

export type PairingActionType = PairingAction['type'];

export const PAIRING_REFUSALS = [
  'unknownLane',
  'staleGeneration',
  'basketClosed',
  'requestSettling',
  'codeOpen',
  'callLinked',
  'codeNotAccepted',
  'attemptsExhausted',
  'callBusy',
  'notReserved',
  'notConfirmed',
  'staleOffer',
] as const;
/**
 * Why a pairing action was refused. A code entry whose code is checked and fails is always
 * `codeNotAccepted`; `attemptsExhausted` and `callBusy` depend only on the call's own record and
 * check no code. `basketClosed` refuses a code on a generation that End closed, and
 * `requestSettling` one on a generation that no call is linked to while its request book's open
 * request is APPROVED_PENDING or UNCERTAIN.
 */
export type PairingRefusal = (typeof PAIRING_REFUSALS)[number];

export type CreatePairingBook = () => PairingBook;

export type ReducePairing = (
  book: PairingBook,
  action: PairingAction,
  config: PairingConfig,
  ctx: DomainContext,
) => Step<PairingBook, PairingRefusal>;

/** A call's pairing, or the unpaired state with no attempts used. */
export type CallPairingOf = (book: PairingBook, callHandle: CallHandle) => CallPairing;
