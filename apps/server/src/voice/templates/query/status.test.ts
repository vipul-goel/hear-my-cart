import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  REQUEST_KINDS,
  REQUEST_STATUSES,
  type Request,
  type RequestKind,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketView, Question } from '../../../services/facade.js';
import { queryAnswer, requestStatusAnswer } from './index.js';
import {
  SKU,
  UNAVAILABLE,
  line,
  lineIdOf,
  request,
  sampleLines,
  sampleView,
  view,
} from './test-support.js';

const bread = lineIdOf(SKU.bread);
const rice = lineIdOf(SKU.rice);

/** The sample basket after one line changed. */
function sampleWith(...changed: ReturnType<typeof line>[]): ReturnType<typeof view> {
  const lines = sampleLines().map(
    (entry) => changed.find((next) => next.item.sku === entry.item.sku) ?? entry,
  );
  return view({
    lines: lines.filter((entry) => entry.quantity > 0),
    removed: lines.filter((entry) => entry.quantity === 0),
  });
}

const coffeeOne = sampleWith(line(SKU.coffee, { quantity: 1, version: 2 }));
const breadGone = sampleWith(line(SKU.bread, { quantity: 0, version: 2 }));
const riceOffer = sampleWith(line(SKU.rice, { discountPaise: 4000, version: 2 }));

/** Every request the contracts allow, by status, kind and outcome. */
function everyRequest(): Request[] {
  const requests: Request[] = [];
  const kinds: Record<RequestStatus, readonly RequestKind[]> = {
    QUEUED: REQUEST_KINDS,
    DELIVERED: REQUEST_KINDS,
    DISCUSS: REQUEST_KINDS,
    APPROVED_PENDING: ['setQuantity', 'remove', 'discountReview'],
    UNCERTAIN: ['setQuantity', 'remove', 'discountReview'],
    VERIFIED: ['setQuantity', 'remove', 'discountReview'],
    REVIEWED_NO_CHANGE: ['priceReview', 'discountReview'],
    DECLINED: REQUEST_KINDS,
    WITHDRAWN: REQUEST_KINDS,
    STALE: REQUEST_KINDS,
    EXPIRED: REQUEST_KINDS,
    FAILED: ['setQuantity', 'remove', 'discountReview'],
  };
  for (const status of REQUEST_STATUSES) {
    for (const kind of kinds[status]) {
      requests.push(request(status, { kind }));
      if (status === 'VERIFIED') requests.push(request(status, { kind, origin: 'MANUAL' }));
    }
  }
  for (const expiredReason of EXPIRED_REASONS) {
    requests.push(request('EXPIRED', { expiredReason }));
  }
  for (const failedReason of FAILED_REASONS) {
    requests.push(request('FAILED', { failedReason }));
  }
  return requests;
}

const VIEWS: readonly BasketView[] = [
  sampleView(),
  sampleView({ mode: 'solo' }),
  sampleView({ pricesComplete: false }),
  sampleView({ discountsComplete: false }),
  sampleView({ state: 'CLOSED' }),
  coffeeOne,
  breadGone,
  riceOffer,
  view(),
  ...Object.values(UNAVAILABLE),
];

describe('request status: open requests', () => {
  it('[F06] each open status has its own words', () => {
    expect(requestStatusAnswer(request('QUEUED'), sampleView())).toBe('Sending your request.');
    expect(requestStatusAnswer(request('DELIVERED'), sampleView())).toBe(
      'Your request is on the cashier’s screen.',
    );
    expect(requestStatusAnswer(request('DISCUSS'), sampleView())).toBe(
      'The cashier would like to check the item with you.',
    );
    expect(requestStatusAnswer(request('APPROVED_PENDING'), sampleView())).toBe(
      'Approved. I’m waiting for the register.',
    );
    expect(requestStatusAnswer(request('UNCERTAIN'), sampleView())).toBe(
      'I can’t confirm the change yet. Please check with the cashier.',
    );
  });

  it('[F06] a solo delivery names the simulated cashier and key 9', () => {
    expect(requestStatusAnswer(request('DELIVERED'), sampleView({ mode: 'solo' }))).toBe(
      'The simulated cashier received your request. Press 9 to have them review it.',
    );
  });

  it('[F06] a delivery with the bill unavailable claims nothing about the mode', () => {
    expect(requestStatusAnswer(request('DELIVERED'), UNAVAILABLE.stale)).toBe(
      'Your request is on the cashier’s screen.',
    );
    expect(requestStatusAnswer(request('DELIVERED'), UNAVAILABLE.gap)).toBe(
      'Your request was delivered.',
    );
    expect(requestStatusAnswer(request('DELIVERED'), UNAVAILABLE.notLinked)).toBe(
      'Your request was delivered.',
    );
  });

  it('[F06] no request on this call is said in its own line', () => {
    expect(requestStatusAnswer(null, sampleView())).toBe(
      'You have not sent a request on this call.',
    );
    expect(requestStatusAnswer(null, UNAVAILABLE.gap)).toBe(
      'You have not sent a request on this call.',
    );
  });
});

