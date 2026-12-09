/**
 * An approved request whose call ends before it settles. It stays open and is reconciled as
 * before: its deadlines run, its card is updated and every status change is published. Once the
 * book records that its call ended, the book announces nothing more about it, whatever it settles
 * as, and the record outlives the request. While it stays open, the book's code-issue check names
 * it, so pairing issues no code on the generation (`requestSettling`). With the hang-up order in
 * `effects.ts`, this book hears the end of the call before pairing does, so the request was
 * approved while its call was linked, when the lane held no code, and no later call is linked
 * there to hear the lane's `closeBlocked` or the commands module's `reviewWithdrawn` about it. A
 * later request in the same book is announced as usual, and the request never reaches another
 * generation.
 */
import { BasketIdSchema, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Announcement, Effect } from '../effects.js';
import type { Settlement } from '../reconcile/api.js';
import { requestTimer } from './deadlines.js';
import {
  APPROVED_NOTICE_MS,
  UNCERTAIN_AFTER_MS,
  checkCodeIssue,
  createRequestBook,
  findRequest,
  reduceRequests,
  type TerminateReason,
} from './index.js';
import {
  BREAD,
  COFFEE,
  Driver,
  SCOPE,
  SUBJECTS,
  announcementsOf,
  approvalOf,
  cardEffectsOf,
  changeLine,
  changesOf,
  commandsSent,
  draftFor,
  driveTo,
  effectProblems,
  effectsOf,
  observe,
  requestTimerKey,
  settlementOf,
  submitDraft,
} from './test-support.js';

const APPROVED = ['APPROVED_PENDING', 'UNCERTAIN'] as const;
const TERMINATE_REASONS: readonly TerminateReason[] = ['callEnded', 'laneReset', 'laneCancelled'];

/** The verdicts that settle the approved coffee request (two to one), by the status each gives. */
const OUTCOMES = {
  VERIFIED: { verdict: 'verified', origin: 'COMMAND', observed: observe(changeLine(COFFEE, 1)) },
  STALE: { verdict: 'stale', observed: observe(changeLine(COFFEE, 3)) },
  FAILED: { verdict: 'failed', reason: 'registerRejected' },
} as const satisfies Record<string, Settlement>;
type Outcome = keyof typeof OUTCOMES;
const OUTCOME_NAMES: readonly Outcome[] = ['VERIFIED', 'STALE', 'FAILED'];

/** Every effect of the steps the driver ran from record `from` on, deadlines included. */
function effectsFrom(driver: Driver, from: number): Effect[] {
  return driver.records.slice(from).flatMap((record) => [...effectsOf(record.step)]);
}

/** The request an announcement is about, or null for one about no request. */
function requestOf(announcement: Announcement): RequestId | null {
  switch (announcement.kind) {
    case 'requestStatus':
      return announcement.request.requestId;
    case 'receiptOutstanding':
    case 'approvedWaiting':
    case 'closeBlocked':
      return announcement.requestId;
    default:
      return null;
  }
}

/** What an announcement says, as `<request ID> <status or kind>`. */
function heard(announcement: Announcement): string {
  const what =
    announcement.kind === 'requestStatus' ? announcement.request.status : announcement.kind;
  return `${requestOf(announcement) ?? 'none'} ${what}`;
}

/** Ends the call while the open request is approved: the book records it, with no effect. */
function endCall(driver: Driver): RequestId {
  const { requestId } = driver.open.request;
  const recorded = driver.book.callEnded;
  const step = driver.run({ type: 'terminate', reason: 'callEnded' });
  expect(step.outcome, 'the end of the call').toBe('applied');
  expect(effectsOf(step)).toEqual([]);
  expect(driver.book.callEnded).toEqual([...recorded, requestId]);
  return requestId;
}

