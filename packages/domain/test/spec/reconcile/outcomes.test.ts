/*
 * Request kinds and outcomes, written from the request cards, states and reconciliation rules of
 * the specification and from the reconciliation contract. The approved bread removal sets bread to
 * zero once and keeps a tombstone; a price review closed with no change changes nothing and is
 * never verified, and a change to its line never proves the cashier reviewed the price; the rice
 * discount review applies the fixture offer once, by command or by hand, and reports the exact
 * discount observed; a decline is final; a discount review without a fixture offer adds no
 * discount; verified, reviewed, declined and failed outcomes are distinct, and each status change
 * is announced once.
 */
import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import {
  BREAD,
  CHANGE_TO_ONE,
  COFFEE,
  RICE,
  ServerModel,
  TEA,
  deepCopy,
  expectApplied,
  fixtureOfferPaise,
  must,
  observedIn,
  priceOf,
} from './reconcile-harness.js';

describe('[T10] remove bread', () => {
  test('[T10] the approved removal sets bread to zero once, keeps a tombstone, lowers the total by exactly the bread line amount, and is VERIFIED by the command', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(BREAD, { kind: 'remove' });
    const bread = h.line(BREAD);
    expect(priceOf(BREAD)).toBe(10_000);
    expect(bread).toMatchObject({ quantity: 1, extendedNetPaise: 10_000 });
    expect(h.basket.totalPaise).toBe(114_000);

    const { commands } = h.approve(requestId);
    await h.settle();

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'SetQuantity',
      lineId: bread.lineId,
      expectedLineVersion: bread.version,
      absoluteQuantity: 0,
      requestId,
    });
    const tombstone = h.lineById(bread.lineId);
    expect(tombstone).toMatchObject({
      quantity: 0,
      version: bread.version + 1,
      discountPaise: 0,
      extendedNetPaise: 0,
    });
    expect(h.basket.lines.filter((line) => line.sku === BREAD)).toEqual([tombstone]);
    expect(h.basket.totalPaise).toBe(104_000);
    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(h.basket, bread.lineId),
    });
    expect(h.request(requestId).observed?.quantity).toBe(0);
    expect(h.bench.register.writes).toEqual(commands);

    await h.expectNoRetry(requestId);
    expect(h.basket.totalPaise, 'removed once').toBe(104_000);
    expect(h.lineById(bread.lineId)).toEqual(tombstone);
  });
});

describe('[T10] a price review with no change', () => {
  test('[T10] a price review cannot be approved, closes as REVIEWED_NO_CHANGE with no write and the bill unchanged, and is never VERIFIED, even after a later change to its line', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(COFFEE, { kind: 'priceReview' });
    const coffee = h.line(COFFEE);
    const before = deepCopy(h.basket);
    const book = deepCopy(h.book);

    const approval = h.approve(requestId);
    expect(approval.step).toMatchObject({ outcome: 'rejected', reason: 'notAllowed' });
    expect(approval.commands).toEqual([]);
    expect(h.book).toEqual(book);

    expectApplied(h.closeReview(requestId), 'Reviewed, no change');
    expect(h.request(requestId)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
      commandId: null,
      origin: null,
      failedReason: null,
    });
    expect(h.basket).toEqual(before);
    expect(h.faulty.received).toEqual([]);

    // A later change to its line.
    await h.cashierSet(COFFEE, 1);
    expect(h.lineById(coffee.lineId).quantity).toBe(1);
    expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
    await h.finish();
    expect(h.status(requestId)).toBe('REVIEWED_NO_CHANGE');
    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.requestCommands).toEqual([]);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'REVIEWED_NO_CHANGE']);
    expect(h.announcedStatuses(requestId)).toEqual(['QUEUED', 'DELIVERED', 'REVIEWED_NO_CHANGE']);
  });

  test('[F07] a change to the line under an open price review never verifies it: the review is STALE, because a line change does not prove the cashier reviewed the price', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(COFFEE, { kind: 'priceReview' });
    const coffee = h.line(COFFEE);

    await h.cashierSet(COFFEE, 1);

    expect(h.verdictsFor(requestId).map(({ verdict }) => verdict)).toEqual([
      { verdict: 'stale', observed: observedIn(h.basket, coffee.lineId) },
    ]);
    expect(h.request(requestId)).toMatchObject({ status: 'STALE', origin: null });
    await h.finish();
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'STALE']);
    expect(h.writesFor(requestId)).toEqual([]);
  });
});

describe('[T10] the rice discount review', () => {
  test('[T10] the approved rice review applies the fixture offer of 4000 paise once, is VERIFIED by the command with the observed discount, and lowers the total by exactly 4000', async () => {
    const h = new ServerModel();
    expect(fixtureOfferPaise(RICE)).toBe(4_000);
    const { requestId } = h.open(RICE, { kind: 'discountReview' }, { offer: 4_000 });
    const rice = h.line(RICE);
    expect(rice.discountPaise).toBe(0);
    expect(h.basket.totalPaise).toBe(114_000);

    const { commands } = h.approve(requestId);
    await h.settle();

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'ApplyRiceOffer',
      lineId: rice.lineId,
      expectedLineVersion: rice.version,
      requestId,
    });
    expect(h.line(RICE)).toMatchObject({
      lineId: rice.lineId,
      discountPaise: 4_000,
      version: rice.version + 1,
    });
    expect(h.basket.totalPaise).toBe(110_000);
    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(h.basket, rice.lineId),
    });
    expect(h.request(requestId).observed?.discountPaise).toBe(4_000);

    await h.expectNoRetry(requestId);
    expect(h.line(RICE).discountPaise, 'applied once').toBe(4_000);
    expect(h.basket.totalPaise).toBe(110_000);
  });

  test('[F07] the rice offer applied by hand before approval verifies the review by hand, with the exact discount observed on the register', async () => {
    const h = new ServerModel();
    const { requestId, version } = h.open(RICE, { kind: 'discountReview' }, { offer: 4_000 });
    const rice = h.line(RICE);

    await h.cashierRiceOffer();

    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
      commandId: null,
      observed: observedIn(h.basket, rice.lineId),
    });
    expect(h.request(requestId).observed?.discountPaise).toBe(h.line(RICE).discountPaise);
    expect(h.request(requestId).observed?.discountPaise).toBe(4_000);
    h.expectApprovalRefused(requestId, version);
    await h.finish();
    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.line(RICE).discountPaise, 'applied once').toBe(4_000);
    expect(h.basket.totalPaise).toBe(110_000);
  });
});

