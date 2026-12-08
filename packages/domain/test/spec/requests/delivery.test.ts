/*
 * Delivery receipt and Check with shopper, written from the request states and timers of the
 * specification: DELIVERED only on a render receipt for that card, one transition per card, no
 * change after a terminal state, the 5-second outstanding notice, and DISCUSS that stays open
 * without resetting the 120-second expiry.
 */
import type { Line, Request, RequestStatus } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { FIRST_REQUEST_VERSION, RECEIPT_NOTICE_MS } from '../../../src/requests/index.js';
import {
  COFFEE,
  RequestHarness,
  START_MS,
  announcedStatuses,
  cardsIn,
  commandCount,
  effectsOf,
  expectApplied,
  expectNoChange,
  factsOf,
  lastCard,
  lineOf,
  publishedChanges,
  receiptNotices,
} from './request-harness.js';

/** Sends "change instant coffee from two to one" at the harness's current time. */
function sendCoffee(h: RequestHarness): { readonly coffee: Line; readonly request: Request } {
  const coffee = lineOf(h.ids, COFFEE, 2);
  const request = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
  return { coffee, request };
}

describe('[T07] delivery receipt', () => {
  test('[T07] a render receipt moves the request from QUEUED to DELIVERED and announces it', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);
    expect(request).toMatchObject({
      status: 'QUEUED',
      version: FIRST_REQUEST_VERSION,
      decision: null,
    });
    expect(request.timestamps.queuedAt).toBe(START_MS);

    const step = h.receipt(request.requestId);

    expectApplied(step, 'The receipt');
    const delivered = h.request(request.requestId);
    expect(delivered.status).toBe('DELIVERED');
    expect(delivered.version).toBe(request.version + 1);
    expect(h.book.open?.request.requestId).toBe(request.requestId);
    const effects = effectsOf(step);
    expect(announcedStatuses(effects, request.requestId)).toEqual(['DELIVERED']);
    expect(publishedChanges(effects)).toEqual([['QUEUED', 'DELIVERED']]);
    expect(cardsIn(effects).map((card) => [card.delivery, card.card.requestId])).toEqual([
      ['update', request.requestId],
    ]);
    expect(lastCard(effects).card.status).toBe('DELIVERED');
    expect(commandCount(effects)).toBe(0);
  });

  test('[T07] the delivered announcement comes only after a render receipt for that card', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);
    h.advanceBy(4_000);

    const before = h.book;
    expectNoChange(h.receipt(h.ids.requestId()), before, 'A receipt naming another card');
    h.advanceBy(6_000);

    expect(h.request(request.requestId).status).toBe('QUEUED');
    expect(announcedStatuses(h.allEffects(), request.requestId)).not.toContain('DELIVERED');

    const mark = h.mark();
    h.receipt(request.requestId);
    expect(announcedStatuses(h.effectsSince(mark), request.requestId)).toEqual(['DELIVERED']);
  });

  test('[T07] a second receipt for the same card changes nothing: no second announcement, no second card', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);
    expectApplied(h.receipt(request.requestId), 'The first receipt');

    const before = h.book;
    const second = h.receipt(request.requestId);

    expect(second.outcome).toBe('ignored');
    expectNoChange(second, before, 'A second receipt');
    const all = h.allEffects();
    expect(
      announcedStatuses(all, request.requestId).filter((status) => status === 'DELIVERED'),
    ).toHaveLength(1);
    expect(cardsIn(all).filter((card) => card.delivery === 'new')).toHaveLength(1);
    expect(new Set(cardsIn(all).map((card) => card.card.requestId))).toEqual(
      new Set([request.requestId]),
    );
  });

  const endings: readonly {
    readonly status: RequestStatus;
    readonly end: (h: RequestHarness, request: Request) => void;
  }[] = [
    {
      status: 'WITHDRAWN',
      end: (h, request) => {
        expectApplied(h.withdraw(request.requestId), 'The withdrawal');
      },
    },
    {
      status: 'DECLINED',
      end: (h, request) => {
        expectApplied(h.decline(request.requestId), 'Decline');
      },
    },
    {
      status: 'EXPIRED',
      end: (h) => {
        h.advanceTo(START_MS + 120_000);
      },
    },
  ];

  test.each(endings)(
    '[T07] a receipt after the request is $status cannot overwrite that terminal state',
    ({ status, end }) => {
      const h = new RequestHarness();
      const { request } = sendCoffee(h);
      end(h, request);
      expect(h.request(request.requestId).status).toBe(status);

      const before = h.book;
      const late = h.receipt(request.requestId);

      expect(late.outcome).toBe('ignored');
      expectNoChange(late, before, 'A late receipt');
      expect(h.request(request.requestId).status).toBe(status);
      expect(announcedStatuses(h.allEffects(), request.requestId)).not.toContain('DELIVERED');
    },
  );

  test.each(['DISCUSS', 'APPROVED_PENDING'] as const)(
    '[T07] a late receipt never moves a %s request back to DELIVERED',
    (status) => {
      const h = new RequestHarness();
      const { coffee, request } = sendCoffee(h);
      if (status === 'DISCUSS') expectApplied(h.discuss(request.requestId), 'Check with shopper');
      else expectApplied(h.approve(request.requestId, coffee), 'Change to 1');
      expect(h.request(request.requestId).status).toBe(status);

      const before = h.book;
      const late = h.receipt(request.requestId);

      expect(late.outcome).toBe('ignored');
      expectNoChange(late, before, 'A late receipt');
      expect(h.request(request.requestId).status).toBe(status);
    },
  );
});

