/*
 * Write outcomes, written from the request states, deadlines and reconciliation rules of the
 * specification and from the reconciliation contract. Two seconds after approval without a result
 * the call hears that the register is awaited; ten seconds after approval without a verified
 * commit the request is UNCERTAIN and the call hears it; a write rejected for a reason other than a
 * changed line fails the request with that reason; a lost confirmation is reconciled from a fresh
 * snapshot and the command result; nothing is claimed until a fresh, live snapshot of the
 * request's own basket and generation shows it; the approved command reaches the register once and
 * is never sent again; an UNCERTAIN request blocks Ready.
 */
import type { Basket, FailedReason } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { CommandRejection } from '../../../src/commands/api.js';
import { classifyRejection } from '../../../src/commands/index.js';
import type { PendingReason } from '../../../src/reconcile/api.js';
import type { Proposal } from '../../../src/requests/api.js';
import {
  APPROVED_NOTICE_MS,
  PRE_APPROVAL_EXPIRY_MS,
  UNCERTAIN_AFTER_MS,
} from '../../../src/requests/index.js';
import {
  CHANGE_TO_ONE,
  COFFEE,
  RICE,
  ServerModel,
  TEA,
  deepCopy,
  effectsOf,
  losingRequestWrites,
  must,
  nextGenerationCopy,
  observedIn,
  otherBasketCopy,
  publishedIn,
  staleCopy,
} from './reconcile-harness.js';

