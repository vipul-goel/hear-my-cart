import {
  RequestCardSchema,
  isTerminalRequestStatus,
  type LineRequestCard,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { cardFor, meetsRequest, type RequestEntry } from './index.js';
import {
  COFFEE,
  Driver,
  FACTS,
  RICE,
  RICE_OFFER_PAISE,
  SCOPE,
  SUBJECTS,
  SUBJECT_NAMES,
  approvalOf,
  changeLine,
  decisionOn,
  draftFor,
  driveTo,
  observe,
  receiptOf,
  settlementOf,
  submitDraft,
  submitted,
} from './test-support.js';
import type { SubjectName } from './test-support.js';

const STATUSES_BEFORE_APPROVAL: ReadonlySet<RequestStatus> = new Set([
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
]);

/** Observed lines for every quantity from 0 to 4 with several discounts, at a later version. */
const OBSERVED: readonly RequestObservedLine[] = [0, 1, 2, 3, 4].flatMap((quantity) =>
  [0, RICE_OFFER_PAISE / 2, RICE_OFFER_PAISE, RICE_OFFER_PAISE * 2].map((discountPaise) => ({
    revision: 7,
    lineVersion: 2,
    quantity,
    discountPaise,
  })),
);

function entryFor(subject: SubjectName): RequestEntry {
  return submitted(new Driver(), SUBJECTS[subject]);
}

/** Every reachable status of a subject's request, with its card there. */
function cardsAcrossLife(subject: SubjectName): { status: RequestStatus; card: LineRequestCard }[] {
  const statuses: readonly RequestStatus[] = [
    'QUEUED',
    'DELIVERED',
    'DISCUSS',
    'APPROVED_PENDING',
    'UNCERTAIN',
    'VERIFIED',
    'REVIEWED_NO_CHANGE',
    'DECLINED',
    'WITHDRAWN',
    'STALE',
    'EXPIRED',
    'FAILED',
  ];
  return statuses.flatMap((status) => {
    const driver = new Driver();
    if (!driveTo(driver, SUBJECTS[subject], status)) return [];
    return [{ status, card: cardFor(driver.request) }];
  });
}

describe('cardFor', () => {
  it('[F06] a card shows the item and size, unit price, existing and requested quantities, status and actions', () => {
    const entry = entryFor('setQuantity');
    expect(cardFor(entry)).toEqual({
      requestId: entry.request.requestId,
      generation: SCOPE.generation,
      requestVersion: 1,
      kind: 'setQuantity',
      itemName: FACTS.coffee.itemName,
      size: COFFEE.size,
      unitPricePaise: COFFEE.unitPricePaise,
      existingQuantity: 2,
      requestedQuantity: 1,
      offerDiscountPaise: null,
      lineId: COFFEE.lineId,
      expectedLineVersion: COFFEE.version,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['ApplyRequest', 'Discuss', 'Decline'],
    });
  });

  it('[T07] [F06] a card keeps the request ID for the whole life of the request', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    driver.apply(submitDraft(driver));
    const cards = [cardFor(driver.request)];
    driver.apply(receiptOf(driver));
    cards.push(cardFor(driver.request));
    driver.apply(decisionOn(driver, 'discuss'));
    cards.push(cardFor(driver.request));
    driver.apply(approvalOf(driver));
    cards.push(cardFor(driver.request));
    driver.advance(10_000);
    cards.push(cardFor(driver.request));
    driver.apply(
      settlementOf(driver, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observe(changeLine(COFFEE, 1)),
      }),
    );
    cards.push(cardFor(driver.request));

    const { requestId } = driver.request.request;
    expect(cards.map((card) => card.requestId)).toEqual(cards.map(() => requestId));
    expect(cards.map((card) => card.status)).toEqual([
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(cards.map((card) => card.requestVersion)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const card of cards) {
      expect(card).toMatchObject({
        lineId: COFFEE.lineId,
        expectedLineVersion: COFFEE.version,
        existingQuantity: 2,
        requestedQuantity: 1,
      });
    }
  });

  it('[F06] a card offers actions only before approval, and none once approved or closed', () => {
    for (const subject of SUBJECT_NAMES) {
      for (const { status, card } of cardsAcrossLife(subject)) {
        const label = `${subject} ${status}`;
        expect(RequestCardSchema.safeParse(card).success, label).toBe(true);
        if (STATUSES_BEFORE_APPROVAL.has(status)) {
          expect(card.actions, label).toContain('Discuss');
          expect(card.actions, label).toContain('Decline');
        } else {
          expect(card.actions, label).toEqual([]);
          expect(
            status === 'APPROVED_PENDING' ||
              status === 'UNCERTAIN' ||
              isTerminalRequestStatus(status),
            label,
          ).toBe(true);
        }
      }
    }
  });

  it('[T10] a price review, and a discount review without an offer, never offer ApplyRequest', () => {
    for (const subject of ['priceReview', 'discountReviewWithoutOffer'] as const) {
      const cards = cardsAcrossLife(subject);
      expect(cards.length).toBeGreaterThan(0);
      for (const { status, card } of cards) {
        expect(card.actions, `${subject} ${status}`).not.toContain('ApplyRequest');
        expect(card.offerDiscountPaise).toBeNull();
        if (STATUSES_BEFORE_APPROVAL.has(status)) {
          // No price editor and no change: the cashier can only close it, discuss or decline.
          expect(card.actions).toEqual(['CloseReview', 'Discuss', 'Decline']);
        }
      }
    }
  });

  it('[T10] the rice discount review offers the fixed offer while the line is eligible', () => {
    const entry = entryFor('discountReview');
    expect(cardFor(entry)).toMatchObject({
      kind: 'discountReview',
      itemName: FACTS.rice.itemName,
      lineId: RICE.lineId,
      requestedQuantity: null,
      offerDiscountPaise: RICE_OFFER_PAISE,
      actions: ['ApplyRequest', 'CloseReview', 'Discuss', 'Decline'],
    });
  });

  it('[T10] quantity and removal cards offer the change, Check with shopper and Decline', () => {
    expect(cardFor(entryFor('setQuantity')).actions).toEqual([
      'ApplyRequest',
      'Discuss',
      'Decline',
    ]);
    expect(cardFor(entryFor('remove'))).toMatchObject({
      kind: 'remove',
      requestedQuantity: 0,
      actions: ['ApplyRequest', 'Discuss', 'Decline'],
    });
  });

  it('[T11] an expired card is disabled and shows that it timed out', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'EXPIRED')).toBe(true);
    expect(cardFor(driver.request)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      actions: [],
    });
  });
});