describe('request status: verified', () => {
  it('[F06] a verified change states the bill now and the total, from the view', () => {
    expect(requestStatusAnswer(request('VERIFIED'), coffeeOne)).toBe(
      'Your bill now shows one packet. Your current total is nine hundred rupees.',
    );
  });

  it('[F07] a manual fix that already met the request says so', () => {
    expect(requestStatusAnswer(request('VERIFIED', { origin: 'MANUAL' }), coffeeOne)).toBe(
      'Your bill already shows one.',
    );
  });

  it('[F06] a verified removal says the line is gone', () => {
    const removal = { kind: 'remove', lineId: bread } as const;
    expect(requestStatusAnswer(request('VERIFIED', removal), breadGone)).toBe(
      'Bread is no longer on your bill. Your current total is one thousand forty rupees.',
    );
    expect(
      requestStatusAnswer(request('VERIFIED', { ...removal, origin: 'MANUAL' }), breadGone),
    ).toBe('Bread was already removed from your bill.');
  });

  it('[F07] a verified discount states the exact amount the bill shows', () => {
    const review = { kind: 'discountReview', lineId: rice } as const;
    expect(requestStatusAnswer(request('VERIFIED', review), riceOffer)).toBe(
      'Your bill now shows a discount of forty rupees on rice. Your current total is one thousand one hundred rupees.',
    );
    expect(
      requestStatusAnswer(request('VERIFIED', { ...review, origin: 'MANUAL' }), riceOffer),
    ).toBe('Your bill already shows a discount of forty rupees on rice.');
  });

  it('[T03] a verified change gives no total while prices or discounts are incomplete', () => {
    const lines = coffeeOne.lines;
    expect(requestStatusAnswer(request('VERIFIED'), view({ lines, pricesComplete: false }))).toBe(
      'Your bill now shows one packet.',
    );
    expect(
      requestStatusAnswer(request('VERIFIED'), view({ lines, discountsComplete: false })),
    ).toBe('Your bill now shows one packet.');
  });

  it('[T13] a verified request with the bill unavailable states no quantity and no amount', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(requestStatusAnswer(request('VERIFIED'), unavailable)).toBe(
        'The register confirmed your request. Current bill details are unavailable right now.',
      );
    }
  });
});

describe('request status: closed without a change', () => {
  it('[F06] a discount review closed with no change is checked against the bill', () => {
    const review = request('REVIEWED_NO_CHANGE', { kind: 'discountReview', lineId: rice });
    expect(requestStatusAnswer(review, sampleView())).toBe(
      'The cashier reviewed the rice offer. No discount was added.',
    );
    const reviewWithOffer = { ...review, expected: { ...review.expected, discountPaise: 4000 } };
    expect(requestStatusAnswer(reviewWithOffer, riceOffer)).toBe(
      'The cashier reviewed the rice offer. No discount was added.',
    );
    expect(requestStatusAnswer(review, sampleView({ discountsComplete: false }))).toBe(
      'The cashier reviewed the rice offer. No change was made.',
    );
    expect(requestStatusAnswer(review, UNAVAILABLE.stale)).toBe(
      'The cashier reviewed the offer. No change was made.',
    );
  });

  it('[F06] a price review closed with no change is reported as reviewed, not verified', () => {
    const review = request('REVIEWED_NO_CHANGE', { kind: 'priceReview' });
    const words = requestStatusAnswer(review, sampleView());
    expect(words).toBe(
      'The cashier reviewed the price of instant coffee and made no change. The unit price of instant coffee is two hundred forty rupees, for one packet.',
    );
    expect(words).not.toMatch(/verified|confirmed|now shows/i);
    expect(requestStatusAnswer(review, UNAVAILABLE.gap)).toBe(
      'The cashier reviewed the price and made no change.',
    );
    expect(requestStatusAnswer(review, sampleView({ pricesComplete: false }))).toBe(
      'The cashier reviewed the price of instant coffee and made no change.',
    );
  });

  it('[F06] a decline says the cashier declined, with the quantity only when fresh', () => {
    expect(requestStatusAnswer(request('DECLINED'), sampleView())).toBe(
      'The cashier declined your request for instant coffee. Two packets are on the register.',
    );
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(requestStatusAnswer(request('DECLINED'), unavailable)).toBe(
        'The cashier declined your request.',
      );
    }
  });

  it('[F06] a withdrawal says the shopper withdrew it, with the quantity only when fresh', () => {
    expect(requestStatusAnswer(request('WITHDRAWN'), sampleView())).toBe(
      'You withdrew your request for instant coffee. Two packets are on the register.',
    );
    expect(requestStatusAnswer(request('WITHDRAWN'), UNAVAILABLE.stale)).toBe(
      'You withdrew your request.',
    );
  });

  it('[F06] declined, withdrawn, reviewed and verified outcomes are spoken differently', () => {
    const outcomes = [
      requestStatusAnswer(request('DECLINED', { kind: 'discountReview', lineId: rice }), riceOffer),
      requestStatusAnswer(
        request('WITHDRAWN', { kind: 'discountReview', lineId: rice }),
        riceOffer,
      ),
      requestStatusAnswer(
        request('REVIEWED_NO_CHANGE', { kind: 'discountReview', lineId: rice }),
        riceOffer,
      ),
      requestStatusAnswer(request('VERIFIED', { kind: 'discountReview', lineId: rice }), riceOffer),
    ];
    expect(new Set(outcomes).size).toBe(outcomes.length);
  });
});