describe('an approved request when its call ends', () => {
  for (const status of APPROVED) {
    for (const outcome of OUTCOME_NAMES) {
      it(`[T14] a hang-up while ${status}, then ${outcome}: the book announces nothing more about the request, while its card and event still show the change and the book keeps the ended call`, () => {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        const entry = driver.open;
        const sent = commandsSent(driver);
        expect(sent).toHaveLength(1);
        driver.advance(1_000);
        const from = driver.records.length;
        const firedBefore = driver.firings.length;

        const requestId = endCall(driver);
        expect(driver.open).toBe(entry);

        // Two seconds on: the 2-second notice of an APPROVED_PENDING request fires and is dropped.
        driver.advance(APPROVED_NOTICE_MS);
        expect(driver.firings.slice(firedBefore).map((firing) => firing.key)).toEqual(
          status === 'APPROVED_PENDING' ? [requestTimerKey(requestId, 'approvedNotice')] : [],
        );
        expect(driver.open).toBe(entry);

        const settled = driver.apply(settlementOf(driver, OUTCOMES[outcome]));
        expect(driver.request.request).toMatchObject({ requestId, status: outcome });
        expect(driver.book.open).toBeNull();
        // The register still learns the outcome: one card update and one requestChanged event.
        expect(
          cardEffectsOf(settled).map(({ delivery, card }) => [
            delivery,
            card.requestId,
            card.status,
          ]),
        ).toEqual([['update', requestId, outcome]]);
        expect(changesOf(settled)).toEqual([{ previousStatus: status, status: outcome }]);
        expect(effectProblems(settled, driver.now)).toEqual([]);

        // Nothing more runs, and the book announced nothing about the request after the hang-up.
        driver.advance(UNCERTAIN_AFTER_MS * 2);
        expect(driver.runningTimers()).toEqual([]);
        expect(announcementsOf(effectsFrom(driver, from))).toEqual([]);
        // The record outlives the request, and the approval's command is still the only one.
        expect(driver.book.callEnded).toEqual([requestId]);
        expect(findRequest(driver.book, requestId)).toBe(driver.request);
        expect(commandsSent(driver)).toEqual(sent);
      });
    }
  }

  it('[T14] after a hang-up while APPROVED_PENDING, the 10-second deadline still makes the request UNCERTAIN, with its card update and event but no announcement', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    const { requestId } = driver.open.request;
    driver.advance(1_000);
    const from = driver.records.length;
    endCall(driver);
    // Both approval deadlines keep running after the hang-up.
    expect(driver.runningTimers()).toEqual(
      [
        requestTimerKey(requestId, 'approvedNotice'),
        requestTimerKey(requestId, 'uncertain'),
      ].sort(),
    );

    driver.advance(UNCERTAIN_AFTER_MS);
    // The end of the call, then the 2-second notice dropped, then the 10-second deadline applied.
    expect(
      driver.records.slice(from).map((record) => `${record.action.type} ${record.step.outcome}`),
    ).toEqual(['terminate applied', 'deadline ignored', 'deadline applied']);
    expect(driver.open.request.status).toBe('UNCERTAIN');
    const effects = effectsFrom(driver, from);
    expect(cardEffectsOf(effects).map(({ card }) => card.status)).toEqual(['UNCERTAIN']);
    expect(changesOf(effects)).toEqual([
      { previousStatus: 'APPROVED_PENDING', status: 'UNCERTAIN' },
    ]);
    expect(announcementsOf(effects)).toEqual([]);
    expect(driver.book.callEnded).toEqual([requestId]);
  });

  it('[T14] a second call end changes nothing more, and a lane reset or cancellation records nothing, so the request is announced as before', () => {
    for (const status of APPROVED) {
      const ended = new Driver();
      expect(driveTo(ended, SUBJECTS.setQuantity, status)).toBe(true);
      const requestId = endCall(ended);
      const book = ended.book;
      for (const reason of TERMINATE_REASONS) {
        expect(ended.run({ type: 'terminate', reason }), `${status} ${reason}`).toEqual({
          outcome: 'ignored',
          state: book,
        });
      }
      expect(ended.book.callEnded).toEqual([requestId]);

      for (const reason of ['laneReset', 'laneCancelled'] as const) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        const before = driver.book;
        expect(driver.run({ type: 'terminate', reason }), `${status} ${reason}`).toEqual({
          outcome: 'ignored',
          state: before,
        });
        expect(driver.book.callEnded).toEqual([]);
        const settled = driver.apply(settlementOf(driver, OUTCOMES.VERIFIED));
        expect(announcementsOf(settled)).toEqual([
          { kind: 'requestStatus', request: driver.request.request },
        ]);
      }
    }
  });

  it('[T14] once the request settles, a later request in the same book is announced as usual', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    const first = endCall(driver);
    driver.apply(settlementOf(driver, OUTCOMES.VERIFIED));
    expect(findRequest(driver.book, first)?.request.status).toBe('VERIFIED');

    // A later call on the same basket generation sends a request of its own, which goes all the way.
    const from = driver.records.length;
    driver.apply(draftFor(SUBJECTS.remove));
    driver.apply(submitDraft(driver));
    const second = driver.open.request.requestId;
    expect(second).not.toBe(first);
    driver.apply(approvalOf(driver));
    driver.advance(UNCERTAIN_AFTER_MS);
    driver.apply(
      settlementOf(driver, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observe(changeLine(BREAD, 0)),
      }),
    );
    expect(announcementsOf(effectsFrom(driver, from)).map(heard)).toEqual([
      `${second} QUEUED`,
      `${second} approvedWaiting`,
      `${second} UNCERTAIN`,
      `${second} VERIFIED`,
    ]);
    expect(driver.book.callEnded).toEqual([first]);
  });

  it('[T14] each approved request whose call ended is recorded on its own, and each record outlives its request', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'UNCERTAIN')).toBe(true);
    const first = endCall(driver);
    driver.apply(settlementOf(driver, OUTCOMES.FAILED));

    driver.apply(draftFor(SUBJECTS.remove));
    driver.apply(submitDraft(driver));
    driver.apply(approvalOf(driver));
    const from = driver.records.length;
    const second = endCall(driver);
    expect(driver.book.callEnded).toEqual([first, second]);
    driver.advance(UNCERTAIN_AFTER_MS);
    driver.apply(
      settlementOf(driver, { verdict: 'stale', observed: observe(changeLine(BREAD, 2)) }),
    );
    expect(findRequest(driver.book, first)?.request.status).toBe('FAILED');
    expect(findRequest(driver.book, second)?.request.status).toBe('STALE');
    expect(announcementsOf(effectsFrom(driver, from))).toEqual([]);
    expect(driver.book.callEnded).toEqual([first, second]);
  });

  it('[T14] the request is never applied to another generation: the next generation’s book knows nothing of it, and its one command stays bound to its own generation', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    const { requestId } = driver.open.request;
    const sent = commandsSent(driver);
    expect(sent).toMatchObject([
      { requestId, basketId: SCOPE.basketId, generation: SCOPE.generation },
    ]);
    endCall(driver);
    const verdict = settlementOf(driver, OUTCOMES.VERIFIED);

    // The lane is reset: this book keeps the request open, and the next generation has its own book.
    expect(driver.run({ type: 'terminate', reason: 'laneReset' }).outcome).toBe('ignored');
    const nextScope = {
      basketId: BasketIdSchema.parse('basket-next'),
      generation: SCOPE.generation + 1,
    };
    const next = createRequestBook(nextScope);
    expect(next).toEqual({ ...nextScope, draft: null, open: null, closed: [], callEnded: [] });
    const ctx = driver.context();
    expect(reduceRequests(next, verdict, ctx)).toEqual({
      outcome: 'rejected',
      state: next,
      reason: 'notFound',
      effects: [],
    });
    for (const deadline of ['approvedNotice', 'uncertain'] as const) {
      const timer = requestTimer(SCOPE, requestId, deadline);
      expect(reduceRequests(next, { type: 'deadline', timer }, ctx), deadline).toEqual({
        outcome: 'rejected',
        state: next,
        reason: 'wrongScope',
        effects: [],
      });
    }
    expect(reduceRequests(next, { type: 'terminate', reason: 'callEnded' }, ctx)).toEqual({
      outcome: 'ignored',
      state: next,
    });

    // Its own generation's book still reconciles it, with no announcement and no second command.
    const from = driver.records.length;
    driver.advance(UNCERTAIN_AFTER_MS);
    driver.apply(verdict);
    expect(driver.request.request).toMatchObject({
      requestId,
      status: 'VERIFIED',
      basketId: SCOPE.basketId,
      generation: SCOPE.generation,
    });
    expect(announcementsOf(effectsFrom(driver, from))).toEqual([]);
    expect(commandsSent(driver)).toEqual(sent);
  });
});

