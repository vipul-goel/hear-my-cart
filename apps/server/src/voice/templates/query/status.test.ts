import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  LINE_REQUEST_KINDS,
  LINE_TOPICS,
  REQUEST_STATUSES,
  REQUEST_TOPICS,
  RequestSchema,
  VariantSchema,
  isLineChange,
  type LineRequestKind,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { BasketFacts, BasketView, LineFacts, Question } from '../../../services/facade.js';
import { harness } from '../../dialog/resolve/test-support.js';
import { queryAnswer, requestStatusAnswer } from './index.js';
import {
  MORE_SHAPES,
  MORE_STATUSES,
  SKU,
  UNAVAILABLE,
  additionRequest,
  item,
  line,
  lineIdOf,
  moreRequests,
  request,
  sampleLines,
  sampleView,
  topicRequest,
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
  const kinds: Record<RequestStatus, readonly LineRequestKind[]> = {
    QUEUED: LINE_REQUEST_KINDS,
    DELIVERED: LINE_REQUEST_KINDS,
    DISCUSS: LINE_REQUEST_KINDS,
    APPROVED_PENDING: ['setQuantity', 'remove', 'discountReview'],
    UNCERTAIN: ['setQuantity', 'remove', 'discountReview'],
    VERIFIED: ['setQuantity', 'remove', 'discountReview'],
    REVIEWED_NO_CHANGE: ['priceReview', 'discountReview'],
    DECLINED: LINE_REQUEST_KINDS,
    WITHDRAWN: LINE_REQUEST_KINDS,
    STALE: LINE_REQUEST_KINDS,
    EXPIRED: LINE_REQUEST_KINDS,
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
  for (const shape of MORE_SHAPES) {
    for (const status of MORE_STATUSES[shape]) requests.push(...moreRequests(shape, status));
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

  it('[F06] a solo delivery names the simulated cashier, who is checking it, and no key', () => {
    expect(requestStatusAnswer(request('DELIVERED'), sampleView({ mode: 'solo' }))).toBe(
      'The simulated cashier received your request and is checking it.',
    );
  });

  it('[F06] no status of a request names a key, in a solo demo or on a staffed call', () => {
    for (const mode of ['solo', 'staffed'] as const) {
      for (const each of everyRequest()) {
        expect(requestStatusAnswer(each, sampleView({ mode })), each.status).not.toMatch(
          /\bpress\b|\d/i,
        );
      }
    }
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

describe('request status: a verified quantity request, by the count asked for and the count now', () => {
  const CONFIRMED = 'The register confirmed your request.';
  const GONE = 'Instant coffee is no longer on the bill.';

  /** The request for this many packets, verified. The line had four when it was confirmed. */
  function asked(proposedQuantity: number, origin: 'COMMAND' | 'MANUAL'): Request {
    return request('VERIFIED', { proposedQuantity, expectedQuantity: 4, origin });
  }

  /** The sample basket with this many packets of instant coffee. */
  function shows(quantity: number): ReturnType<typeof view> {
    return sampleWith(line(SKU.coffee, { quantity, version: 3 }));
  }

  /** A count asked for, another on the bill, the line as it stands, and the total. */
  const OTHER_COUNTS = [
    [1, 2, 'Two packets are on the register.', 'one thousand one hundred forty rupees'],
    [2, 3, 'Three packets are on the register.', 'one thousand three hundred eighty rupees'],
    [3, 2, 'Two packets are on the register.', 'one thousand one hundred forty rupees'],
    [2, 1, 'One packet is on the register.', 'nine hundred rupees'],
    [0, 1, 'One packet is on the register.', 'nine hundred rupees'],
    [1, 0, GONE, 'six hundred sixty rupees'],
  ] as const;

  for (const [wanted, count, now, total] of OTHER_COUNTS) {
    it(`[T10] asked for ${String(wanted)}, and the bill shows ${String(count)}: that the register confirmed the request, then the line as it stands, with the total only for an approved change`, () => {
      expect(requestStatusAnswer(asked(wanted, 'COMMAND'), shows(count))).toBe(
        `${CONFIRMED} ${now} Your current total is ${total}.`,
      );
      expect(requestStatusAnswer(asked(wanted, 'MANUAL'), shows(count))).toBe(
        `${CONFIRMED} ${now}`,
      );
    });

    it(`[T03] asked for ${String(wanted)}, and the bill shows ${String(count)}: no total while prices or discounts are incomplete, or when it is no amount`, () => {
      for (const parts of [
        { pricesComplete: false },
        { discountsComplete: false },
        { pricesComplete: false, discountsComplete: false },
        { totalPaise: 0.5 },
      ]) {
        for (const origin of ['COMMAND', 'MANUAL'] as const) {
          expect(requestStatusAnswer(asked(wanted, origin), { ...shows(count), ...parts })).toBe(
            `${CONFIRMED} ${now}`,
          );
        }
      }
    });
  }

  it('[T10] a count that cannot be put into words: the confirmation alone, with no total', () => {
    for (const count of [100, 2.5]) {
      for (const origin of ['COMMAND', 'MANUAL'] as const) {
        expect(requestStatusAnswer(asked(1, origin), shows(count))).toBe(CONFIRMED);
      }
    }
  });

  it('[T10] the count asked for is on the bill: it is told as what came of the request, also when none were asked for', () => {
    const cases = [
      [2, 'Your bill now shows two packets.', 'one thousand one hundred forty', 'two'],
      [1, 'Your bill now shows one packet.', 'nine hundred', 'one'],
    ] as const;
    for (const [count, now, total, already] of cases) {
      expect(requestStatusAnswer(asked(count, 'COMMAND'), shows(count))).toBe(
        `${now} Your current total is ${total} rupees.`,
      );
      expect(requestStatusAnswer(asked(count, 'MANUAL'), shows(count))).toBe(
        `Your bill already shows ${already}.`,
      );
    }
    expect(requestStatusAnswer(asked(0, 'COMMAND'), shows(0))).toBe(
      'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.',
    );
    expect(requestStatusAnswer(asked(0, 'MANUAL'), shows(0))).toBe(
      'Instant coffee was already removed from your bill.',
    );
  });

  it('[T10] a line the view does not hold: the confirmation alone', () => {
    for (const origin of ['COMMAND', 'MANUAL'] as const) {
      expect(requestStatusAnswer(asked(1, origin), view())).toBe(CONFIRMED);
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

describe('request status: a discount review closed with no change, by whether the store has an offer for the item', () => {
  type Parts = Parameters<typeof view>[0];

  /** The first sentence for each item: rice has an offer in the catalog, tea has none. */
  const ITEMS = [
    { sku: SKU.rice, name: 'rice', unit: 'bag', first: 'The cashier reviewed the rice offer.' },
    {
      sku: SKU.tea,
      name: 'tea',
      unit: 'box',
      first: 'The cashier reviewed your discount request for tea.',
    },
  ] as const;
  type Item = (typeof ITEMS)[number];

  /** A review of the item, confirmed while its line had this discount, closed with no change. */
  function reviewOf({ sku }: Item, confirmedWith = 0): Request {
    const review = request('REVIEWED_NO_CHANGE', {
      kind: 'discountReview',
      lineId: lineIdOf(sku),
    });
    return { ...review, expected: { ...review.expected, discountPaise: confirmedWith } };
  }

  /** A bill with instant coffee and the line of the item as it is now. */
  function billWith({ sku }: Item, discountPaise: number, parts: Parts = {}): BasketFacts {
    return view({ lines: [line(SKU.coffee), line(sku, { discountPaise, version: 2 })], ...parts });
  }

  /** A bill with the line of the item off it, and these lines on it. */
  function billWithout({ sku }: Item, lines: LineFacts[] = [], parts: Parts = {}): BasketFacts {
    const removed = [line(sku, { quantity: 0, version: 2 })];
    return view({ lines: [line(SKU.coffee), ...lines], removed, ...parts });
  }

  for (const each of ITEMS) {
    const { sku, name, unit, first } = each;
    const named = name.charAt(0).toUpperCase() + name.slice(1);

    it(`[T10] ${name}: the same discount as when the request was confirmed, none or some: that no discount was added (EC-APPR-16, EC-APPR-18)`, () => {
      for (const discountPaise of [0, 4000]) {
        expect(
          requestStatusAnswer(reviewOf(each, discountPaise), billWith(each, discountPaise)),
        ).toBe(`${first} No discount was added.`);
      }
    });

    it(`[T10] ${name}: a discount that changed since the request was confirmed: the one the bill shows, or that it shows none (EC-APPR-17)`, () => {
      expect(requestStatusAnswer(reviewOf(each), billWith(each, 4000))).toBe(
        `${first} The bill shows a discount of forty rupees on ${name}.`,
      );
      expect(requestStatusAnswer(reviewOf(each, 4000), billWith(each, 0))).toBe(
        `${first} The bill shows no discount on ${name}.`,
      );
    });

    it(`[T10] ${name}: discounts that are incomplete, or an amount that cannot be said: that no change was made`, () => {
      const incomplete = { discountsComplete: false };
      for (const bill of [
        billWith(each, 0, incomplete),
        billWith(each, 4000, incomplete),
        billWithout(each, [], incomplete),
        billWith(each, 0.5),
      ]) {
        expect(requestStatusAnswer(reviewOf(each), bill)).toBe(`${first} No change was made.`);
      }
    });

    it(`[T10] ${name}: off the bill: that it is gone; scanned again as another line: that it was added again, with its quantity`, () => {
      expect(requestStatusAnswer(reviewOf(each), billWithout(each))).toBe(
        `${first} ${named} is no longer on the bill.`,
      );
      for (const discountPaise of [0, 4000]) {
        const again = line(sku, { lineId: lineIdOf(sku, 2), discountPaise });
        expect(requestStatusAnswer(reviewOf(each), billWithout(each, [again]))).toBe(
          `${first} ${named} was removed and added again. One ${unit} is on the register.`,
        );
      }
    });

    it(`[T10] ${name}: with the bill unavailable, or a bill that does not hold the line, no item is named`, () => {
      const unnamed = 'The cashier reviewed the offer. No change was made.';
      for (const bill of [...Object.values(UNAVAILABLE), view({ lines: [line(SKU.coffee)] })]) {
        expect(requestStatusAnswer(reviewOf(each), bill)).toBe(unnamed);
      }
    });
  }

  /** The bill with every line saying this of the offer for its item. */
  function saying(bill: BasketFacts, hasOffer: boolean | undefined): BasketFacts {
    const told = (each: LineFacts): LineFacts => ({ ...each, hasOffer }) as LineFacts;
    return { ...bill, lines: bill.lines.map(told), removed: bill.removed.map(told) };
  }

  it('[T10] a line that does not say whether there is an offer, or says that none is known, claims none, whatever the item', () => {
    for (const each of ITEMS) {
      for (const hasOffer of [false, undefined]) {
        expect(requestStatusAnswer(reviewOf(each), saying(billWith(each, 0), hasOffer))).toBe(
          `The cashier reviewed your discount request for ${each.name}. No discount was added.`,
        );
      }
    }
  });

  it('[F07] no other status, no other kind of request and no answer depends on whether there is an offer', () => {
    const others = everyRequest().filter(
      ({ kind, status }) => !(kind === 'discountReview' && status === 'REVIEWED_NO_CHANGE'),
    );
    for (const bill of [sampleView(), riceOffer, coffeeOne, breadGone]) {
      const [known, unknown] = [saying(bill, true), saying(bill, false)];
      for (const each of others) {
        expect(requestStatusAnswer(each, known)).toBe(requestStatusAnswer(each, unknown));
      }
      for (const field of ['discount', 'unitPrice', 'linePrice', 'quantity'] as const) {
        for (const question of [{ field }, { field, lineId: rice }]) {
          expect(queryAnswer(known, question)).toBe(queryAnswer(unknown, question));
        }
      }
    }
  });

  it('[F04] what is sent to the model is the same whether the lines have an offer or not, and says nothing of one', async () => {
    const sentFor = async (hasOffer: boolean): Promise<readonly unknown[]> => {
      const h = harness();
      const bill = h.facades.query.view();
      if (!bill.available) throw new Error('expected an available bill');
      vi.spyOn(h.facades.query, 'view').mockReturnValue(saying(bill, hasOffer));
      await h.say('Is there a discount on the tea?');
      await h.say('Ask them to check the discount on the rice.');
      return h.sent;
    };
    const sent = await sentFor(true);
    expect(sent).toHaveLength(2);
    expect(await sentFor(false)).toEqual(sent);
    expect(JSON.stringify(sent)).not.toMatch(/offer/i);
  });
});

describe('request status: the item of the request removed and scanned again as another line', () => {
  const coffee = lineIdOf(SKU.coffee);
  const again = lineIdOf(SKU.coffee, 2);
  /** The line the request is about, taken off the bill. */
  const taken = line(SKU.coffee, { quantity: 0, version: 2 });
  /** Rice, bread and tea, one each: six hundred sixty rupees. */
  const others = sampleLines().filter((entry) => entry.item.sku !== SKU.coffee);

  const ONE = 'Instant coffee was removed and added again. One packet is on the register.';
  const THREE = 'Instant coffee was removed and added again. Three packets are on the register.';
  const DISCOUNT_REVIEWED = 'The cashier reviewed your discount request for instant coffee.';

  type Parts = Parameters<typeof view>[0];
  type Lines = readonly ReturnType<typeof line>[];

  /**
   * The bill with the line of the request off it and these lines on it beside the others, in the two
   * ways a view can show a line that is off the bill: among the removed lines only, and among the
   * lines with a quantity of zero.
   */
  function billsWith(lines: Lines, parts: Parts = {}): readonly BasketView[] {
    return [
      view({ lines: [...others, ...lines], removed: [taken], ...parts }),
      view({ lines: [taken, ...others, ...lines], ...parts }),
    ];
  }

  /** The bill with instant coffee scanned again, at this quantity and with this discount. */
  function scannedAgain(
    quantity: number,
    parts: Parts = {},
    discountPaise = 0,
  ): readonly BasketView[] {
    return billsWith([line(SKU.coffee, { lineId: again, quantity, discountPaise })], parts);
  }

  /** Fails unless the request has these words from each of the bills. */
  function says(each: Request, bills: readonly BasketView[], words: string): void {
    for (const bill of bills) {
      expect(requestStatusAnswer(each, bill), `${each.kind}, ${each.status}`).toBe(words);
    }
  }

  const CHANGES = ['setQuantity', 'remove'] as const;

  for (const kind of CHANGES) {
    it(`[T09] ${kind} verified by command, then the item scanned again: that it was removed and added again, the quantity on the register and the total (EC-RACE-06)`, () => {
      const verified = request('VERIFIED', { kind });
      says(verified, scannedAgain(1), `${ONE} Your current total is nine hundred rupees.`);
      says(
        verified,
        scannedAgain(3),
        `${THREE} Your current total is one thousand three hundred eighty rupees.`,
      );
    });

    it(`[T03] ${kind} verified by command, then the item scanned again: no total while prices or discounts are incomplete`, () => {
      const verified = request('VERIFIED', { kind });
      for (const incomplete of [
        { pricesComplete: false },
        { discountsComplete: false },
        { pricesComplete: false, discountsComplete: false },
      ]) {
        says(verified, scannedAgain(1, incomplete), ONE);
        says(verified, scannedAgain(3, incomplete), THREE);
      }
    });

    it(`[T09] ${kind} verified by a manual fix, then the item scanned again: the same words, with no total (EC-RACE-06)`, () => {
      const verified = request('VERIFIED', { kind, origin: 'MANUAL' });
      says(verified, scannedAgain(1), ONE);
      says(verified, scannedAgain(3), THREE);
    });
  }

  for (const kind of LINE_REQUEST_KINDS) {
    it(`[F06] ${kind} declined or withdrawn, then the item scanned again: which happened, then what the answer about the item's quantity says`, () => {
      const declined = 'The cashier declined your request for instant coffee.';
      const withdrew = 'You withdrew your request for instant coffee.';
      says(request('DECLINED', { kind }), scannedAgain(1), `${declined} ${ONE}`);
      says(request('DECLINED', { kind }), scannedAgain(3), `${declined} ${THREE}`);
      says(request('WITHDRAWN', { kind }), scannedAgain(1), `${withdrew} ${ONE}`);
      says(request('WITHDRAWN', { kind }), scannedAgain(3), `${withdrew} ${THREE}`);
      for (const bill of scannedAgain(3)) {
        expect(queryAnswer(bill, { field: 'quantity', lineId: coffee })).toBe(THREE);
      }
    });
  }

  for (const topic of LINE_TOPICS) {
    it(`[F06] the topic ${topic} about the line, declined or withdrawn, then the item scanned again: the same words as for the kinds that change or review a line`, () => {
      const declined = 'The cashier declined your request for instant coffee.';
      const withdrew = 'You withdrew your request for instant coffee.';
      const about = { topic, lineId: coffee } as const;
      says(topicRequest('DECLINED', about), scannedAgain(1), `${declined} ${ONE}`);
      says(topicRequest('DECLINED', about), scannedAgain(3), `${declined} ${THREE}`);
      says(topicRequest('WITHDRAWN', about), scannedAgain(1), `${withdrew} ${ONE}`);
      says(topicRequest('WITHDRAWN', about), scannedAgain(3), `${withdrew} ${THREE}`);
    });
  }

  it('[F06] a topic alone, declined or withdrawn, then the item scanned again: which happened, and nothing of the item', () => {
    for (const bills of [scannedAgain(1), scannedAgain(3)]) {
      for (const topic of REQUEST_TOPICS) {
        says(topicRequest('DECLINED', { topic }), bills, 'The cashier declined your request.');
        says(topicRequest('WITHDRAWN', { topic }), bills, 'You withdrew your request.');
      }
    }
  });

  it('[F06] an addition of the item, declined or withdrawn, then the item scanned again: which happened to which request, and nothing of what the bill shows', () => {
    for (const bills of [scannedAgain(1), scannedAgain(3)]) {
      says(
        additionRequest('DECLINED'),
        bills,
        'The cashier declined your request for instant coffee.',
      );
      says(additionRequest('WITHDRAWN'), bills, 'You withdrew your request for instant coffee.');
    }
  });

  it('[T09] an addition verified, then its line taken off and the item scanned again: as for an approved change of a line, with the total, also after a scan by hand', () => {
    const byCommand = additionRequest('VERIFIED');
    const byHand = additionRequest('VERIFIED', { origin: 'MANUAL' });
    says(byCommand, scannedAgain(1), `${ONE} Your current total is nine hundred rupees.`);
    says(byHand, scannedAgain(1), `${ONE} Your current total is nine hundred rupees.`);
    for (const incomplete of [{ pricesComplete: false }, { discountsComplete: false }]) {
      says(byCommand, scannedAgain(3, incomplete), THREE);
      says(byHand, scannedAgain(3, incomplete), THREE);
    }
  });

  it('[T10] a discount review closed with no change, then the item scanned again: the quantity, and nothing of a discount on the new line, whatever the request was confirmed with', () => {
    const review = request('REVIEWED_NO_CHANGE', { kind: 'discountReview' });
    for (const confirmedWith of [0, 4000]) {
      const each = { ...review, expected: { ...review.expected, discountPaise: confirmedWith } };
      for (const discountNow of [0, 4000]) {
        says(each, scannedAgain(1, {}, discountNow), `${DISCOUNT_REVIEWED} ${ONE}`);
        says(each, scannedAgain(3, {}, discountNow), `${DISCOUNT_REVIEWED} ${THREE}`);
        says(
          each,
          scannedAgain(1, { discountsComplete: false }, discountNow),
          `${DISCOUNT_REVIEWED} No change was made.`,
        );
      }
    }
  });

  it('[F06] an item removed and scanned again more than once: the quantity is that of its line on the bill now', () => {
    const bills = billsWith([
      line(SKU.coffee, { lineId: again, quantity: 0, version: 2 }),
      line(SKU.coffee, { lineId: lineIdOf(SKU.coffee, 3), quantity: 3 }),
    ]);
    says(request('VERIFIED', { kind: 'remove', origin: 'MANUAL' }), bills, THREE);
    says(
      request('DECLINED'),
      bills,
      `The cashier declined your request for instant coffee. ${THREE}`,
    );
  });

  it('[F06] a discount review verified and a price review closed with no change say nothing of the item scanned again', () => {
    for (const discountNow of [0, 4000]) {
      const bills = scannedAgain(1, {}, discountNow);
      for (const origin of ['COMMAND', 'MANUAL'] as const) {
        says(
          request('VERIFIED', { kind: 'discountReview', origin }),
          bills,
          'The register confirmed your request.',
        );
      }
      says(
        request('REVIEWED_NO_CHANGE', { kind: 'priceReview' }),
        bills,
        'The cashier reviewed the price of instant coffee and made no change.',
      );
    }
  });

  it('[F07] every other status says nothing of the item scanned again', () => {
    const fresh = 'You can make a new request.';
    const cases: readonly (readonly [Request, string])[] = [
      [request('QUEUED'), 'Sending your request.'],
      [request('DELIVERED'), 'Your request is on the cashier’s screen.'],
      [request('DISCUSS'), 'The cashier would like to check the item with you.'],
      [request('APPROVED_PENDING'), 'Approved. I’m waiting for the register.'],
      [request('UNCERTAIN'), 'I can’t confirm the change yet. Please check with the cashier.'],
      [
        request('STALE'),
        `Your request for instant coffee was closed, because the item changed on the bill. ${fresh}`,
      ],
      [
        request('EXPIRED'),
        `Your request for instant coffee expired before the cashier acted on it. ${fresh}`,
      ],
      [request('FAILED'), `The register rejected the change to instant coffee. ${fresh}`],
    ];
    for (const [each, words] of cases) says(each, scannedAgain(1), words);
  });

  it('[F07] with the item off the bill, and only another item or another variant of it on the bill, it is still said to be gone', () => {
    const variant = VariantSchema.parse('other');
    /** The bills, each with the same total, so that only the lines tell them apart. */
    const bills = [
      [],
      // Another item of the same variant, then the same item in another variant.
      [line(SKU.filterCoffee)],
      [line(SKU.coffee, { lineId: again, item: item(SKU.coffee, { variant }) })],
      // Scanned again, and removed again.
      [line(SKU.coffee, { lineId: again, quantity: 0, version: 2 })],
    ].flatMap((lines) => billsWith(lines, { totalPaise: 66_000 }));
    const gone = 'Instant coffee is no longer on the bill.';
    says(
      request('VERIFIED', { kind: 'remove' }),
      bills,
      'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.',
    );
    says(
      request('VERIFIED', { kind: 'remove', origin: 'MANUAL' }),
      bills,
      'Instant coffee was already removed from your bill.',
    );
    // One packet was asked for, so that none is left is not what came of the request.
    says(
      request('VERIFIED', { kind: 'setQuantity' }),
      bills,
      `The register confirmed your request. ${gone} Your current total is six hundred sixty rupees.`,
    );
    says(
      request('VERIFIED', { kind: 'setQuantity', origin: 'MANUAL' }),
      bills,
      `The register confirmed your request. ${gone}`,
    );
    for (const kind of LINE_REQUEST_KINDS) {
      says(
        request('DECLINED', { kind }),
        bills,
        `The cashier declined your request for instant coffee. ${gone}`,
      );
      says(
        request('WITHDRAWN', { kind }),
        bills,
        `You withdrew your request for instant coffee. ${gone}`,
      );
    }
    for (const topic of LINE_TOPICS) {
      says(
        topicRequest('DECLINED', { topic, lineId: coffee }),
        bills,
        `The cashier declined your request for instant coffee. ${gone}`,
      );
      says(
        topicRequest('WITHDRAWN', { topic, lineId: coffee }),
        bills,
        `You withdrew your request for instant coffee. ${gone}`,
      );
    }
    says(
      request('REVIEWED_NO_CHANGE', { kind: 'discountReview' }),
      bills,
      `${DISCOUNT_REVIEWED} ${gone}`,
    );
  });

  it("[F07] with the request's own line still on the bill beside another line of the item, the status is about its own line", () => {
    const both = [
      view({
        lines: [
          line(SKU.coffee, { lineId: again, quantity: 3 }),
          ...others,
          line(SKU.coffee, { version: 2 }),
        ],
        totalPaise: 90_000,
      }),
    ];
    says(
      request('VERIFIED'),
      both,
      'Your bill now shows one packet. Your current total is nine hundred rupees.',
    );
    says(request('VERIFIED', { origin: 'MANUAL' }), both, 'Your bill already shows one.');
    says(
      request('DECLINED'),
      both,
      'The cashier declined your request for instant coffee. One packet is on the register.',
    );
    says(
      request('REVIEWED_NO_CHANGE', { kind: 'discountReview' }),
      both,
      `${DISCOUNT_REVIEWED} No discount was added.`,
    );
  });

  it('[T09] for every status, kind and origin, with the item on the bill as another line, no words say that it is gone or tie the request to the new line', () => {
    const untrue = /no longer on|already removed|your bill now shows|your bill already shows/i;
    // Every request the contracts allow, then each that changes or reviews a line as every such kind
    // and every origin, also the pairs the contracts refuse: the status has words for any request.
    const allowed = everyRequest();
    const requests = [
      ...allowed,
      ...allowed.filter(isLineChange).flatMap((each) =>
        LINE_REQUEST_KINDS.flatMap((kind) =>
          ([null, 'COMMAND', 'MANUAL'] as const).map((origin): Request => ({
            ...each,
            kind,
            origin,
          })),
        ),
      ),
    ];
    const bills = [1, 3].flatMap((quantity) =>
      [0, 4000].flatMap((discountPaise) =>
        [true, false].flatMap((pricesComplete) =>
          [true, false].flatMap((discountsComplete) =>
            (['staffed', 'solo'] as const).flatMap((mode) =>
              (['SCANNING', 'READY', 'CLOSED'] as const).flatMap((state) =>
                scannedAgain(
                  quantity,
                  { pricesComplete, discountsComplete, mode, state },
                  discountPaise,
                ),
              ),
            ),
          ),
        ),
      ),
    );
    for (const each of requests) {
      for (const bill of bills) {
        const about = `${each.kind}, ${each.status}, ${String(each.origin)}`;
        expect(requestStatusAnswer(each, bill), about).not.toMatch(untrue);
      }
    }
    // The same requests do get those words from a bill on which they are true.
    const [gone] = billsWith([]);
    if (gone === undefined) throw new Error('expected a bill');
    expect(requests.some((each) => untrue.test(requestStatusAnswer(each, gone)))).toBe(true);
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

describe('request status: an item asked to be added', () => {
  const FRESH = 'You can make a new request.';
  const CONFIRMED = 'The register confirmed your request.';
  const GONE = 'Filter coffee is no longer on the bill.';
  const taken = line(SKU.filterCoffee, { quantity: 0, version: 2 });

  type Parts = Parameters<typeof view>[0];

  /** The sample bill, and this many packets of filter coffee on the line that came with the request. */
  const withAdded = (quantity: number, parts: Parts = {}, discountPaise = 0): BasketFacts =>
    sampleView({
      lines: [...sampleLines(), line(SKU.filterCoffee, { quantity, discountPaise })],
      ...parts,
    });
  const without = (parts: Parts = {}): BasketFacts => sampleView({ removed: [taken], ...parts });

  const asked = (
    status: RequestStatus,
    options: Parameters<typeof additionRequest>[1] = {},
  ): Request => additionRequest(status, { sku: SKU.filterCoffee, quantity: 1, ...options });
  const byHand = (quantity = 1): Request => asked('VERIFIED', { quantity, origin: 'MANUAL' });

  /** What incomplete data leaves of a price: no amount of the line and no total. */
  const INCOMPLETE: readonly Parts[] = [
    { pricesComplete: false },
    { discountsComplete: false },
    { pricesComplete: false, discountsComplete: false },
  ];
  const AN_AMOUNT = /rupee|paise|paisa/i;

  it('[T08] approved and on the bill: the item, how many, their price and the total now', () => {
    expect(requestStatusAnswer(asked('VERIFIED'), withAdded(1))).toBe(
      'Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand four hundred rupees.',
    );
    expect(requestStatusAnswer(asked('VERIFIED', { quantity: 3 }), withAdded(3))).toBe(
      'Your bill now shows three packets of filter coffee, seven hundred eighty rupees. Your current total is one thousand nine hundred twenty rupees.',
    );
  });

  it('[T09] put on the bill by the cashier’s own scan: the same with "already", with the price and the total now', () => {
    expect(requestStatusAnswer(byHand(), withAdded(1))).toBe(
      'Your bill already shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand four hundred rupees.',
    );
    expect(requestStatusAnswer(byHand(2), withAdded(2))).toBe(
      'Your bill already shows two packets of filter coffee, five hundred twenty rupees. Your current total is one thousand six hundred sixty rupees.',
    );
  });

  it('[T08] the words are the same in a solo demo and in every state of the basket', () => {
    for (const each of [asked('VERIFIED'), byHand()]) {
      const words = requestStatusAnswer(each, withAdded(1));
      for (const mode of ['staffed', 'solo'] as const) {
        for (const state of ['SCANNING', 'READY', 'CLOSED'] as const) {
          expect(requestStatusAnswer(each, withAdded(1, { mode, state }))).toBe(words);
        }
      }
    }
  });

  it('[T08] the price is the one that the bill shows: with the discount that the line has', () => {
    const reduced = withAdded(1, {}, 2_000);
    expect(requestStatusAnswer(asked('VERIFIED'), reduced)).toBe(
      'Your bill now shows one packet of filter coffee, two hundred forty rupees, after a discount of twenty rupees. Your current total is one thousand three hundred eighty rupees.',
    );
  });

  it('[T03] with prices or discounts incomplete: the item and how many, that the price is unavailable, and no amount', () => {
    for (const parts of INCOMPLETE) {
      const bill = withAdded(1, parts);
      expect(requestStatusAnswer(asked('VERIFIED'), bill)).toBe(
        'Your bill now shows one packet of filter coffee, price unavailable.',
      );
      expect(requestStatusAnswer(byHand(), bill)).toBe(
        'Your bill already shows one packet of filter coffee, price unavailable.',
      );
      for (const shown of [2, 3, null]) {
        for (const now of [withAdded(3, parts), without(parts)]) {
          const words = requestStatusAnswer(asked('STALE', { shown }), now);
          expect(words).not.toMatch(AN_AMOUNT);
        }
      }
    }
  });

  it('[T08] another number on the bill by now: that the register confirmed it, and the line as it stands, as two facts', () => {
    const three = 'Your bill shows three packets of filter coffee, seven hundred eighty rupees.';
    for (const each of [asked('VERIFIED'), byHand()]) {
      expect(requestStatusAnswer(each, withAdded(3))).toBe(
        `${CONFIRMED} ${three} Your current total is one thousand nine hundred twenty rupees.`,
      );
    }
  });

  it('[T08] off the bill again by now: that the register confirmed it, and that the item is no longer there', () => {
    for (const each of [asked('VERIFIED'), byHand()]) {
      expect(requestStatusAnswer(each, without())).toBe(
        `${CONFIRMED} ${GONE} Your current total is one thousand one hundred forty rupees.`,
      );
    }
  });

  it('[T13] a bill that does not hold the line, or a count that cannot be said: only that the register confirmed it', () => {
    for (const each of [asked('VERIFIED'), byHand()]) {
      for (const bill of [sampleView(), withAdded(Number.NaN), withAdded(1.5)]) {
        expect(requestStatusAnswer(each, bill)).toBe(CONFIRMED);
      }
    }
  });

  it('[T13] verified with the bill unavailable: no item, no number and no amount', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const each of [asked('VERIFIED'), byHand()]) {
        expect(requestStatusAnswer(each, unavailable)).toBe(
          `${CONFIRMED} Current bill details are unavailable right now.`,
        );
      }
    }
  });

  describe('closed because the bill shows another number of the item, or none of it any more', () => {
    const closed = 'Your request for two packets of filter coffee was closed.';
    const ONE = 'Your bill shows one packet of filter coffee, two hundred sixty rupees.';
    const stale = (shown: number | null = 1): Request => asked('STALE', { quantity: 2, shown });

    it('[T09] says what the bill shows of the item now, and that the shopper can ask again', () => {
      for (const mode of ['staffed', 'solo'] as const) {
        expect(requestStatusAnswer(stale(), withAdded(1, { mode }))).toBe(
          `${closed} ${ONE} ${FRESH}`,
        );
        expect(requestStatusAnswer(stale(null), without({ mode }))).toBe(
          `${closed} ${GONE} ${FRESH}`,
        );
      }
    });

    it('[T09] goes by the bill as it is when the words are said, not by what closed the request', () => {
      const three = 'Your bill shows three packets of filter coffee, seven hundred eighty rupees.';
      for (const shown of [1, 3, null]) {
        expect(requestStatusAnswer(stale(shown), withAdded(3))).toBe(`${closed} ${three} ${FRESH}`);
        expect(requestStatusAnswer(stale(shown), without())).toBe(`${closed} ${GONE} ${FRESH}`);
        // Taken off and scanned again: the line that the item has now.
        const again = line(SKU.filterCoffee, { lineId: lineIdOf(SKU.filterCoffee, 2) });
        for (const bill of [
          without({ lines: [...sampleLines(), again] }),
          sampleView({ lines: [taken, ...sampleLines(), again] }),
        ]) {
          expect(requestStatusAnswer(stale(shown), bill)).toBe(`${closed} ${ONE} ${FRESH}`);
        }
      }
    });

    it('[T03] without the price while prices or discounts are incomplete', () => {
      for (const parts of INCOMPLETE) {
        expect(requestStatusAnswer(stale(), withAdded(1, parts))).toBe(
          `${closed} Your bill shows one packet of filter coffee, price unavailable. ${FRESH}`,
        );
      }
    });

    it('[T09] on a closed checkout it offers no new request', () => {
      const state = 'CLOSED';
      expect(requestStatusAnswer(stale(), withAdded(1, { state }))).toBe(`${closed} ${ONE}`);
      expect(requestStatusAnswer(stale(null), without({ state }))).toBe(`${closed} ${GONE}`);
    });

    it('[T13] a bill that never had the item, or a count that cannot be said: nothing of the bill', () => {
      for (const bill of [sampleView(), withAdded(Number.NaN)]) {
        expect(requestStatusAnswer(stale(), bill)).toBe(`${closed} ${FRESH}`);
      }
    });

    it('[T13] with the bill unavailable: no item and no number, and the offer while the call can still be linked', () => {
      expect(requestStatusAnswer(stale(), UNAVAILABLE.stale)).toBe(
        `Your request was closed. ${FRESH}`,
      );
      expect(requestStatusAnswer(stale(), UNAVAILABLE.gap)).toBe(
        `Your request was closed. ${FRESH}`,
      );
      expect(requestStatusAnswer(stale(), UNAVAILABLE.notLinked)).toBe('Your request was closed.');
    });

    it('[T09] never says that it failed, that it was declined, or that the item changed', () => {
      const untrue = /fail|declin|reject|could not|cancel|expired|changed|confirmed/i;
      for (const bill of [withAdded(1), withAdded(3), without(), ...VIEWS]) {
        for (const shown of [1, 3, null]) {
          expect(requestStatusAnswer(stale(shown), bill)).not.toMatch(untrue);
        }
      }
    });
  });

  it('[F06] the cashier wants to check something first: the request is named with its item', () => {
    for (const mode of ['staffed', 'solo'] as const) {
      expect(requestStatusAnswer(asked('DISCUSS'), sampleView({ mode }))).toBe(
        'The cashier would like to check your request for filter coffee with you.',
      );
    }
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(requestStatusAnswer(asked('DISCUSS'), unavailable)).toBe(
        'The cashier would like to check the item with you.',
      );
    }
  });

  it('[F06] declined, withdrawn and expired: with the item, and with nothing of the bill', () => {
    const YOURS = 'Your request for filter coffee';
    const cases: readonly (readonly [Request, string])[] = [
      [asked('DECLINED'), 'The cashier declined your request for filter coffee.'],
      [asked('WITHDRAWN'), 'You withdrew your request for filter coffee.'],
      [
        asked('EXPIRED', { expiredReason: 'timeout' }),
        `${YOURS} expired before the cashier acted on it. ${FRESH}`,
      ],
      [
        asked('EXPIRED', { expiredReason: 'laneReset' }),
        `${YOURS} was cancelled, because the checkout was reset. ${FRESH}`,
      ],
      [
        asked('EXPIRED', { expiredReason: 'laneCancelled' }),
        `${YOURS} was cancelled, because the checkout was cancelled. ${FRESH}`,
      ],
      [
        asked('EXPIRED', { expiredReason: 'callEnded' }),
        `${YOURS} was cancelled, because the call ended. ${FRESH}`,
      ],
    ];
    for (const [each, words] of cases) {
      for (const bill of [sampleView(), sampleView({ mode: 'solo' }), ...INCOMPLETE.map(view)]) {
        expect(requestStatusAnswer(each, bill)).toBe(words);
      }
      for (const unavailable of Object.values(UNAVAILABLE)) {
        expect(requestStatusAnswer(each, unavailable)).not.toMatch(/coffee/i);
      }
    }
  });

  it('[T08] the register did not add it: that it could not, with the item, and nothing of an offer or of a change', () => {
    const NOT_ADDED = 'The register could not add filter coffee';
    const failed = (failedReason: (typeof FAILED_REASONS)[number], bill: BasketView): string =>
      requestStatusAnswer(asked('FAILED', { failedReason }), bill);
    const because: Record<(typeof FAILED_REASONS)[number], string> = {
      registerRejected: '',
      offerNotApplicable: '',
      basketClosed: ', because the checkout is closed',
      quantityOutOfRange: ', because the quantity was out of range',
    };
    for (const reason of FAILED_REASONS) {
      for (const mode of ['staffed', 'solo'] as const) {
        expect(failed(reason, sampleView({ mode }))).toBe(
          `${NOT_ADDED}${because[reason]}. ${FRESH}`,
        );
      }
      expect(failed(reason, UNAVAILABLE.gap)).toBe(
        `The register could not add the item${because[reason]}. ${FRESH}`,
      );
      expect(failed(reason, UNAVAILABLE.notLinked)).toBe(
        `The register could not add the item${because[reason]}.`,
      );
    }
  });

  it('[T08] sent, approved and not confirmed yet, it claims nothing of the bill, and names no item', () => {
    const waiting = new Map<RequestStatus, string>([
      ['QUEUED', 'Sending your request.'],
      ['DELIVERED', 'Your request is on the cashier’s screen.'],
      ['APPROVED_PENDING', 'Approved. I’m waiting for the register.'],
      ['UNCERTAIN', 'I can’t confirm the change yet. Please check with the cashier.'],
    ]);
    for (const [status, words] of waiting) {
      expect(requestStatusAnswer(asked(status), sampleView())).toBe(words);
      expect(requestStatusAnswer(asked(status), UNAVAILABLE.stale)).toBe(words);
    }
  });

  it('[F06] an item that the store’s list does not have, or has without a name, is never named wrongly', () => {
    const unknown = { ...sampleView(), catalog: [] };
    expect(requestStatusAnswer(asked('DECLINED'), unknown)).toBe(
      'The cashier declined your request.',
    );
    expect(requestStatusAnswer(asked('DISCUSS'), unknown)).toBe(
      'The cashier would like to check the item with you.',
    );
    expect(requestStatusAnswer(asked('STALE', { shown: 2 }), unknown)).toBe(
      `Your request was closed. ${FRESH}`,
    );
    const nameless = item(SKU.filterCoffee, { spokenName: ' ' });
    const unnamed: BasketFacts = {
      ...sampleView({ lines: [line(SKU.filterCoffee, { item: nameless })] }),
      catalog: [nameless],
    };
    expect(requestStatusAnswer(asked('VERIFIED'), unnamed)).toBe(
      'Your bill now shows one packet of this item, two hundred sixty rupees. Your current total is two hundred sixty rupees.',
    );
    expect(requestStatusAnswer(asked('DISCUSS'), unnamed)).toBe(
      'The cashier would like to check your request for this item with you.',
    );
  });
});

describe('request status: a topic for the cashier', () => {
  const coffee = lineIdOf(SKU.coffee);
  const SEEN = 'The simulated cashier has seen your request. In this demo nobody acts on it.';
  /** Every topic alone, and each that can have a line about one. */
  const everyTopic = (status: RequestStatus): readonly Request[] => [
    ...REQUEST_TOPICS.map((topic) => topicRequest(status, { topic })),
    ...LINE_TOPICS.map((topic) => topicRequest(status, { topic, lineId: coffee })),
  ];

  it('[F06] closed in a solo demo: the simulated cashier has seen it, and nobody acts on it', () => {
    for (const each of everyTopic('REVIEWED_NO_CHANGE')) {
      for (const state of ['SCANNING', 'READY', 'CLOSED'] as const) {
        for (const parts of [{}, { pricesComplete: false }, { discountsComplete: false }]) {
          const bill = sampleView({ mode: 'solo', state, ...parts });
          expect(requestStatusAnswer(each, bill)).toBe(SEEN);
        }
      }
    }
  });

  it('[F06] closed on a staffed call, or with no bill to tell which it is: that the cashier marked it as done', () => {
    for (const each of everyTopic('REVIEWED_NO_CHANGE')) {
      for (const bill of [sampleView(), ...Object.values(UNAVAILABLE)]) {
        expect(requestStatusAnswer(each, bill)).toBe('The cashier marked your request as done.');
      }
    }
  });

  it('[F06] declined, withdrawn or expired: a topic about a line with its item, a topic alone without one', () => {
    for (const mode of ['staffed', 'solo'] as const) {
      const bill = sampleView({ mode });
      for (const topic of LINE_TOPICS) {
        const says = (status: RequestStatus): string =>
          requestStatusAnswer(topicRequest(status, { topic, lineId: coffee }), bill);
        expect(says('DECLINED')).toBe(
          'The cashier declined your request for instant coffee. Two packets are on the register.',
        );
        expect(says('WITHDRAWN')).toBe(
          'You withdrew your request for instant coffee. Two packets are on the register.',
        );
        expect(says('EXPIRED')).toBe(
          'Your request for instant coffee expired before the cashier acted on it. You can make a new request.',
        );
      }
      for (const topic of REQUEST_TOPICS) {
        const says = (status: RequestStatus): string =>
          requestStatusAnswer(topicRequest(status, { topic }), bill);
        expect(says('DECLINED')).toBe('The cashier declined your request.');
        expect(says('WITHDRAWN')).toBe('You withdrew your request.');
        expect(says('EXPIRED')).toBe(
          'Your request expired before the cashier acted on it. You can make a new request.',
        );
      }
    }
  });

  it('[F06] in every status it has, it is never told as a change of the bill, and nothing is said to have been done for the shopper', () => {
    const aChange =
      /\bchange|confirmed|now shows|already shows|\badded?\b|approved|applied|discount|price/i;
    const done = /\bcame\b|\bcoming\b|\bgave\b|\bgiven\b|exchang|replac|brought|helped|\bpaid\b/i;
    for (const shape of ['a topic about a line', 'a topic alone'] as const) {
      for (const status of MORE_STATUSES[shape]) {
        for (const each of moreRequests(shape, status)) {
          for (const bill of VIEWS) {
            const words = requestStatusAnswer(each, bill);
            expect(words, `${shape}, ${status}`).not.toMatch(aChange);
            expect(words, `${shape}, ${status}`).not.toMatch(done);
          }
        }
      }
    }
  });
});

describe('request status and answers: every state', () => {
  it('[F06] an addition and a topic are among these requests in every status that the contracts allow them: they refuse the rest', () => {
    const among = everyRequest();
    for (const shape of MORE_SHAPES) {
      const [queued] = moreRequests(shape, 'QUEUED');
      for (const status of REQUEST_STATUSES) {
        if (MORE_STATUSES[shape].includes(status)) {
          const made = moreRequests(shape, status);
          expect(made.length, `${shape}, ${status}`).toBeGreaterThan(0);
          for (const each of made) expect(among).toContainEqual(each);
        } else {
          // Refused for the status itself: with no approval in it, and the decision of that status.
          const decision = status === 'REVIEWED_NO_CHANGE' ? 'reviewedNoChange' : null;
          const { error } = RequestSchema.safeParse({ ...queued, status, decision });
          expect(JSON.stringify(error?.issues), `${shape}, ${status}`).toMatch(/never/);
        }
      }
    }
  });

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
        expect(words).not.toMatch(numbers);
        expect(words).not.toMatch(/\d/);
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
