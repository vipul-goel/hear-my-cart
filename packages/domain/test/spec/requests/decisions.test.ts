/*
 * Cashier decisions and reviews, written from the request cards, action rules and states of the
 * specification: decline, a price review with no custom price editor, discount reviews with and
 * without a fixture offer, and distinct reviewed, declined and verified outcomes.
 */
import { describe, expect, test } from 'vitest';

import {
  BREAD,
  COFFEE,
  RICE,
  RequestHarness,
  START_MS,
  TEA,
  announcedStatuses,
  cardsIn,
  commandCount,
  edited,
  effectsOf,
  expectApplied,
  expectNoChange,
  factsOf,
  lastCard,
  lineOf,
  must,
  observedOf,
  reasonOf,
} from './request-harness.js';

describe('[T10] request kinds and outcomes', () => {
  test('[T10] Decline closes the request as DECLINED, sends no register command and disables the card', () => {
    const h = new RequestHarness();
    const coffee = lineOf(h.ids, COFFEE, 2);
    const request = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
    expectApplied(h.receipt(request.requestId), 'The receipt');

    const step = h.decline(request.requestId);

    expectApplied(step, 'Decline');
    expect(h.request(request.requestId)).toMatchObject({
      status: 'DECLINED',
      decision: 'declined',
      commandId: null,
      origin: null,
    });
    expect(h.book.open).toBeNull();
    expect(h.book.closed.map((entry) => entry.request.requestId)).toEqual([request.requestId]);
    const effects = effectsOf(step);
    expect(announcedStatuses(effects, request.requestId)).toEqual(['DECLINED']);
    expect(lastCard(effects).card).toMatchObject({ status: 'DECLINED', actions: [] });

    h.advanceTo(START_MS + 130_000);
    expect(h.request(request.requestId).status).toBe('DECLINED');
    expect(commandCount(h.allEffects())).toBe(0);
  });

  test('[T10] a price review never offers ApplyRequest and closes as REVIEWED_NO_CHANGE', () => {
    const h = new RequestHarness();
    const bread = lineOf(h.ids, BREAD, 1);
    const request = h.send(bread, { kind: 'priceReview' }, factsOf(BREAD));
    const created = must(
      cardsIn(h.allEffects()).find((card) => card.delivery === 'new'),
      'the new card',
    ).card;
    expect(created).toMatchObject({
      kind: 'priceReview',
      requestedQuantity: null,
      offerDiscountPaise: null,
    });
    expect(new Set(created.actions)).toEqual(new Set(['CloseReview', 'Discuss', 'Decline']));
    expectApplied(h.receipt(request.requestId), 'The receipt');
    expectApplied(h.discuss(request.requestId), 'Check with shopper');

    const before = h.book;
    const approve = h.approve(request.requestId, bread);
    expect(reasonOf(approve)).toBe('notAllowed');
    expectNoChange(approve, before, 'ApplyRequest on a price review');

    const step = h.closeReview(request.requestId);

    expectApplied(step, 'Reviewed, no change');
    expect(h.request(request.requestId)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
      commandId: null,
      origin: null,
    });
    expect(announcedStatuses(effectsOf(step), request.requestId)).toEqual(['REVIEWED_NO_CHANGE']);
    const cards = cardsIn(h.allEffects()).map((card) => card.card);
    for (const card of cards) expect(card.actions).not.toContain('ApplyRequest');
    expect(must(cards.at(-1), 'the last card')).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      actions: [],
    });
    expect(commandCount(h.allEffects())).toBe(0);
  });

  test('[T10] a discount review for an item with no fixture offer never offers ApplyRequest and can be closed with no change', () => {
    const h = new RequestHarness();
    const tea = lineOf(h.ids, TEA, 1);
    const request = h.send(tea, { kind: 'discountReview' }, factsOf(TEA, null));
    const created = must(
      cardsIn(h.allEffects()).find((card) => card.delivery === 'new'),
      'the new card',
    ).card;
    expect(created).toMatchObject({ kind: 'discountReview', offerDiscountPaise: null });
    expect(new Set(created.actions)).toEqual(new Set(['CloseReview', 'Discuss', 'Decline']));
    expectApplied(h.receipt(request.requestId), 'The receipt');

    const before = h.book;
    const approve = h.approve(request.requestId, tea);
    expect(reasonOf(approve)).toBe('notAllowed');
    expectNoChange(approve, before, 'ApplyRequest on a discount review without an offer');

    expectApplied(h.closeReview(request.requestId), 'Reviewed, no change');
    expect(h.request(request.requestId)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
    });
    for (const card of cardsIn(h.allEffects())) {
      expect(card.card.actions).not.toContain('ApplyRequest');
    }
    expect(commandCount(h.allEffects())).toBe(0);
  });

  test('[T10] a rice discount review with the offer available offers ApplyRequest beside Reviewed, no change', () => {
    const h = new RequestHarness();
    const rice = lineOf(h.ids, RICE, 1);
    const request = h.send(rice, { kind: 'discountReview' }, factsOf(RICE, 4000));
    const created = must(
      cardsIn(h.allEffects()).find((card) => card.delivery === 'new'),
      'the new card',
    ).card;
    expect(created).toMatchObject({ kind: 'discountReview', offerDiscountPaise: 4000 });
    expect(new Set(created.actions)).toEqual(
      new Set(['ApplyRequest', 'CloseReview', 'Discuss', 'Decline']),
    );
    expectApplied(h.receipt(request.requestId), 'The receipt');

    const step = h.approve(request.requestId, rice);

    expectApplied(step, 'Apply the rice discount');
    expect(h.request(request.requestId)).toMatchObject({
      status: 'APPROVED_PENDING',
      decision: 'approved',
    });
    expect(commandCount(effectsOf(step))).toBe(1);
  });

  test('[T10] only a review can be closed with no change', () => {
    const h = new RequestHarness();
    const coffee = lineOf(h.ids, COFFEE, 2);
    const request = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));

    const before = h.book;
    expectNoChange(
      h.closeReview(request.requestId),
      before,
      'Reviewed, no change on a quantity card',
    );
    expect(h.request(request.requestId).status).toBe('QUEUED');
  });

  test('[T10] reviewed, declined and verified are distinct outcomes, each announced with its own status', () => {
    const h = new RequestHarness();
    const bread = lineOf(h.ids, BREAD, 1);
    const tea = lineOf(h.ids, TEA, 1);
    const coffee = lineOf(h.ids, COFFEE, 2);

    const review = h.send(bread, { kind: 'priceReview' }, factsOf(BREAD));
    expectApplied(h.closeReview(review.requestId), 'Reviewed, no change');

    const declined = h.send(tea, { kind: 'setQuantity', quantity: 2 }, factsOf(TEA));
    expectApplied(h.decline(declined.requestId), 'Decline');

    const change = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
    expectApplied(h.approve(change.requestId, coffee), 'Change to 1');
    expectApplied(
      h.dispatch({
        type: 'settle',
        requestId: change.requestId,
        settlement: {
          verdict: 'verified',
          origin: 'COMMAND',
          observed: observedOf(edited(coffee, 1), 9),
        },
      }),
      'The verified result',
    );

    const outcomes = [review, declined, change].map((request) => h.request(request.requestId));
    expect(outcomes.map((request) => request.status)).toEqual([
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'VERIFIED',
    ]);
    expect(new Set(outcomes.map((request) => request.status)).size).toBe(3);
    expect(outcomes.map((request) => request.decision)).toEqual([
      'reviewedNoChange',
      'declined',
      'approved',
    ]);
    expect(outcomes.map((request) => request.origin)).toEqual([null, null, 'COMMAND']);
    expect(
      outcomes.map((request) => announcedStatuses(h.allEffects(), request.requestId).at(-1)),
    ).toEqual(['REVIEWED_NO_CHANGE', 'DECLINED', 'VERIFIED']);
    expect(h.book.closed.map((entry) => entry.request.status)).toEqual([
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'VERIFIED',
    ]);
    expect(h.book.open).toBeNull();
  });
});
