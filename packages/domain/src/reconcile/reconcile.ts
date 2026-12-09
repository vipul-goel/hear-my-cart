/**
 * Reconciliation of one open request against a committed basket and the ledger record of the
 * request's command. The rules are in `api.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - Freshness is the source health alone: anything other than `live`, in the given `sourceHealth`
 *   or on the snapshot, is `sourceStale`, a value that is missing or not a source health included.
 *   The basket's state is not read, so a READY or CLOSED basket of the request's generation settles
 *   the request as a SCANNING one does, and an approved write can be reconciled after its lane
 *   closes or is reset.
 * - The bound line is the first line with the request's line ID; a basket that passes its schema
 *   has at most one. No other line is read, so the same item scanned again after a removal, under a
 *   new line ID, never counts for or against the request.
 * - Every rule that would give `verified` or `stale` checks the bound line's version last: at or
 *   below the expected version it gives `snapshotBehind` instead. This covers an older snapshot
 *   before approval, an applied write or a line-changed rejection whose snapshot does not show the
 *   change yet, and, while UNCERTAIN, an unknown outcome whose snapshot meets the request only at an
 *   old version. An unknown outcome whose bound line does not meet the request is `unconfirmed` at
 *   any version. `failed` comes from the ledger record alone, once the evidence checks pass.
 * - Before approval, a bound line at exactly the expected version is `unchanged` whatever values it
 *   shows; one below it is `snapshotBehind`.
 * - A ledger record with an outcome other than the three, which the ledger never stores, is read as
 *   no result yet (`awaitingResult`), so it settles nothing. A rejection means only what
 *   `classifyRejection` says, whatever its value.
 * - Every verdict is a new frozen object, and the observed line is copied field by field from the
 *   snapshot, so a verdict shares nothing with its inputs.
 */
import {
  isOpenRequestStatus,
  type Basket,
  type Line,
  type LineId,
  type OpenRequestStatus,
  type RequestObservedLine,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';
import { classifyRejection } from '../commands/index.js';
import type { LedgerRecord } from '../executor/api.js';
import { meetsRequest, type RequestEntry } from '../requests/index.js';
import type { PendingReason, ReconcileInput, Verdict } from './api.js';

type ApprovedStatus = Extract<OpenRequestStatus, 'APPROVED_PENDING' | 'UNCERTAIN'>;

/** The bound line as the snapshot shows it, and what it says about the request. */
interface Evidence {
  readonly entry: RequestEntry;
  readonly observed: RequestObservedLine;
  /** The bound line is at a later version than the request expects. */
  readonly changed: boolean;
  /** The observed line satisfies the request, as `meetsRequest` says. */
  readonly meets: boolean;
}

function pending(reason: PendingReason): Verdict {
  const verdict: Verdict = { verdict: 'pending', reason };
  return Object.freeze(verdict);
}

function findBoundLine(snapshot: Basket, lineId: LineId): Line | null {
  for (const line of snapshot.lines) {
    if (line.lineId === lineId) return line;
  }
  return null;
}

/** The bound line with the snapshot's revision, as a new frozen record. */
function observe(snapshot: Basket, line: Line): RequestObservedLine {
  const observed: RequestObservedLine = {
    revision: snapshot.revision,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
  return Object.freeze(observed);
}

/**
 * Settles by the bound line: `verified` with `origin` when it meets the request, otherwise
 * `stale`. Without the bound line at a later version than expected, nothing settles.
 */
function byBoundLine(evidence: Evidence, origin: VerifiedOrigin): Verdict {
  if (!evidence.changed) return pending('snapshotBehind');
  const verdict: Verdict = evidence.meets
    ? { verdict: 'verified', origin, observed: evidence.observed }
    : { verdict: 'stale', observed: evidence.observed };
  return Object.freeze(verdict);
}

/** QUEUED, DELIVERED or DISCUSS: only the cashier's hand can have changed the line. */
function beforeApproval(evidence: Evidence): Verdict {
  const expected = evidence.entry.request.expected.lineVersion;
  if (evidence.observed.lineVersion === expected) return pending('unchanged');
  return byBoundLine(evidence, 'MANUAL');
}

/** APPROVED_PENDING or UNCERTAIN: the ledger record of the approved command decides. */
function afterApproval(
  evidence: Evidence,
  status: ApprovedStatus,
  snapshot: Basket,
  record: LedgerRecord | null,
): Verdict {
  if (record === null) return pending('awaitingResult');
  switch (record.outcome) {
    case 'applied':
      return snapshot.revision < record.revision
        ? pending('snapshotBehind')
        : byBoundLine(evidence, 'COMMAND');
    case 'rejected': {
      const meaning = classifyRejection(record.rejection);
      if (meaning === 'lineChanged') return byBoundLine(evidence, 'MANUAL');
      const verdict: Verdict = { verdict: 'failed', reason: meaning };
      return Object.freeze(verdict);
    }
    case 'unknown':
      // Only the deadline turns an unknown outcome into UNCERTAIN; from there a fresh snapshot that
      // meets the request is the verified result.
      return status === 'UNCERTAIN' && evidence.meets
        ? byBoundLine(evidence, 'COMMAND')
        : pending('unconfirmed');
    default:
      return pending('awaitingResult');
  }
}

export function reconcileRequest(input: ReconcileInput): Verdict {
  const { entry, snapshot, command, sourceHealth } = input;
  const { request } = entry;
  const status = request.status;
  if (!isOpenRequestStatus(status)) return pending('notOpen');
  if (snapshot.id !== request.basketId || snapshot.generation !== request.generation) {
    return pending('otherBasket');
  }
  // The basket module's baskets always say live: the source-health state given decides as well.
  if (sourceHealth !== 'live' || snapshot.sourceHealth !== 'live') return pending('sourceStale');
  const line = findBoundLine(snapshot, request.lineId);
  if (line === null) return pending('lineMissing');

  const observed = observe(snapshot, line);
  const evidence: Evidence = {
    entry,
    observed,
    changed: observed.lineVersion > request.expected.lineVersion,
    meets: meetsRequest(entry, observed),
  };
  switch (status) {
    case 'QUEUED':
    case 'DELIVERED':
    case 'DISCUSS':
      return beforeApproval(evidence);
    case 'APPROVED_PENDING':
    case 'UNCERTAIN':
      return afterApproval(evidence, status, snapshot, command);
  }
}