describe('meetsRequest', () => {
  it('[F07] a quantity request is met by exactly the requested quantity, whatever the discount', () => {
    const entry = entryFor('setQuantity');
    for (const observed of OBSERVED) {
      expect(meetsRequest(entry, observed), JSON.stringify(observed)).toBe(observed.quantity === 1);
    }
  });

  it('[F07] a removal is met by a quantity of zero only', () => {
    const entry = entryFor('remove');
    for (const observed of OBSERVED) {
      expect(meetsRequest(entry, observed), JSON.stringify(observed)).toBe(observed.quantity === 0);
    }
  });

  it('[T10] a discount review is met only by a positive quantity carrying exactly the offer', () => {
    const entry = entryFor('discountReview');
    for (const observed of OBSERVED) {
      expect(meetsRequest(entry, observed), JSON.stringify(observed)).toBe(
        observed.quantity > 0 && observed.discountPaise === RICE_OFFER_PAISE,
      );
    }
  });

  it('[T10] a price review is never met, and neither is a discount review without an offer', () => {
    for (const subject of ['priceReview', 'discountReviewWithoutOffer'] as const) {
      const entry = entryFor(subject);
      for (const observed of OBSERVED) {
        expect(meetsRequest(entry, observed), `${subject} ${JSON.stringify(observed)}`).toBe(false);
      }
    }
  });

  it('[T10] a discount review of a line that already carried a discount is never met', () => {
    const driver = new Driver();
    driver.apply({
      type: 'draft',
      line: changeLine(RICE, 1, RICE_OFFER_PAISE),
      proposal: { kind: 'discountReview' },
      facts: FACTS.rice,
      basketState: 'SCANNING',
    });
    driver.apply(submitDraft(driver));
    for (const observed of OBSERVED) {
      expect(meetsRequest(driver.open, { ...observed, lineVersion: 3 })).toBe(false);
    }
  });
});
