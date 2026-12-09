/**
 * Deadline effects: which timers run in which status, how long each runs, and the start and
 * cancel effects a status change needs.
 *
 * Every length is a constant of this module's contract, never configuration. A deadline runs from
 * the status change that starts it:
 * - receipt notice, 5 s after QUEUED, while QUEUED;
 * - pre-approval expiry, 120 s after QUEUED, through QUEUED, DELIVERED and DISCUSS: moving between
 *   them never restarts it, so Check with shopper does not reset it;
 * - approved notice, 2 s after approval, and uncertain, 10 s after approval, while
 *   APPROVED_PENDING;
 * - nothing while UNCERTAIN, which only a verdict ends.
 * A status change cancels the deadlines of the status it leaves that do not run in the new one
 * (except the deadline whose firing caused the change), and starts the deadlines of the new status
 * that were not already running. A draft has its own 45-second expiry.
 */
import {
  isOpenRequestStatus,
  type DraftId,
  type OpenRequestStatus,
  type RequestId,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import type {
  Announcement,
  BasketScope,
  CancelTimerEffect,
  DraftTimer,
  RequestDeadline,
  RequestTimer,
  StartTimerEffect,
} from '../effects.js';
import {
  APPROVED_NOTICE_MS,
  DRAFT_EXPIRY_MS,
  PRE_APPROVAL_EXPIRY_MS,
  RECEIPT_NOTICE_MS,
  UNCERTAIN_AFTER_MS,
} from './api.js';

/** How long each deadline of a submitted request runs. */
export const DEADLINE_DELAY_MS: Readonly<Record<RequestDeadline, number>> = Object.freeze({
  receiptNotice: RECEIPT_NOTICE_MS,
  preApprovalExpiry: PRE_APPROVAL_EXPIRY_MS,
  approvedNotice: APPROVED_NOTICE_MS,
  uncertain: UNCERTAIN_AFTER_MS,
});

function deadlines(...names: RequestDeadline[]): readonly RequestDeadline[] {
  return Object.freeze(names);
}

/** The deadlines that run while a request is in each open status. */
export const RUNNING_DEADLINES: Readonly<Record<OpenRequestStatus, readonly RequestDeadline[]>> =
  Object.freeze({
    QUEUED: deadlines('receiptNotice', 'preApprovalExpiry'),
    DELIVERED: deadlines('preApprovalExpiry'),
    DISCUSS: deadlines('preApprovalExpiry'),
    APPROVED_PENDING: deadlines('approvedNotice', 'uncertain'),
    UNCERTAIN: deadlines(),
  });

/** The deadlines that only announce, and change no status and no version. */
export type NoticeDeadline = Extract<RequestDeadline, 'receiptNotice' | 'approvedNotice'>;

/**
 * The status a notice is spoken in. In any other status, or once the request's call has ended,
 * its firing is ignored.
 */
export const NOTICE_STATUS: Readonly<Record<NoticeDeadline, OpenRequestStatus>> = Object.freeze({
  receiptNotice: 'QUEUED',
  approvedNotice: 'APPROVED_PENDING',
});

export function isNoticeDeadline(deadline: RequestDeadline): deadline is NoticeDeadline {
  return deadline === 'receiptNotice' || deadline === 'approvedNotice';
}

/** What the shopper hears when a notice fires in its status. */
export function noticeAnnouncement(deadline: NoticeDeadline, requestId: RequestId): Announcement {
  return deadline === 'receiptNotice'
    ? { kind: 'receiptOutstanding', requestId }
    : { kind: 'approvedWaiting', requestId };
}

export function requestTimer(
  scope: BasketScope,
  requestId: RequestId,
  deadline: RequestDeadline,
): RequestTimer {
  return {
    kind: 'request',
    deadline,
    requestId,
    basketId: scope.basketId,
    generation: scope.generation,
  };
}

export function draftTimer(scope: BasketScope, draftId: DraftId): DraftTimer {
  return { kind: 'draft', draftId, basketId: scope.basketId, generation: scope.generation };
}

export function startDraftTimer(scope: BasketScope, draftId: DraftId): StartTimerEffect {
  return { type: 'startTimer', timer: draftTimer(scope, draftId), delayMs: DRAFT_EXPIRY_MS };
}

export function cancelDraftTimer(scope: BasketScope, draftId: DraftId): CancelTimerEffect {
  return { type: 'cancelTimer', timer: draftTimer(scope, draftId) };
}

/** The timer effects of one status change: cancels go before the change's other effects, starts after. */
export interface TimerChanges {
  readonly cancel: readonly CancelTimerEffect[];
  readonly start: readonly StartTimerEffect[];
}

function runningIn(status: RequestStatus | null): readonly RequestDeadline[] {
  return status !== null && isOpenRequestStatus(status) ? RUNNING_DEADLINES[status] : [];
}

/**
 * The timers a request's change from `from` (null for a new request) to `to` cancels and starts.
 * `fired` is the deadline whose firing caused the change, which needs no cancel.
 */
export function timerChanges(
  scope: BasketScope,
  requestId: RequestId,
  from: RequestStatus | null,
  to: RequestStatus,
  fired: RequestDeadline | null,
): TimerChanges {
  const before = runningIn(from);
  const after = runningIn(to);
  return {
    cancel: before
      .filter((deadline) => deadline !== fired && !after.includes(deadline))
      .map((deadline): CancelTimerEffect => ({
        type: 'cancelTimer',
        timer: requestTimer(scope, requestId, deadline),
      })),
    start: after
      .filter((deadline) => !before.includes(deadline))
      .map((deadline): StartTimerEffect => ({
        type: 'startTimer',
        timer: requestTimer(scope, requestId, deadline),
        delayMs: DEADLINE_DELAY_MS[deadline],
      })),
  };
}
