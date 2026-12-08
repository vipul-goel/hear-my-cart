/**
 * Pairing: codes, expiry, attempts, reservation and dual confirmation between calls and lanes.
 *
 * One book holds every lane's pairing and every call's pairing, so codes are unique across lanes.
 *
 * Rules the implementation keeps:
 * - A code is six digits drawn from `ctx.random`, unique among open codes of every lane (issued,
 *   reserved or confirmed), valid `PAIRING_CODE_VALIDITY_MS`, and used at most once. Issuing a
 *   code mints a pairing offer ID that names it, its timers and the later cashier offer.
 * - `issueCode` is accepted only when the lane is idle or void. It is refused while a code is open
 *   (`codeOpen`) or a call is linked (`callLinked`). Codes are never issued automatically: after
 *   any void the cashier must ask again.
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
 *   deadline voids an issued or reserved code (`expired`). After the shopper confirmed, any void
 *   tells the call `pairingNotCompleted`, except a void that comes from that call hanging up.
 * - `callEnded` while the call holds a reservation or confirmation voids the code (`abandoned`);
 *   for a linked call it removes the link and returns the lane to idle. The ended call is
 *   forgotten and told nothing.
 * - `laneReset` voids everything bound to the old generation (`laneReset`), removes a linked
 *   call's link with `laneEnded`, and starts the new generation idle. `laneClosed` (the lane's
 *   session ended) does the same and forgets the lane.
 * - A cashier action or deadline naming another generation or offer ID is refused or ignored and
 *   changes nothing. A lane's code appears only in `pairingScreen` effects for that lane, never in
 *   an event, an announcement or a refusal.
 * - Every status change of a lane publishes `pairingChanged` on its basket generation and updates
 *   its `pairingScreen`. Rate limits are the server's, not this module's.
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
  /** Reset: the lane moved to a new basket generation. */
  | {
      readonly type: 'laneReset';
      readonly lane: LaneLabel;
      readonly basketId: BasketId;
      readonly generation: Generation;
    }
  /** The lane's session ended. */
  | { readonly type: 'laneClosed'; readonly lane: LaneLabel }
  | { readonly type: 'issueCode'; readonly lane: LaneLabel; readonly generation: Generation }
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
 * check no code.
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