describe('[T08] a delayed commit', () => {
  test('[T08] a write delayed past two seconds is announced as awaited once, at two seconds, settles nothing until it commits, then is VERIFIED by the command from the basket it left', async () => {
    const h = new ServerModel({ fault: { kind: 'delay', delayMs: 5_000 } });
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);

    const { commands } = h.approve(requestId);
    const command = must(commands[0], 'the approved command');
    const approvedAt = must(h.request(requestId).timestamps.approvedAt, 'the approval time');
    await h.settle();
    expect(h.writesFor(requestId)).toEqual([command]);
    expect(h.bench.register.writes, 'the register has not received it yet').toEqual([]);

    await h.advanceBy(APPROVED_NOTICE_MS - 1);
    expect(h.waitingNoticesAt(requestId)).toEqual([]);
    await h.advanceBy(1);
    expect(h.waitingNoticesAt(requestId)).toEqual([approvedAt + 2_000]);
    expect(h.heard(requestId).at(-1)).toEqual({
      at: approvedAt + 2_000,
      to: h.target(),
      announcement: { kind: 'approvedWaiting', requestId },
    });

    // A second click while the write is in flight gets the same pending result.
    const repeated = h.executor.execute(command);
    await h.advanceBy(1_000);
    expect(h.reconcileOpen(), 'the write has no result yet').toEqual({
      verdict: 'pending',
      reason: 'awaitingResult',
    });
    await h.advanceBy(1_999);
    expect(h.now()).toBe(approvedAt + 4_999);
    expect(h.status(requestId)).toBe('APPROVED_PENDING');
    expect(h.line(COFFEE)).toEqual(coffee);
    expect(h.verdictsFor(requestId).map(({ verdict }) => verdict.verdict)).toEqual(['pending']);

    await h.advanceBy(1);
    const left = h.basket;
    expect(h.executor.recorded(command.commandId)).toEqual({
      outcome: 'applied',
      revision: left.revision,
    });
    expect(h.line(COFFEE)).toMatchObject({
      lineId: coffee.lineId,
      quantity: 1,
      version: coffee.version + 1,
    });
    const verified = h.request(requestId);
    expect(verified).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      decision: 'approved',
      commandId: command.commandId,
    });
    expect(verified.observed, 'the bound line in the basket the write left').toEqual(
      observedIn(left, coffee.lineId),
    );
    expect(h.verdictsFor(requestId).at(-1)).toMatchObject({ cause: 'write', snapshot: left });
    expect(h.heardStatus(requestId, 'VERIFIED').map(({ at, to }) => ({ at, to }))).toEqual([
      { at: approvedAt + 5_000, to: h.target() },
    ]);
    expect(await repeated).toEqual({ outcome: 'applied', revision: left.revision });

    await h.advanceBy(UNCERTAIN_AFTER_MS);
    expect(h.statusesOf(requestId), 'never UNCERTAIN').toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
    expect(h.announcedStatuses(requestId)).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(h.waitingNoticesAt(requestId)).toEqual([approvedAt + 2_000]);
    await h.expectNoRetry(requestId);
    expect(h.basket.totalPaise).toBe(90_000);
  });

  test('[T08] a write delayed past ten seconds leaves the request UNCERTAIN at ten seconds, announced, and its commit then VERIFIES it by the command', async () => {
    const h = new ServerModel({ fault: { kind: 'delay', delayMs: 15_000 } });
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);
    h.approve(requestId);
    const approvedAt = must(h.request(requestId).timestamps.approvedAt, 'the approval time');

    await h.advanceBy(UNCERTAIN_AFTER_MS - 1);
    expect(h.status(requestId)).toBe('APPROVED_PENDING');
    expect(h.heardStatus(requestId, 'UNCERTAIN')).toEqual([]);
    await h.advanceBy(1);

    expect(h.status(requestId)).toBe('UNCERTAIN');
    // "I can't confirm the change yet."
    expect(h.heardStatus(requestId, 'UNCERTAIN').map(({ at, to }) => ({ at, to }))).toEqual([
      { at: approvedAt + 10_000, to: h.target() },
    ]);
    // Reconciled as it turned UNCERTAIN: the write has no result yet, so nothing settles.
    expect(
      h.verdictsFor(requestId).map(({ cause, status, command, verdict }) => ({
        cause,
        status,
        command,
        verdict,
      })),
    ).toEqual([
      {
        cause: 'uncertain',
        status: 'UNCERTAIN',
        command: null,
        verdict: { verdict: 'pending', reason: 'awaitingResult' },
      },
    ]);
    expect(h.line(COFFEE)).toEqual(coffee);

    await h.advanceBy(4_999);
    expect(h.status(requestId)).toBe('UNCERTAIN');
    await h.advanceBy(1);

    const left = h.basket;
    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(left, coffee.lineId),
    });
    expect(h.line(COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 1 });
    expect(h.statusesOf(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(h.announcedStatuses(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(h.waitingNoticesAt(requestId)).toEqual([approvedAt + 2_000]);
    await h.expectNoRetry(requestId);
  });
});

describe('[T08] UNCERTAIN blocks Ready', () => {
  test('[T08] Ready is refused with requestOpen while the request is UNCERTAIN, and accepted once the commit verifies it', async () => {
    const h = new ServerModel({ fault: { kind: 'delay', delayMs: 15_000 } });
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    h.approve(requestId);
    await h.advanceBy(12_000);
    expect(h.status(requestId)).toBe('UNCERTAIN');

    const blocked = h.ready();

    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(
      publishedIn(effectsOf(blocked)).flatMap((event) =>
        event.kind === 'closeBlocked' ? [{ requestId: event.requestId, ...event.payload }] : [],
      ),
    ).toEqual([{ requestId, action: 'ready' }]);
    expect(h.basket.state).toBe('SCANNING');

    await h.advanceBy(3_000);
    expect(h.status(requestId)).toBe('VERIFIED');
    expect(h.ready().outcome).toBe('applied');
    expect(h.basket.state).toBe('READY');
    await h.expectNoRetry(requestId);
  });
});

interface RejectionCase {
  readonly rejection: CommandRejection;
  /** The reason the request records, as the command contract classifies the rejection. */
  readonly failed: FailedReason;
  readonly sku: string;
  readonly proposal: Proposal;
  readonly offer: number | null;
  /** A later fix by hand that would meet the request. */
  readonly fix: (h: ServerModel) => Promise<unknown>;
}

