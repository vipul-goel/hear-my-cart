/*
 * Races and stale targets, written from the race and reconciliation rules of the specification
 * and from the reconciliation contract. A manual fix of the target before approval closes the
 * request as VERIFIED with a manual origin and invalidates the queued approval, with no write for
 * the request; for a removal, the cashier removing the line by hand is that fix, and a line
 * re-added afterwards is a different line; a quantity request whose line is removed and re-added
 * is STALE, never verified by the new line; a fix by hand that reaches the register before the
 * approved command leaves the command rejected and changing nothing, and the request VERIFIED with
 * a manual origin when the line meets it, STALE otherwise; a third quantity makes the request
 * STALE; an unrelated scan changes the basket revision and leaves the request valid.
 */
import type { RequestStatus, VerifiedOrigin } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { classifyRejection } from '../../../src/commands/index.js';
import type { LedgerRecord } from '../../../src/executor/api.js';
import type { Proposal } from '../../../src/requests/api.js';
import {
  BREAD,
  CHANGE_TO_ONE,
  COFFEE,
  RICE,
  ServerModel,
  TEA,
  deepCopy,
  must,
  observedIn,
  type UnapprovedStatus,
} from './reconcile-harness.js';

/** The statuses a request passes through to reach an unapproved open status. */
const STATUSES_TO: Record<UnapprovedStatus, RequestStatus[]> = {
  QUEUED: ['QUEUED'],
  DELIVERED: ['QUEUED', 'DELIVERED'],
  DISCUSS: ['QUEUED', 'DELIVERED', 'DISCUSS'],
};

describe('[T09] a manual fix before approval', () => {
  test.each<UnapprovedStatus>(['QUEUED', 'DELIVERED', 'DISCUSS'])(
    '[T09] coffee set to one by hand while a coffee 2 to 1 request is %s: VERIFIED by hand and announced, the earlier approval refused, coffee left at one, and no write for the request',
    async (status) => {
      const h = new ServerModel();
      const { requestId, version } = h.open(COFFEE, CHANGE_TO_ONE, { status });
      const coffee = h.line(COFFEE);

      const record = await h.cashierSet(COFFEE, 1);

      const fixed = h.lineById(coffee.lineId);
      expect(record).toEqual({ outcome: 'applied', revision: h.basket.revision });
      expect(fixed).toMatchObject({ quantity: 1, version: coffee.version + 1 });
      const verified = h.request(requestId);
      expect(verified).toMatchObject({
        status: 'VERIFIED',
        origin: 'MANUAL',
        commandId: null,
        observed: observedIn(h.basket, coffee.lineId),
      });
      expect(verified.observed?.quantity).toBe(1);
      // "Your bill already shows one."
      expect(h.heardStatus(requestId, 'VERIFIED')).toEqual([
        { at: h.now(), to: h.target(), announcement: { kind: 'requestStatus', request: verified } },
      ]);

      // The cashier's Change to 1, made against the version the card showed, arrives after.
      h.expectApprovalRefused(requestId, version);
      await h.finish();

      expect(h.line(COFFEE), 'coffee stays at one, not zero').toEqual(fixed);
      expect(h.basket.totalPaise).toBe(90_000);
      expect(h.writesFor(requestId)).toEqual([]);
      expect(h.requestCommands).toEqual([]);
      expect(h.bench.register.writes).toHaveLength(1);
      expect(h.statusesOf(requestId)).toEqual([...STATUSES_TO[status], 'VERIFIED']);
      expect(h.announcedStatuses(requestId)).toEqual([...STATUSES_TO[status], 'VERIFIED']);
    },
  );

  test('[T09] bread removed by hand before approval: VERIFIED by hand, the original line a tombstone, and bread scanned again is a new line the closed request never touches', async () => {
    const h = new ServerModel();
    const { requestId, version } = h.open(BREAD, { kind: 'remove' });
    const bread = h.line(BREAD);

    await h.cashierSet(BREAD, 0);

    const tombstone = h.lineById(bread.lineId);
    expect(tombstone).toMatchObject({ quantity: 0, version: bread.version + 1 });
    const verified = h.request(requestId);
    expect(verified).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
      commandId: null,
      observed: observedIn(h.basket, bread.lineId),
    });
    expect(verified.observed?.quantity).toBe(0);
    expect(h.heardStatus(requestId, 'VERIFIED').map(({ to }) => to)).toEqual([h.target()]);

    const closed = deepCopy(h.entry(requestId));
    const book = deepCopy(h.book);
    await h.cashierScan(BREAD);

    const readded = h.line(BREAD);
    expect(readded.lineId).not.toBe(bread.lineId);
    expect(readded.quantity).toBe(1);
    expect(h.lineById(bread.lineId)).toEqual(tombstone);
    // The closed request: no change, no write, and a later reconcile settles nothing.
    expect(h.book).toEqual(book);
    expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
    expect(h.entry(requestId)).toEqual(closed);
    h.expectApprovalRefused(requestId, version);
    await h.finish();

    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.requestCommands).toEqual([]);
    expect(h.line(BREAD)).toEqual(readded);
    expect(h.lineById(bread.lineId)).toEqual(tombstone);
    expect(h.basket.totalPaise).toBe(114_000);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
  });
});