describe('[T07] outstanding screen acknowledgement', () => {
  test('[T07] the acknowledgement is reported outstanding 5 seconds after QUEUED, not before, and once', () => {
    expect(RECEIPT_NOTICE_MS).toBe(5_000);
    const h = new RequestHarness();
    const { request } = sendCoffee(h);

    h.advanceTo(START_MS + 4_999);
    expect(receiptNotices(h.allEffects(), request.requestId)).toBe(0);

    h.advanceTo(START_MS + 5_000);
    expect(receiptNotices(h.allEffects(), request.requestId)).toBe(1);
    expect(h.request(request.requestId).status).toBe('QUEUED');
    expect(announcedStatuses(h.allEffects(), request.requestId)).not.toContain('DELIVERED');

    // A receipt 8 seconds after QUEUED still delivers the card, and the notice is not repeated.
    h.advanceTo(START_MS + 8_000);
    expectApplied(h.receipt(request.requestId), 'The receipt at 8 seconds');
    expect(h.request(request.requestId).status).toBe('DELIVERED');
    h.advanceTo(START_MS + 60_000);
    expect(receiptNotices(h.allEffects(), request.requestId)).toBe(1);
  });

  test('[T07] a receipt within 5 seconds means the acknowledgement is never reported outstanding', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);

    h.advanceTo(START_MS + 3_000);
    expectApplied(h.receipt(request.requestId), 'The receipt at 3 seconds');
    h.advanceTo(START_MS + 10_000);

    expect(receiptNotices(h.allEffects(), request.requestId)).toBe(0);
    expect(h.request(request.requestId).status).toBe('DELIVERED');
  });
});

describe('[T07] Check with shopper', () => {
  test('[T07] [T11] Check with shopper gives DISCUSS: the request stays open and still expires 120 seconds after QUEUED', () => {
    const h = new RequestHarness();
    const { request } = sendCoffee(h);
    h.advanceTo(START_MS + 1_000);
    expectApplied(h.receipt(request.requestId), 'The receipt');
    h.advanceTo(START_MS + 100_000);

    const step = h.discuss(request.requestId);

    expectApplied(step, 'Check with shopper');
    expect(h.request(request.requestId)).toMatchObject({
      status: 'DISCUSS',
      decision: 'discuss',
      commandId: null,
    });
    expect(h.book.open?.request.requestId).toBe(request.requestId);
    const effects = effectsOf(step);
    expect(announcedStatuses(effects, request.requestId)).toEqual(['DISCUSS']);
    expect(commandCount(effects)).toBe(0);
    const card = lastCard(effects).card;
    // The cashier can still decide: the card keeps its approve and decline controls.
    expect(card.status).toBe('DISCUSS');
    expect(card.actions).toContain('ApplyRequest');
    expect(card.actions).toContain('Decline');

    const before = h.book;
    const again = h.discuss(request.requestId);
    expect(again.outcome).toBe('ignored');
    expectNoChange(again, before, 'A second Check with shopper');

    h.advanceTo(START_MS + 119_999);
    expect(h.request(request.requestId).status).toBe('DISCUSS');
    expect(h.book.open?.request.requestId).toBe(request.requestId);

    h.advanceTo(START_MS + 120_000);
    expect(h.request(request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });
    expect(h.book.open).toBeNull();
    expect(commandCount(h.allEffects())).toBe(0);
  });
});
