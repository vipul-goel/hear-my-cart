/*
 * Expiry, written from the timers and state rules of the specification: an unapproved request
 * expires 120 seconds after QUEUED with every control on its card disabled; a call that ends, or
 * a lane reset or cancelled, expires an unapproved request with that reason, while an approved
 * request stays open for reconciliation.
 */
import type { Line, Request } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { TerminateReason } from '../../../src/requests/api.js';
import { PRE_APPROVAL_EXPIRY_MS, cardFor } from '../../../src/requests/index.js';
import {
  COFFEE,
  RequestHarness,
  START_MS,
  announcedStatuses,
  commandCount,
  effectsOf,
  expectApplied,
  expectNoChange,
  factsOf,
  lastCard,
  lineOf,
  type UnapprovedStatus,
} from './request-harness.js';

/** Sends "change instant coffee from two to one" at the harness's current time. */
function sendCoffee(h: RequestHarness): { readonly coffee: Line; readonly request: Request } {
  const coffee = lineOf(h.ids, COFFEE, 2);
  const request = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
  return { coffee, request };
}

const TERMINATE_REASONS: readonly TerminateReason[] = ['callEnded', 'laneReset', 'laneCancelled'];
const UNAPPROVED: readonly UnapprovedStatus[] = ['QUEUED', 'DELIVERED', 'DISCUSS'];
const APPROVED = ['APPROVED_PENDING', 'UNCERTAIN'] as const;

describe('[T11] pre-approval expiry', () => {
  test('[T11] an unapproved request expires 120 seconds after QUEUED, not before, with reason timeout and a card with no controls', () => {
    expect(PRE_APPROVAL_EXPIRY_MS).toBe(120_000);
    const h = new RequestHarness();
    const { coffee, request } = sendCoffee(h);
    h.advanceTo(START_MS + 2_000);
    expectApplied(h.receipt(request.requestId), 'The receipt');
    const shown = h.version(request.requestId);

    h.advanceTo(START_MS + 119_999);
    expect(h.request(request.requestId).status).toBe('DELIVERED');
    expect(h.book.open?.request.requestId).toBe(request.requestId);

    const mark = h.mark();
    h.advanceTo(START_MS + 120_000);

    const expired = h.request(request.requestId);
    expect(expired).toMatchObject({ status: 'EXPIRED', expiredReason: 'timeout', commandId: null });
    expect(expired.timestamps).toMatchObject({ queuedAt: START_MS, closedAt: START_MS + 120_000 });
    expect(h.book.open).toBeNull();
    const effects = h.effectsSince(mark);
    expect(announcedStatuses(effects, request.requestId)).toEqual(['EXPIRED']);
    expect(lastCard(effects).card).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      actions: [],
    });
    expect(cardFor(h.entry(request.requestId)).actions).toEqual([]);

    // Every control on the expired card is refused, from a tab that still shows the old version
    // or one that shows the expired card.
    for (const version of [shown, h.version(request.requestId)]) {
      for (const act of [
        () => h.approve(request.requestId, coffee, version),
        () => h.decline(request.requestId, version),
        () => h.discuss(request.requestId, version),
        () => h.closeReview(request.requestId, version),
        () => h.withdraw(request.requestId, version),
      ]) {
        const before = h.book;
        expectNoChange(act(), before, 'A control of the expired card');
      }
    }
    expect(h.request(request.requestId).status).toBe('EXPIRED');
    expect(commandCount(h.allEffects())).toBe(0);
  });

  test('[T11] an unapproved request still expires at 120 seconds when no receipt ever arrives', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);

    h.advanceTo(START_MS + 119_999);
    expect(h.request(request.requestId).status).toBe('QUEUED');
    h.advanceTo(START_MS + 120_000);

    expect(h.request(request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });
    expect(announcedStatuses(h.allEffects(), request.requestId)).toEqual(['QUEUED', 'EXPIRED']);
  });
});

describe('[T11] a request that ends without a cashier decision', () => {
  const unapprovedCases = TERMINATE_REASONS.flatMap((reason) =>
    UNAPPROVED.map((status) => ({ reason, status })),
  );

  test.each(unapprovedCases)(
    '[T11] $reason expires a $status request with reason $reason and disables its card',
    ({ reason, status }) => {
      const h = new RequestHarness();
      const { request } = sendCoffee(h);
      h.bringTo(request.requestId, status);
      h.advanceBy(30_000);

      const step = h.terminate(reason);

      expectApplied(step, 'The end of the call or lane');
      expect(h.request(request.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
        commandId: null,
      });
      expect(h.book.open).toBeNull();
      const effects = effectsOf(step);
      expect(announcedStatuses(effects, request.requestId)).toEqual(['EXPIRED']);
      expect(lastCard(effects).card).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
        actions: [],
      });

      // The 120-second deadline never overwrites the recorded reason.
      h.advanceTo(START_MS + 200_000);
      expect(h.request(request.requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
      });
      expect(commandCount(h.allEffects())).toBe(0);
    },
  );

  const approvedCases = TERMINATE_REASONS.flatMap((reason) =>
    APPROVED.map((status) => ({ reason, status })),
  );

  test.each(approvedCases)(
    '[T11] $reason leaves a $status request open for reconciliation; it never expires',
    ({ reason, status }) => {
      const h = new RequestHarness();
      const { coffee, request } = sendCoffee(h);
      expectApplied(h.receipt(request.requestId), 'The receipt');
      expectApplied(h.approve(request.requestId, coffee), 'Change to 1');
      if (status === 'UNCERTAIN') h.advanceBy(10_000);
      expect(h.request(request.requestId).status).toBe(status);

      const mark = h.mark();
      h.terminate(reason);

      expect(h.request(request.requestId)).toMatchObject({ status, expiredReason: null });
      expect(h.book.open?.request.requestId).toBe(request.requestId);
      expect(announcedStatuses(h.effectsSince(mark), request.requestId)).not.toContain('EXPIRED');

      h.advanceTo(START_MS + 200_000);
      expect(h.request(request.requestId).status).not.toBe('EXPIRED');
      expect(h.book.open?.request.requestId).toBe(request.requestId);
      expect(commandCount(h.allEffects())).toBe(1);
    },
  );
});
