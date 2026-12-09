/**
 * The request lifecycle table: for each open status, the lifecycle events that move a request out
 * of it and the status each one leads to.
 *
 * It is the table of docs/TRD.md section 6.5 together with the settlement rules of this module's
 * contract:
 * - From QUEUED only, a render receipt gives DELIVERED.
 * - From QUEUED, DELIVERED or DISCUSS: Check with shopper gives DISCUSS (already in DISCUSS that
 *   is no change, and the reducer ignores it), an approval APPROVED_PENDING, a decline DECLINED, a
 *   withdrawal WITHDRAWN, a review closed with no change REVIEWED_NO_CHANGE, a stale verdict
 *   STALE, a verified verdict with origin MANUAL VERIFIED, and the pre-approval expiry or the end
 *   of the call or lane EXPIRED.
 * - From APPROVED_PENDING or UNCERTAIN: a verified verdict of either origin gives VERIFIED, a
 *   failed verdict FAILED, and a stale verdict STALE. From either status a stale verdict has one
 *   of two causes: the ledger says the approved write applied, and a fresh snapshot at or after it
 *   shows the bound line changed to something that does not meet the request; or the approved
 *   write was definitively rejected because the line changed to something that does not meet the
 *   request, which is STALE because a line-changed rejection is never FAILED.
 * - From APPROVED_PENDING only, the uncertain deadline gives UNCERTAIN.
 *
 * A terminal status has no row: nothing moves a request out of it. An event missing from a row has
 * no transition, so the reducer refuses or ignores it and changes nothing, with one exception: the
 * end of the call while the request is APPROVED_PENDING or UNCERTAIN changes no status, but the
 * book records it and announces nothing more about that request. While that request stays open,
 * pairing issues no code on its generation (`requestSettling`, from `checkCodeIssue`). Since the
 * server gives this book the end of the call before it gives it to pairing (the order in
 * `effects.ts`), that request was approved while its call was linked, when the lane held no code,
 * so no later call is linked there to hear the lane's `closeBlocked` or the commands module's
 * `reviewWithdrawn` about it. Guards that do not depend on the status alone (the version a
 * decision was made against, the request kind, the bound line, the evidence behind a verdict) are
 * the reducer's.
 */
import {
  isOpenRequestStatus,
  type OpenRequestStatus,
  type RequestStatus,
} from '@hear-my-cart/contracts';

/** Everything that can move a request from one status to another. */
export const LIFECYCLE_EVENTS = [
  'receipt',
  'discuss',
  'approve',
  'decline',
  'withdraw',
  'closeReview',
  'verifiedManual',
  'verifiedCommand',
  'stale',
  'failed',
  'preApprovalExpiry',
  'uncertain',
  'terminate',
] as const;
export type LifecycleEvent = (typeof LIFECYCLE_EVENTS)[number];

/** The events that move a request out of one status, and where each leads. */
export type LifecycleRow = Readonly<Partial<Record<LifecycleEvent, RequestStatus>>>;

/** QUEUED, DELIVERED and DISCUSS: no cashier approval yet. */
const BEFORE_APPROVAL: LifecycleRow = Object.freeze({
  discuss: 'DISCUSS',
  approve: 'APPROVED_PENDING',
  decline: 'DECLINED',
  withdraw: 'WITHDRAWN',
  closeReview: 'REVIEWED_NO_CHANGE',
  verifiedManual: 'VERIFIED',
  stale: 'STALE',
  preApprovalExpiry: 'EXPIRED',
  terminate: 'EXPIRED',
});

/** APPROVED_PENDING and UNCERTAIN: left only by a verdict (and APPROVED_PENDING by its deadline). */
const AFTER_APPROVAL: LifecycleRow = Object.freeze({
  verifiedCommand: 'VERIFIED',
  verifiedManual: 'VERIFIED',
  stale: 'STALE',
  failed: 'FAILED',
});

export const LIFECYCLE: Readonly<Record<OpenRequestStatus, LifecycleRow>> = Object.freeze({
  QUEUED: Object.freeze({ receipt: 'DELIVERED', ...BEFORE_APPROVAL }),
  DELIVERED: BEFORE_APPROVAL,
  DISCUSS: BEFORE_APPROVAL,
  APPROVED_PENDING: Object.freeze({ ...AFTER_APPROVAL, uncertain: 'UNCERTAIN' }),
  UNCERTAIN: AFTER_APPROVAL,
});

/**
 * The status `event` moves a request in `status` to, or null when the table has no such edge. A
 * terminal status always gives null.
 */
export function nextStatus(status: RequestStatus, event: LifecycleEvent): RequestStatus | null {
  if (!isOpenRequestStatus(status)) return null;
  const row = LIFECYCLE[status];
  if (!Object.hasOwn(row, event)) return null;
  return row[event] ?? null;
}
