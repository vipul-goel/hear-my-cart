/**
 * Reconciliation: the only judge of whether an open request is VERIFIED, STALE or FAILED.
 *
 * `reconcile` reads one open request, the committed basket of the request's generation and the
 * ledger record of the request's command, and returns a verdict. The requests reducer applies a
 * verdict with its `settle` action and refuses any verdict its own checks cannot confirm. The
 * server calls `reconcile` after every committed basket change of that generation, when the
 * request turns UNCERTAIN, and for its command's result inside the executor's `onRecorded` hook,
 * so that the snapshot is exactly the basket the write left.
 *
 * The server also calls `reconcile` when the source of the request's basket turns `live` again:
 * nothing else would look at a request again after a `sourceStale` verdict.
 *
 * Rules the implementation keeps:
 * - Evidence first. The verdict is `pending` unless the request is open, the snapshot is the
 *   request's basket and generation, and the source is `live`: the `sourceHealth` given with the
 *   snapshot and the snapshot's own `sourceHealth` must both say `live`, or the reason is
 *   `sourceStale`. The bound line is the line with the request's original line ID; a re-added line
 *   is a different line and never counts. Because the source is checked before the ledger record
 *   is read, a rejection for any reason other than a line change gives `failed` only once the
 *   source is live again: while the source is stale the verdict is `pending` with reason
 *   `sourceStale`, so an APPROVED_PENDING request may turn UNCERTAIN at its 10-second deadline
 *   first.
 * - The source health is an input because the basket module's baskets always say `live`: that
 *   module knows nothing of heartbeats, so nobody takes the source health from such a basket
 *   alone. The server passes the lane's source-health state (`SourceHealthState.health`) at the
 *   time of the call; a solo source is always live. A kept basket of a closed generation no longer
 *   changes, because every later write to that generation is refused (`staleGeneration` or
 *   `basketClosed`), so the current state applies to it too: once the source is live again, what
 *   the kept basket shows counts by the rules below, whatever the source's health when the
 *   generation closed.
 * - The basket's state is not read: a CLOSED basket of the request's generation settles the request
 *   as any other basket of that generation does. The server therefore keeps the last basket of a
 *   generation, so that an approved request can still be reconciled after its lane closes or is
 *   reset.
 * - What a request asks for is `meetsRequest` from the requests module; this module never
 *   restates it. A price review is never met by a line change: a price change alone never proves
 *   the cashier reviewed the question.
 * - Before approval (QUEUED, DELIVERED, DISCUSS): bound line at the expected version: `pending`.
 *   Changed and meeting the request: `verified` with origin MANUAL. Changed in any other way:
 *   `stale`. A removal whose line the cashier removed by hand is met.
 * - After approval (APPROVED_PENDING, UNCERTAIN), by the ledger record:
 *   - none yet: `pending`;
 *   - `applied`: `pending` while the snapshot's revision is below the applied revision; then
 *     `verified` with origin COMMAND when the bound line meets the request, else `stale`;
 *   - `rejected` because the line changed (see `classifyRejection`): `verified` with origin MANUAL
 *     when the bound line meets the request, else `stale`;
 *   - `rejected` for any other reason: `failed` with the classified reason;
 *   - `unknown`: `pending` while APPROVED_PENDING (the 10-second deadline makes it UNCERTAIN);
 *     while UNCERTAIN, `verified` with origin COMMAND when the bound line meets the request, and
 *     otherwise `pending`. UNCERTAIN is left only by a settlement from the evidence above:
 *     VERIFIED, with the origin given above; STALE when the write applied, or was rejected
 *     because the line changed, and the bound line does not meet the request; or FAILED for any
 *     other definitive rejection.
 * - Origin MANUAL is claimed only with evidence of the cashier's hand: a change before approval,
 *   or the approved command rejected because the line changed.
 * - `observed` is always the bound line as the snapshot shows it, with the snapshot's revision.
 * - Pure: no retries, no writes, no clock. A possibly applied write is never sent again.
 * - The evidence checks run in the order above, and the first that fails names the reason:
 *   `notOpen`, `otherBasket`, `sourceStale`, then `lineMissing`. Before approval the ledger record
 *   is not read.
 * - A settlement is returned only when the requests reducer's `settle` accepts it for the same
 *   entry: `verified` and `stale` need the bound line at a later version than the request expects.
 *   Where a rule above would settle without that (a snapshot older than the request, or a ledger
 *   record that says the write applied or the line changed while the snapshot shows the bound line
 *   at or below its expected version), the verdict is `pending` with reason `snapshotBehind`. An
 *   older snapshot can show the requested value from before the request; it never verifies it.
 */
import type {
  Basket,
  FailedReason,
  RequestObservedLine,
  SourceHealth,
  VerifiedOrigin,
} from '@hear-my-cart/contracts';
import type { LedgerRecord } from '../executor/api.js';
import type { RequestEntry } from '../requests/api.js';

/** Why there is no verdict yet. */
export type PendingReason =
  /** The request is not open. */
  | 'notOpen'
  /** The snapshot belongs to another basket or generation. */
  | 'otherBasket'
  /** The source is stale, by the given `sourceHealth` or the snapshot's own, so it is not fresh. */
  | 'sourceStale'
  /** The bound line is not in the snapshot. */
  | 'lineMissing'
  /** Before approval, the bound line is still at its expected version. */
  | 'unchanged'
  /** The approved command has no recorded result yet. */
  | 'awaitingResult'
  /**
   * The snapshot is older than the revision the applied write produced, or it does not show the
   * bound line at a later version than expected where a settlement needs one.
   */
  | 'snapshotBehind'
  /** The command's outcome is unknown and the snapshot does not settle it. */
  | 'unconfirmed';

/** A verdict that settles the request. */
export type Settlement =
  | {
      readonly verdict: 'verified';
      readonly origin: VerifiedOrigin;
      readonly observed: RequestObservedLine;
    }
  | { readonly verdict: 'stale'; readonly observed: RequestObservedLine }
  | { readonly verdict: 'failed'; readonly reason: FailedReason };

export type Verdict = { readonly verdict: 'pending'; readonly reason: PendingReason } | Settlement;

export interface ReconcileInput {
  /** The request with the line and card facts captured when it was submitted. */
  readonly entry: RequestEntry;
  /** The committed basket of the request's generation, as fresh as the caller has it. */
  readonly snapshot: Basket;
  /** The ledger record of the request's command; null before approval or before any result. */
  readonly command: LedgerRecord | null;
  /**
   * The health of the basket's register source at the time of the call, from the lane's
   * source-health state (`SourceHealthState.health`); a solo source is always live. Anything but
   * `live`, here or on the snapshot, gives `sourceStale`. For a kept basket of a closed generation
   * it is the current state as well, because that basket no longer changes.
   */
  readonly sourceHealth: SourceHealth;
}

export type Reconcile = (input: ReconcileInput) => Verdict;