describe('request status: a discount review closed with no change, by the discount then and now', () => {
  /**
   * A rice discount review closed with no change. The shopper confirmed it while the rice line had
   * this discount.
   */
  function riceReview(discountPaise: number): Request {
    const review = request('REVIEWED_NO_CHANGE', { kind: 'discountReview', lineId: rice });
    return { ...review, expected: { ...review.expected, discountPaise } };
  }

  /**
   * The sample basket with this discount on the rice line, whole unless `parts` says otherwise:
   * available, with prices and discounts complete. In every case the rice line has moved on from
   * the version the request recorded, so that only the discount tells the cases apart.
   */
  function riceNow(discountPaise: number, parts: Parameters<typeof view>[0] = {}): BasketView {
    const lines = sampleLines().map((entry) =>
      entry.item.sku === SKU.rice ? line(SKU.rice, { discountPaise, version: 2 }) : entry,
    );
    return view({ lines, pricesComplete: true, discountsComplete: true, ...parts });
  }

  it('[T10] a discount review closed with no change, with no discount on the line when the request was confirmed and none now, says that no discount was added (EC-APPR-16)', () => {
    expect(requestStatusAnswer(riceReview(0), riceNow(0))).toBe(
      'The cashier reviewed the rice offer. No discount was added.',
    );
  });

  it('[T10] a discount review closed with no change while the offer was already on the line says that no discount was added (EC-APPR-16)', () => {
    expect(requestStatusAnswer(riceReview(4000), riceNow(4000))).toBe(
      'The cashier reviewed the rice offer. No discount was added.',
    );
  });

  it('[T10] a discount review closed with no change, when a discount appeared on the line after the request was confirmed, reports the discount the bill shows now (EC-APPR-17)', () => {
    const words = requestStatusAnswer(riceReview(0), riceNow(4000));
    expect(words).toBe(
      'The cashier reviewed the rice offer. The bill shows a discount of forty rupees on rice.',
    );
    expect(words).not.toContain('No discount was added.');
  });

  it('[T10] a discount review closed with no change, when the discount on the line was taken off after the request was confirmed, reports that the bill now shows none (EC-APPR-17)', () => {
    const words = requestStatusAnswer(riceReview(4000), riceNow(0));
    expect(words).toBe('The cashier reviewed the rice offer. The bill shows no discount on rice.');
    expect(words).not.toContain('No discount was added.');
  });

  it('[T10] a discount review closed with no change while the offer was already on the line says only that no change was made from a bill that is unavailable or whose discounts are incomplete (EC-APPR-16)', () => {
    const review = riceReview(4000);
    expect(requestStatusAnswer(review, riceNow(4000, { discountsComplete: false }))).toBe(
      'The cashier reviewed the rice offer. No change was made.',
    );
    expect(requestStatusAnswer(review, riceNow(0, { discountsComplete: false }))).toBe(
      'The cashier reviewed the rice offer. No change was made.',
    );
    expect(requestStatusAnswer(review, UNAVAILABLE.stale)).toBe(
      'The cashier reviewed the offer. No change was made.',
    );
  });
});