describe('[T09] remove and re-add under a quantity request', () => {
  test('[T09] coffee removed by hand and scanned again while a coffee 2 to 1 request is open: STALE, never VERIFIED, and the re-added line is not the original', async () => {
    const h = new ServerModel();
    const { requestId, version } = h.open(COFFEE, CHANGE_TO_ONE);
    const original = h.line(COFFEE);

    await h.cashierSet(COFFEE, 0);
    const removed = h.lineById(original.lineId);
    expect(h.request(requestId)).toMatchObject({
      status: 'STALE',
      origin: null,
      observed: observedIn(h.basket, original.lineId),
    });

    await h.cashierScan(COFFEE);
    const readded = h.line(COFFEE);
    expect(readded.lineId).not.toBe(original.lineId);
    expect(readded.quantity, 'the quantity the request asked for, on another line').toBe(1);
    expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
    expect(h.request(requestId).observed).toMatchObject({
      lineVersion: original.version + 1,
      quantity: 0,
    });

    h.expectApprovalRefused(requestId, version);
    await h.finish();
    expect(h.writesFor(requestId), 'no write touches either line for the request').toEqual([]);
    expect(h.requestCommands).toEqual([]);
    expect(h.lineById(original.lineId)).toEqual(removed);
    expect(h.line(COFFEE)).toEqual(readded);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'STALE']);
    expect(h.announcedStatuses(requestId)).toEqual(['QUEUED', 'DELIVERED', 'STALE']);
  });

  test('[T09] coffee removed and scanned again before one reconcile call: the re-added line at quantity one is not the original, and the request is STALE', async () => {
    const h = new ServerModel();
    const { requestId, version } = h.open(COFFEE, CHANGE_TO_ONE);
    const original = h.line(COFFEE);

    await h.withoutReconcile(async () => {
      await h.cashierSet(COFFEE, 0);
      await h.cashierScan(COFFEE);
    });
    expect(h.status(requestId)).toBe('DELIVERED');
    expect(h.verdictsFor(requestId)).toEqual([]);
    const removed = h.lineById(original.lineId);
    const readded = h.line(COFFEE);
    expect(removed.quantity).toBe(0);
    expect(readded.lineId).not.toBe(original.lineId);
    expect(readded.quantity).toBe(1);

    const verdict = h.reconcileOpen();

    expect(verdict).toEqual({ verdict: 'stale', observed: observedIn(h.basket, original.lineId) });
    expect(h.request(requestId)).toMatchObject({
      status: 'STALE',
      origin: null,
      observed: { lineVersion: original.version + 1, quantity: 0 },
    });
    h.expectApprovalRefused(requestId, version);
    await h.finish();
    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.lineById(original.lineId)).toEqual(removed);
    expect(h.line(COFFEE)).toEqual(readded);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'STALE']);
  });
});

interface PendingFixCase {
  readonly name: string;
  readonly sku: string;
  readonly proposal: Proposal;
  readonly offer: number | null;
  /** The cashier's edit by hand of the bound line. */
  readonly fix: (h: ServerModel) => Promise<LedgerRecord>;
  readonly status: 'VERIFIED' | 'STALE';
  readonly origin: VerifiedOrigin | null;
}

const FIXES_WHILE_PENDING: readonly PendingFixCase[] = [
  {
    name: 'coffee 2 to 1, set to one by hand',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 1),
    status: 'VERIFIED',
    origin: 'MANUAL',
  },
  {
    name: 'coffee 2 to 1, set to three by hand',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 3),
    status: 'STALE',
    origin: null,
  },
  {
    name: 'remove bread, removed by hand',
    sku: BREAD,
    proposal: { kind: 'remove' },
    offer: null,
    fix: (h) => h.cashierSet(BREAD, 0),
    status: 'VERIFIED',
    origin: 'MANUAL',
  },
  {
    name: 'rice review, offer applied by hand',
    sku: RICE,
    proposal: { kind: 'discountReview' },
    offer: 4_000,
    fix: (h) => h.cashierRiceOffer(),
    status: 'VERIFIED',
    origin: 'MANUAL',
  },
];