const REJECTIONS: readonly RejectionCase[] = [
  {
    rejection: 'basketClosed',
    failed: 'basketClosed',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 1),
  },
  {
    rejection: 'staleGeneration',
    failed: 'basketClosed',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 1),
  },
  {
    rejection: 'quantityOutOfRange',
    failed: 'quantityOutOfRange',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 1),
  },
  {
    rejection: 'offerNotApplicable',
    failed: 'offerNotApplicable',
    sku: RICE,
    proposal: { kind: 'discountReview' },
    offer: 4_000,
    fix: (h) => h.cashierRiceOffer(),
  },
  {
    rejection: 'amountUnsafe',
    failed: 'registerRejected',
    sku: COFFEE,
    proposal: CHANGE_TO_ONE,
    offer: null,
    fix: (h) => h.cashierSet(COFFEE, 1),
  },
];

describe('[T08] a forced rejection', () => {
  test.each(REJECTIONS)(
    '[T08] a write rejected with $rejection fails the request with $failed, announced once, never VERIFIED, and leaves the basket unchanged',
    async ({ rejection, failed, sku, proposal, offer, fix }) => {
      const h = new ServerModel();
      const { requestId } = h.open(sku, proposal, { offer });
      const bound = h.line(sku);
      const before = deepCopy(h.basket);
      h.faulty.setFault({ kind: 'reject', rejection });

      const { commands } = h.approve(requestId);
      const command = must(commands[0], 'the approved command');
      await h.settle();

      expect(classifyRejection(rejection)).toBe(failed);
      expect(h.executor.recorded(command.commandId)).toEqual({ outcome: 'rejected', rejection });
      expect(h.verdictsFor(requestId).map(({ verdict }) => verdict)).toEqual([
        { verdict: 'failed', reason: failed },
      ]);
      expect(h.request(requestId)).toMatchObject({
        status: 'FAILED',
        failedReason: failed,
        decision: 'approved',
        origin: null,
      });
      expect(h.heardStatus(requestId, 'FAILED').map(({ to }) => to)).toEqual([h.target()]);
      expect(h.basket).toEqual(before);
      expect(h.bench.register.writes).toEqual([]);

      // The cashier fixes the line by hand afterwards: the failed request is never verified.
      h.faulty.setFault({ kind: 'none' });
      await fix(h);
      expect(h.lineById(bound.lineId).version).toBe(bound.version + 1);
      expect(h.reconcileRequest(requestId)).toEqual({ verdict: 'pending', reason: 'notOpen' });
      await h.expectNoRetry(requestId);
      expect(h.statusesOf(requestId)).toEqual([
        'QUEUED',
        'DELIVERED',
        'APPROVED_PENDING',
        'FAILED',
      ]);
      expect(h.announcedStatuses(requestId)).toEqual(['QUEUED', 'DELIVERED', 'FAILED']);
    },
  );
});