describe('request status: stale, expired and failed', () => {
  it('[F07] a stale request explains why and offers a fresh request while still paired', () => {
    expect(requestStatusAnswer(request('STALE'), sampleView())).toBe(
      'Your request for instant coffee was closed, because the item changed on the bill. You can make a new request.',
    );
    expect(requestStatusAnswer(request('STALE'), UNAVAILABLE.stale)).toBe(
      'Your request was closed, because the item changed on the bill. You can make a new request.',
    );
    expect(requestStatusAnswer(request('STALE'), UNAVAILABLE.notLinked)).toBe(
      'Your request was closed, because the item changed on the bill.',
    );
    expect(requestStatusAnswer(request('STALE'), sampleView({ state: 'CLOSED' }))).toBe(
      'Your request for instant coffee was closed, because the item changed on the bill.',
    );
  });

  it('[F06] an expired request says why', () => {
    const expired = (expiredReason: (typeof EXPIRED_REASONS)[number]): string =>
      requestStatusAnswer(request('EXPIRED', { expiredReason }), UNAVAILABLE.notLinked);
    expect(expired('timeout')).toBe('Your request expired before the cashier acted on it.');
    expect(expired('laneReset')).toBe(
      'Your request was cancelled, because the checkout was reset.',
    );
    expect(expired('laneCancelled')).toBe(
      'Your request was cancelled, because the checkout was cancelled.',
    );
    expect(expired('callEnded')).toBe('Your request was cancelled, because the call ended.');
    expect(requestStatusAnswer(request('EXPIRED'), sampleView())).toBe(
      'Your request for instant coffee expired before the cashier acted on it. You can make a new request.',
    );
  });

  it('[F06] a failed write explains the failure and claims no success', () => {
    const failed = (failedReason: (typeof FAILED_REASONS)[number]): string =>
      requestStatusAnswer(request('FAILED', { failedReason }), sampleView());
    expect(failed('registerRejected')).toBe(
      'The register rejected the change to instant coffee. You can make a new request.',
    );
    expect(failed('basketClosed')).toBe(
      'The register could not make the change to instant coffee, because the checkout is closed. You can make a new request.',
    );
    expect(failed('quantityOutOfRange')).toBe(
      'The register could not make the change to instant coffee, because the quantity was out of range. You can make a new request.',
    );
    expect(failed('offerNotApplicable')).toBe(
      'The offer could not be applied to instant coffee. You can make a new request.',
    );
    for (const failedReason of FAILED_REASONS) {
      expect(failed(failedReason)).not.toMatch(/confirmed|now shows|verified/i);
    }
  });
});

describe('request status and answers: every state', () => {
  it('[T11] no status line and no answer says paid or payment', () => {
    const forbidden = /\bpaid\b|payment/i;
    for (const subject of VIEWS) {
      expect(requestStatusAnswer(null, subject)).not.toMatch(forbidden);
      for (const each of everyRequest()) {
        expect(requestStatusAnswer(each, subject)).not.toMatch(forbidden);
      }
      for (const field of [
        'quantity',
        'size',
        'unitPrice',
        'linePrice',
        'total',
        'discount',
        'repeats',
        'changes',
      ] as const) {
        expect(queryAnswer(subject, { field })).not.toMatch(forbidden);
        expect(queryAnswer(subject, { field, lineId: lineIdOf(SKU.coffee) })).not.toMatch(
          forbidden,
        );
      }
    }
  });

  it('[T13] with the bill unavailable no status states a quantity or an amount', () => {
    const numbers =
      /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|lakh)\b|rupee|paise|paisa/i;
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const each of everyRequest()) {
        const words = requestStatusAnswer(each, unavailable);
        // Key 9 is a key to press, not a fact about the bill.
        expect(words.replace('Press 9', '')).not.toMatch(numbers);
        expect(words.replace('Press 9', '')).not.toMatch(/\d/);
      }
    }
  });

  it('[F06] the status never throws, whatever it is given', () => {
    const odd: unknown[] = [
      { status: 'NONSENSE' },
      { status: 'VERIFIED', kind: 'setQuantity' },
      { status: 'EXPIRED', expiredReason: 'unknown' },
      {},
    ];
    for (const each of odd) {
      for (const subject of [...VIEWS, null as unknown as BasketView]) {
        expect(() => requestStatusAnswer(each as Request, subject)).not.toThrow();
        expect(typeof requestStatusAnswer(each as Request, subject)).toBe('string');
      }
    }
    expect(requestStatusAnswer({ status: 'NONSENSE' } as unknown as Request, sampleView())).toBe(
      'The status of your request is unavailable right now.',
    );
  });

  it('[F02] a question is answered without the request status, which has its own template', () => {
    const question = { field: 'status' } as unknown as Question;
    expect(queryAnswer(sampleView(), question)).toBe('I cannot answer that right now.');
  });
});