describe('[T09] a manual fix while APPROVED_PENDING', () => {
  test.each(FIXES_WHILE_PENDING)(
    '[T09] $name while APPROVED_PENDING, before the approved command reaches the register: the command is rejected because the line changed and changes nothing, and the request is $status',
    async ({ sku, proposal, offer, fix, status, origin }) => {
      const h = new ServerModel();
      const { requestId } = h.open(sku, proposal, { offer });
      const bound = h.line(sku);
      const { commands } = h.approve(requestId, { hold: true });
      const command = must(commands[0], 'the approved command');
      expect(h.status(requestId)).toBe('APPROVED_PENDING');

      // The cashier's edit reaches the register first.
      await fix(h);
      const edited = h.lineById(bound.lineId);
      const afterEdit = deepCopy(h.basket);
      expect(edited.version).toBe(bound.version + 1);
      // Reconciled after the cashier's write: the approved command has no result yet.
      expect(h.verdictsFor(requestId).map(({ cause, verdict }) => ({ cause, verdict }))).toEqual([
        { cause: 'write', verdict: { verdict: 'pending', reason: 'awaitingResult' } },
      ]);
      expect(h.status(requestId)).toBe('APPROVED_PENDING');

      // Then the approved command.
      const write = h.perform(command);
      await h.settle();

      expect(await write.promise).toEqual({ outcome: 'rejected', rejection: 'lineChanged' });
      expect(classifyRejection('lineChanged')).toBe('lineChanged');
      expect(h.basket, 'the rejected command changed nothing').toEqual(afterEdit);
      expect(h.lineById(bound.lineId), "the cashier's quantity and version").toEqual(edited);
      expect(h.request(requestId)).toMatchObject({
        status,
        origin,
        decision: 'approved',
        failedReason: null,
        observed: observedIn(afterEdit, bound.lineId),
      });
      expect(h.heardStatus(requestId, status).map(({ to }) => to)).toEqual([h.target()]);
      await h.expectNoRetry(requestId);
      expect(h.lineById(bound.lineId)).toEqual(edited);
      expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'APPROVED_PENDING', status]);
    },
  );
});

describe('[T09] a third quantity', () => {
  test('[T09] coffee set to three by hand before approval: STALE and announced, the approval refused, and coffee left at three', async () => {
    const h = new ServerModel();
    const { requestId, version } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);

    await h.cashierSet(COFFEE, 3);

    const three = h.line(COFFEE);
    expect(three).toMatchObject({
      lineId: coffee.lineId,
      quantity: 3,
      version: coffee.version + 1,
    });
    expect(h.request(requestId)).toMatchObject({
      status: 'STALE',
      origin: null,
      observed: observedIn(h.basket, coffee.lineId),
    });
    expect(h.request(requestId).observed?.quantity).toBe(3);
    expect(h.heardStatus(requestId, 'STALE').map(({ to }) => to)).toEqual([h.target()]);

    h.expectApprovalRefused(requestId, version);
    await h.finish();
    expect(h.writesFor(requestId)).toEqual([]);
    expect(h.line(COFFEE)).toEqual(three);
    expect(h.basket.totalPaise).toBe(138_000);
    expect(h.statusesOf(requestId)).toEqual(['QUEUED', 'DELIVERED', 'STALE']);
  });
});

describe('[T09] an unrelated scan', () => {
  test('[T09] a tea scan while the coffee request is open changes the basket revision and settles nothing; the approval still applies and is VERIFIED by the command', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);
    const revision = h.basket.revision;

    await h.cashierScan(TEA);

    expect(h.basket.revision).toBeGreaterThan(revision);
    expect(h.line(TEA).quantity).toBe(2);
    expect(h.line(COFFEE)).toEqual(coffee);
    expect(h.verdictsFor(requestId).map(({ cause, verdict }) => ({ cause, verdict }))).toEqual([
      { cause: 'write', verdict: { verdict: 'pending', reason: 'unchanged' } },
    ]);
    expect(h.status(requestId)).toBe('DELIVERED');

    const { step } = h.approve(requestId);
    expect(step.outcome).toBe('applied');
    await h.settle();

    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(h.basket, coffee.lineId),
    });
    expect(h.line(COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 1 });
    // 114000 + one tea (16000) - one coffee (24000)
    expect(h.basket.totalPaise).toBe(106_000);
    await h.expectNoRetry(requestId);
    expect(h.statusesOf(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
  });
});