describe('[T08] a lost confirmation', () => {
  test('[T08] a write applied with its confirmation lost settles nothing while APPROVED_PENDING, turns UNCERTAIN at ten seconds, announced, and is reconciled to VERIFIED by the command from the fresh snapshot and the command result', async () => {
    const h = new ServerModel();
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);
    h.faulty.setFault({ kind: 'appliedUnconfirmed' });

    const { commands } = h.approve(requestId);
    const command = must(commands[0], 'the approved command');
    const approvedAt = must(h.request(requestId).timestamps.approvedAt, 'the approval time');
    await h.settle();
    h.faulty.setFault({ kind: 'none' });

    expect(h.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    // The register applied the write, and the basket shows it.
    expect(h.line(COFFEE)).toMatchObject({
      lineId: coffee.lineId,
      quantity: 1,
      version: coffee.version + 1,
    });
    expect(h.basket.totalPaise).toBe(90_000);
    // An unknown result settles nothing while APPROVED_PENDING.
    expect(h.verdictsFor(requestId).map(({ cause, verdict }) => ({ cause, verdict }))).toEqual([
      { cause: 'write', verdict: { verdict: 'pending', reason: 'unconfirmed' } },
    ]);
    await h.advanceBy(5_000);
    expect(h.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unconfirmed' });
    await h.advanceBy(UNCERTAIN_AFTER_MS - 5_000 - 1);
    expect(h.status(requestId)).toBe('APPROVED_PENDING');
    expect(h.waitingNoticesAt(requestId)).toEqual([approvedAt + 2_000]);

    await h.advanceBy(1);

    const fresh = h.basket;
    expect(h.heardStatus(requestId, 'UNCERTAIN').map(({ at, to }) => ({ at, to }))).toEqual([
      { at: approvedAt + 10_000, to: h.target() },
    ]);
    expect(h.verdictsFor(requestId).at(-1)).toMatchObject({
      cause: 'uncertain',
      status: 'UNCERTAIN',
      command: { outcome: 'unknown' },
      verdict: {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observedIn(fresh, coffee.lineId),
      },
    });
    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(fresh, coffee.lineId),
    });
    expect(h.statusesOf(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(h.announcedStatuses(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    await h.expectNoRetry(requestId);
    expect(h.line(COFFEE).quantity, 'one change, not two').toBe(1);
    expect(h.basket.totalPaise).toBe(90_000);
  });

  test('[T08] a write lost before it reached the register stays UNCERTAIN however often it is reconciled, keeps blocking Ready, and is never sent again', async () => {
    const h = new ServerModel({ port: losingRequestWrites });
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);

    const { commands } = h.approve(requestId);
    const command = must(commands[0], 'the approved command');
    await h.settle();
    expect(h.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(h.bench.register.writes).toEqual([]);
    expect(h.line(COFFEE)).toEqual(coffee);

    await h.advanceBy(UNCERTAIN_AFTER_MS);
    expect(h.status(requestId)).toBe('UNCERTAIN');
    expect(h.heardStatus(requestId, 'UNCERTAIN')).toHaveLength(1);

    // Reconciled again and again: after the cashier's own writes, directly, and as time passes.
    await h.cashierScan(TEA);
    await h.cashierScan(TEA);
    for (let call = 0; call < 5; call += 1) {
      expect(h.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unconfirmed' });
    }
    await h.advanceBy(PRE_APPROVAL_EXPIRY_MS);

    const verdicts = h.verdictsFor(requestId);
    expect(verdicts.map(({ cause }) => cause)).toEqual([
      'write',
      'uncertain',
      'write',
      'write',
      'direct',
      'direct',
      'direct',
      'direct',
      'direct',
    ]);
    for (const { verdict } of verdicts) {
      expect(verdict).toEqual({ verdict: 'pending', reason: 'unconfirmed' });
    }
    expect(h.status(requestId)).toBe('UNCERTAIN');
    expect(h.lineById(coffee.lineId)).toEqual(coffee);
    expect(h.ready()).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });

    await h.expectNoRetry(requestId);
    expect(h.status(requestId)).toBe('UNCERTAIN');
    expect(h.statusesOf(requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'UNCERTAIN',
    ]);
    expect(h.bench.register.writes.map(({ requestId: carried }) => carried)).toEqual([null, null]);
  });
});

interface UnmatchedCase {
  readonly name: string;
  readonly reason: PendingReason;
  /** The server's copy of the register, chosen just before the approval. */
  readonly view: (h: ServerModel) => (basket: Basket) => Basket;
}

const UNMATCHED: readonly UnmatchedCase[] = [
  { name: 'the source stale', reason: 'sourceStale', view: () => staleCopy },
  {
    name: 'a snapshot older than the applied write',
    reason: 'snapshotBehind',
    view: (h) => {
      const older = h.basket;
      return () => older;
    },
  },
  { name: 'a snapshot of another basket', reason: 'otherBasket', view: () => otherBasketCopy },
  {
    name: 'a snapshot of another generation',
    reason: 'otherBasket',
    view: () => nextGenerationCopy,
  },
];

describe('[T08] no claim of success until a matched snapshot', () => {
  test.each(UNMATCHED)(
    '[T08] with $name, the applied write settles nothing; the request is then VERIFIED from the fresh, live snapshot of its own generation',
    async ({ reason, view }) => {
      const h = new ServerModel();
      const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
      const coffee = h.line(COFFEE);
      h.viewAs(view(h));

      const { commands } = h.approve(requestId);
      const command = must(commands[0], 'the approved command');
      await h.settle();

      // The register shows the change and the ledger says it applied, but the snapshot the server
      // holds is not a fresh, live snapshot of the request's own basket and generation.
      expect(h.executor.recorded(command.commandId)).toEqual({
        outcome: 'applied',
        revision: h.basket.revision,
      });
      expect(h.line(COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 1 });
      expect(h.verdictsFor(requestId).map(({ cause, verdict }) => ({ cause, verdict }))).toEqual([
        { cause: 'write', verdict: { verdict: 'pending', reason } },
      ]);

      // Another write is reconciled with the same kind of snapshot: still nothing settles.
      await h.cashierScan(TEA);
      expect(h.verdictsFor(requestId).at(-1)?.verdict).toEqual({ verdict: 'pending', reason });
      await h.advanceBy(UNCERTAIN_AFTER_MS - 1);
      expect(h.status(requestId)).toBe('APPROVED_PENDING');
      expect(h.heardStatus(requestId, 'VERIFIED')).toEqual([]);

      // From now on the server holds the fresh, live snapshot of the request's own generation. Ten
      // seconds after approval the request turns UNCERTAIN and is reconciled from that snapshot
      // and the command result.
      h.viewLive();
      await h.advanceBy(1);

      const fresh = h.basket;
      expect(h.verdictsFor(requestId).at(-1)).toMatchObject({
        cause: 'uncertain',
        snapshot: fresh,
        verdict: { verdict: 'verified', origin: 'COMMAND' },
      });
      expect(h.request(requestId)).toMatchObject({
        status: 'VERIFIED',
        origin: 'COMMAND',
        observed: observedIn(fresh, coffee.lineId),
      });
      expect(h.statusesOf(requestId)).toEqual([
        'QUEUED',
        'DELIVERED',
        'APPROVED_PENDING',
        'UNCERTAIN',
        'VERIFIED',
      ]);
      await h.expectNoRetry(requestId);
    },
  );

  test('[T08] an older snapshot that shows the requested quantity from before the request never verifies it', async () => {
    const h = new ServerModel();
    await h.cashierSet(COFFEE, 1);
    const earlier = h.basket;
    await h.cashierSet(COFFEE, 2);
    const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
    const coffee = h.line(COFFEE);
    const old = must(
      earlier.lines.find((line) => line.lineId === coffee.lineId),
      'coffee in the earlier snapshot',
    );
    expect(old.quantity).toBe(1);
    expect(old.version).toBeLessThan(coffee.version);
    expect(h.request(requestId).expected).toMatchObject({
      lineVersion: coffee.version,
      quantity: 2,
    });

    expect(h.reconcileOpen(earlier)).toEqual({ verdict: 'pending', reason: 'snapshotBehind' });
    expect(h.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unchanged' });
    expect(h.status(requestId)).toBe('DELIVERED');
    expect(h.heardStatus(requestId, 'VERIFIED')).toEqual([]);

    // Once approved, the command's write verifies it, from the basket that write left.
    h.approve(requestId);
    await h.settle();
    expect(h.request(requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observedIn(h.basket, coffee.lineId),
    });
    expect(h.request(requestId).observed?.lineVersion).toBe(coffee.version + 1);
    await h.expectNoRetry(requestId);
  });
});