describe('the check for issuing a pairing code', () => {
  /** The check as the book of the test basket generation gives it. */
  function settling(requestId: RequestId | null): unknown {
    return { ...SCOPE, settlingRequest: requestId };
  }

  it('[F01] a new book names no settling request, with its own basket ID and generation', () => {
    expect(checkCodeIssue(createRequestBook(SCOPE))).toEqual(settling(null));
    const nextScope = {
      basketId: BasketIdSchema.parse('basket-next'),
      generation: SCOPE.generation + 1,
    };
    expect(checkCodeIssue(createRequestBook(nextScope))).toEqual({
      ...nextScope,
      settlingRequest: null,
    });
  });

  it('[T14] [F01] an approved request whose call is still linked is named, and is no longer named once it settles', () => {
    for (const status of APPROVED) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      const { requestId } = driver.open.request;
      // No call end has reached this book: the check names the request all the same.
      expect(driver.book.callEnded, status).toEqual([]);
      expect(checkCodeIssue(driver.book), status).toEqual(settling(requestId));
      driver.apply(settlementOf(driver, OUTCOMES.VERIFIED));
      expect(checkCodeIssue(driver.book), status).toEqual(settling(null));
    }
  });

  it('[T14] [F01] the check names an APPROVED_PENDING request before and after its call ends, and still does once the 10-second deadline makes it UNCERTAIN', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    const named = settling(driver.open.request.requestId);
    expect(checkCodeIssue(driver.book)).toEqual(named);
    endCall(driver);
    expect(checkCodeIssue(driver.book)).toEqual(named);
    driver.advance(UNCERTAIN_AFTER_MS);
    expect(driver.open.request.status).toBe('UNCERTAIN');
    expect(checkCodeIssue(driver.book)).toEqual(named);
  });

  it('[T14] [F01] after the call ends while UNCERTAIN the check names that request', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'UNCERTAIN')).toBe(true);
    const requestId = endCall(driver);
    expect(checkCodeIssue(driver.book)).toEqual(settling(requestId));
  });

  for (const outcome of OUTCOME_NAMES) {
    it(`[T14] [F01] once the request whose call ended settles as ${outcome}, the check names no request`, () => {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
      const requestId = endCall(driver);
      expect(checkCodeIssue(driver.book)).toEqual(settling(requestId));
      driver.apply(settlementOf(driver, OUTCOMES[outcome]));
      expect(driver.request.request).toMatchObject({ requestId, status: outcome });
      expect(checkCodeIssue(driver.book)).toEqual(settling(null));
      // The record outlives the request; the check reads only the open request.
      expect(driver.book.callEnded).toEqual([requestId]);
    });
  }

  it('[T14] [F01] the end of the call while QUEUED, DELIVERED or DISCUSS expires the request, and the check names no request', () => {
    for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS'] as const) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      const { requestId } = driver.open.request;
      // A request the cashier has not approved is never named.
      expect(checkCodeIssue(driver.book), status).toEqual(settling(null));
      expect(driver.run({ type: 'terminate', reason: 'callEnded' }).outcome, status).toBe(
        'applied',
      );
      expect(driver.request.request, status).toMatchObject({
        requestId,
        status: 'EXPIRED',
        expiredReason: 'callEnded',
      });
      expect(driver.book.callEnded, status).toEqual([]);
      expect(checkCodeIssue(driver.book), status).toEqual(settling(null));
    }
  });

  it('[T14] [F01] a lane reset or cancellation leaves an approved request open and records no call end, and the check still names the request', () => {
    for (const status of APPROVED) {
      for (const reason of ['laneReset', 'laneCancelled'] as const) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        const { requestId } = driver.open.request;
        expect(driver.run({ type: 'terminate', reason }).outcome, `${status} ${reason}`).toBe(
          'ignored',
        );
        expect(driver.book.callEnded, `${status} ${reason}`).toEqual([]);
        expect(checkCodeIssue(driver.book), `${status} ${reason}`).toEqual(settling(requestId));
      }
    }
  });

  it('[T14] [F01] a Reset’s new generation starts with no settling request, while the old book still names its own', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    const requestId = endCall(driver);
    expect(driver.run({ type: 'terminate', reason: 'laneReset' }).outcome).toBe('ignored');
    const nextScope = { basketId: SCOPE.basketId, generation: SCOPE.generation + 1 };
    expect(checkCodeIssue(createRequestBook(nextScope))).toEqual({
      ...nextScope,
      settlingRequest: null,
    });
    expect(checkCodeIssue(driver.book)).toEqual(settling(requestId));
  });

  it('[F01] the check is frozen', () => {
    const fresh = checkCodeIssue(createRequestBook(SCOPE));
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'APPROVED_PENDING')).toBe(true);
    endCall(driver);
    const named = checkCodeIssue(driver.book);
    for (const check of [fresh, named]) {
      expect(Object.isFrozen(check)).toBe(true);
      expect(() => {
        (check as { settlingRequest: RequestId | null }).settlingRequest = null;
      }).toThrow(TypeError);
    }
    expect(named.settlingRequest).not.toBeNull();
  });
});