describe('[T10] a decline', () => {
  test('[T10] a declined request is DECLINED with no write, and a later reconcile settles nothing, even after a change by hand that would meet it', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const before = deepCopy(h.basket);

    expectApplied(h.decline(requestId), 'Decline');

    expect(h.request(requestId)).toMatchObject({
      status: 'DECLINED',
      decision: 'declined',
      commandId: null,
      origin: null,
    });
    expect(h.basket).toEqual(before);
    const declined = deepCopy(h.entry(requestId));

    await h.cashierSet(COFFEE, 1);
    expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
    await h.finish();
    expect(h.entry(requestId)).toEqual(declined);
    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.requestCommands).toEqual([]);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'DECLINED']);
  });
});

describe('[T10] another offer without supporting data', () => {
  test('[T10] a discount review of an item with no fixture offer cannot be approved, closes as REVIEWED_NO_CHANGE, adds no discount and is never VERIFIED', async () => {
    const h = new ServerModel();
    expect(fixtureOfferPaise(TEA)).toBeNull();
    const { requestId } = h.open(TEA, { kind: 'discountReview' }, { offer: null });
    const before = deepCopy(h.basket);

    const approval = h.approve(requestId);
    expect(approval.step).toMatchObject({ outcome: 'rejected', reason: 'notAllowed' });
    expect(approval.commands).toEqual([]);

    expectApplied(h.closeReview(requestId), 'Reviewed, no change');
    expect(h.request(requestId)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
      origin: null,
    });
    expect(h.basket).toEqual(before);
    expect(h.basket.lines.map((line) => line.discountPaise)).toEqual(h.basket.lines.map(() => 0));
    expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
    await h.finish();
    expect(h.faulty.received).toEqual([]);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'REVIEWED_NO_CHANGE']);
  });
});

interface Outcome {
  readonly h: ServerModel;
  readonly request: Request;
}

/** Bread removed by the approved command. */
async function verifiedOutcome(): Promise<Outcome> {
  const h = new ServerModel();
  const { requestId } = h.open(BREAD, { kind: 'remove' });
  h.approve(requestId);
  await h.finish();
  return { h, request: h.request(requestId) };
}

/** A price review closed with no change. */
async function reviewedOutcome(): Promise<Outcome> {
  const h = new ServerModel();
  const { requestId } = h.open(RICE, { kind: 'priceReview' });
  expectApplied(h.closeReview(requestId), 'Reviewed, no change');
  await h.finish();
  return { h, request: h.request(requestId) };
}

/** A coffee request declined. */
async function declinedOutcome(): Promise<Outcome> {
  const h = new ServerModel();
  const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
  expectApplied(h.decline(requestId), 'Decline');
  await h.finish();
  return { h, request: h.request(requestId) };
}

/** A coffee request approved on a basket the register reports closed. */
async function failedOutcome(): Promise<Outcome> {
  const h = new ServerModel({ fault: { kind: 'reject', rejection: 'basketClosed' } });
  const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
  h.approve(requestId);
  await h.finish();
  return { h, request: h.request(requestId) };
}

describe('[T10] distinct outcomes', () => {
  test('[T10] verified, reviewed, declined and failed outcomes are distinct: each its own status and decision, only VERIFIED with an origin, FAILED with its reason, and each status change announced once', async () => {
    const outcomes = [
      await verifiedOutcome(),
      await reviewedOutcome(),
      await declinedOutcome(),
      await failedOutcome(),
    ];
    const requests = outcomes.map(({ request }) => request);

    expect(requests.map(({ status }) => status)).toEqual([
      'VERIFIED',
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'FAILED',
    ]);
    expect(requests.map(({ decision }) => decision)).toEqual([
      'approved',
      'reviewedNoChange',
      'declined',
      'approved',
    ]);
    expect(new Set(requests.slice(0, 3).map(({ decision }) => decision)).size).toBe(3);
    expect(requests.map(({ origin }) => origin)).toEqual(['COMMAND', null, null, null]);
    expect(requests.map(({ failedReason }) => failedReason)).toEqual([
      null,
      null,
      null,
      'basketClosed',
    ]);

    for (const { h, request } of outcomes) {
      const changes = h.statusesOf(request.requestId);
      expect(new Set(changes).size, `${request.status}: each status once`).toBe(changes.length);
      expect(
        h.announcedStatuses(request.requestId),
        `${request.status}: every status change but the approval is announced, once`,
      ).toEqual(changes.filter((status) => status !== 'APPROVED_PENDING'));
      expect(must(changes.at(-1), 'the last status')).toBe(request.status);
    }
  });
});
