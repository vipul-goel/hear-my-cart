/*
 * A stale register source, written from the reconciliation and freshness rules of the
 * specification, the fail-closed principle and the reconciliation contract. A commit result that
 * arrives while the source is stale gives no VERIFIED claim until a fresh snapshot from a live
 * source meets the postcondition. With every other piece of evidence complete (the request's own
 * basket and generation, the bound line past its expected version and meeting the request, the
 * ledger saying the write applied), a stale source, by the health given with the snapshot or by
 * the snapshot's own field, gives pending with sourceStale, and the same evidence from a live
 * source verifies. Through the server model, the register stops its heartbeats, the source turns
 * stale fifteen seconds after the last one, and the request settles nothing, after writes, on
 * turning UNCERTAIN, when asked or as time passes, until the heartbeats resume and the source is
 * live again.
 */
import type { FailedReason, RequestStatus, VerifiedOrigin } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { LedgerRecord } from '../../../src/executor/api.js';
import type { ReconcileInput, Verdict } from '../../../src/reconcile/api.js';
import { reconcile } from '../../../src/reconcile/index.js';
import { APPROVED_NOTICE_MS, UNCERTAIN_AFTER_MS } from '../../../src/requests/index.js';
import type { Fault } from '../../../src/testing/index.js';
import {
  CHANGE_TO_ONE,
  COFFEE,
  STALE_AFTER_MS,
  ServerModel,
  TEA,
  must,
  observedIn,
  staleCopy,
  type ReconcileCause,
} from './reconcile-harness.js';

/**
 * The register stops its heartbeats on a source that has just started, as each scenario here
 * does: the source stays live until fifteen seconds pass without a heartbeat, and is stale then.
 */
async function missHeartbeats(h: ServerModel): Promise<void> {
  h.stopHeartbeats();
  await h.advanceBy(STALE_AFTER_MS - 1);
  expect(h.sourceHealth, 'just short of fifteen seconds without a heartbeat').toBe('live');
  await h.advanceBy(1);
  expect(h.sourceHealth, 'fifteen seconds without a heartbeat').toBe('stale');
  expect(h.sourceHealthChanges()).toEqual(['stale']);
}

describe('[T08] a stale source with every other piece of evidence complete', () => {
  test.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T08] a request %s whose approved write applied: a stale source given with the snapshot that shows the change gives pending with sourceStale, never VERIFIED; the same evidence from a live source verifies; a live source with a snapshot that says stale is sourceStale too',
    async (status) => {
      const h = new ServerModel();
      const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
      const coffee = h.line(COFFEE);
      await missHeartbeats(h);

      h.approve(requestId);
      await h.settle();
      if (status === 'UNCERTAIN') await h.advanceBy(UNCERTAIN_AFTER_MS);
      expect(h.status(requestId)).toBe(status);

      // Every other piece of evidence is there.
      const entry = h.entry(requestId);
      const snapshot = h.basket;
      const commandId = must(entry.request.commandId, 'the approved command ID');
      const command = must(h.executor.recorded(commandId), 'the ledger record of the command');
      expect(command, 'the ledger says the write applied').toEqual({
        outcome: 'applied',
        revision: snapshot.revision,
      });
      expect(
        { basketId: snapshot.id, generation: snapshot.generation },
        "the request's own basket and generation",
      ).toEqual({ basketId: h.book.basketId, generation: h.book.generation });
      expect(snapshot.sourceHealth, "the snapshot's own field").toBe('live');
      expect(entry.request.expected).toMatchObject({ lineVersion: coffee.version, quantity: 2 });
      const bound = observedIn(snapshot, coffee.lineId);
      expect(bound, 'the bound line past its expected version, meeting the request').toMatchObject({
        lineVersion: coffee.version + 1,
        quantity: 1,
      });

      // The model gave the stale source with every snapshot so far, and nothing settled.
      const causes: ReconcileCause[] = status === 'UNCERTAIN' ? ['write', 'uncertain'] : ['write'];
      expect(h.verdictsFor(requestId).map(({ cause }) => cause)).toEqual(causes);
      for (const record of h.verdictsFor(requestId)) {
        expect(record).toMatchObject({
          sourceHealth: 'stale',
          verdict: { verdict: 'pending', reason: 'sourceStale' },
        });
      }
      expect(h.heardStatus(requestId, 'VERIFIED')).toEqual([]);

      const stale: ReconcileInput = { entry, snapshot, command, sourceHealth: 'stale' };
      const sourceStale: Verdict = { verdict: 'pending', reason: 'sourceStale' };
      expect(reconcile(stale), 'a stale source given with the snapshot').toEqual(sourceStale);
      expect(reconcile({ ...stale, sourceHealth: 'live' }), 'the same from a live source').toEqual({
        verdict: 'verified',
        origin: 'COMMAND',
        observed: bound,
      });
      expect(
        reconcile({ ...stale, sourceHealth: 'live', snapshot: staleCopy(snapshot) }),
        'a live source given with a snapshot that says stale',
      ).toEqual(sourceStale);
      expect(
        reconcile({ ...stale, snapshot: staleCopy(snapshot) }),
        'a stale source given with a snapshot that says stale',
      ).toEqual(sourceStale);
      expect(h.status(requestId)).toBe(status);

      // The heartbeats resume, and the model's reconcile then verifies it by the command.
      h.resumeHeartbeats();
      expect(h.request(requestId)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      await h.expectNoRetry(requestId);
    },
  );
});

interface StaleFlowCase {
  readonly name: string;
  /** The register's fault for the approved write only. */
  readonly fault: Fault;
  /** What the ledger records for the approved write. */
  readonly recorded: LedgerRecord['outcome'];
  /** How long after the approval the source stays stale. */
  readonly staleForMs: number;
  /** The request's status once that time has passed, the source still stale. */
  readonly waiting: 'APPROVED_PENDING' | 'UNCERTAIN';
  /** What the request settles to once the source is live again. */
  readonly status: Extract<RequestStatus, 'VERIFIED' | 'FAILED'>;
  readonly settlement: Partial<Verdict>;
  readonly origin: VerifiedOrigin | null;
  readonly failedReason: FailedReason | null;
  /** The bound coffee line's quantity at the end. */
  readonly coffee: number;
}

const STALE_FLOWS: readonly StaleFlowCase[] = [
  {
    name: 'the approved write applies, and the source is live again three seconds later',
    fault: { kind: 'none' },
    recorded: 'applied',
    staleForMs: 3_000,
    waiting: 'APPROVED_PENDING',
    status: 'VERIFIED',
    settlement: { verdict: 'verified', origin: 'COMMAND' },
    origin: 'COMMAND',
    failedReason: null,
    coffee: 1,
  },
  {
    name: 'the approved write applies, and the source stays stale past ten seconds',
    fault: { kind: 'none' },
    recorded: 'applied',
    staleForMs: 30_000,
    waiting: 'UNCERTAIN',
    status: 'VERIFIED',
    settlement: { verdict: 'verified', origin: 'COMMAND' },
    origin: 'COMMAND',
    failedReason: null,
    coffee: 1,
  },
  {
    name: 'the approved write applies with its confirmation lost',
    fault: { kind: 'appliedUnconfirmed' },
    recorded: 'unknown',
    staleForMs: 30_000,
    waiting: 'UNCERTAIN',
    status: 'VERIFIED',
    settlement: { verdict: 'verified', origin: 'COMMAND' },
    origin: 'COMMAND',
    failedReason: null,
    coffee: 1,
  },
  {
    name: 'the approved write is rejected because the basket is closed',
    fault: { kind: 'reject', rejection: 'basketClosed' },
    recorded: 'rejected',
    staleForMs: 3_000,
    waiting: 'APPROVED_PENDING',
    status: 'FAILED',
    settlement: { verdict: 'failed', reason: 'basketClosed' },
    origin: null,
    failedReason: 'basketClosed',
    coffee: 2,
  },
];

describe('[T08] a request whose source is stale settles nothing until the source is live again', () => {
  test.each(STALE_FLOWS)(
    '[T08] $name while the source is stale: nothing settles after writes, on turning UNCERTAIN, when asked or as time passes, and once the heartbeats resume the request is $status',
    async ({
      fault,
      recorded,
      staleForMs,
      waiting,
      status,
      settlement,
      origin,
      failedReason,
      coffee,
    }) => {
      const h = new ServerModel();
      const { requestId } = h.open(COFFEE, CHANGE_TO_ONE);
      const bound = h.line(COFFEE);
      await missHeartbeats(h);

      // The cashier approves; the write reaches the register while the source is stale.
      h.faulty.setFault(fault);
      const { commands } = h.approve(requestId);
      const command = must(commands[0], 'the approved command');
      const approvedAt = must(h.request(requestId).timestamps.approvedAt, 'the approval time');
      await h.settle();
      h.faulty.setFault({ kind: 'none' });
      expect(h.executor.recorded(command.commandId)?.outcome).toBe(recorded);
      expect(h.writesFor(requestId)).toEqual([command]);

      // An unrelated scan, a direct reconcile and time passing: nothing settles.
      await h.cashierScan(TEA);
      expect(h.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'sourceStale' });
      await h.advanceBy(staleForMs);

      expect(h.sourceHealth).toBe('stale');
      expect(h.status(requestId)).toBe(waiting);
      const causes: ReconcileCause[] = ['write', 'write', 'direct'];
      const statuses: RequestStatus[] = ['QUEUED', 'DELIVERED', 'APPROVED_PENDING'];
      if (waiting === 'UNCERTAIN') {
        causes.push('uncertain');
        statuses.push('UNCERTAIN');
      }
      const whileStale = h.verdictsFor(requestId);
      expect(whileStale.map(({ cause }) => cause)).toEqual(causes);
      for (const record of whileStale) {
        expect(record).toMatchObject({
          sourceHealth: 'stale',
          verdict: { verdict: 'pending', reason: 'sourceStale' },
        });
      }
      expect(h.statusesOf(requestId)).toEqual(statuses);
      // "Approved. I'm waiting for the register."
      expect(h.waitingNoticesAt(requestId)).toEqual([approvedAt + APPROVED_NOTICE_MS]);
      expect(h.heardStatus(requestId, status)).toEqual([]);

      // The heartbeats resume: the source is live again, and the request is reconciled at once.
      h.resumeHeartbeats();
      const backAt = h.now();
      expect(h.sourceHealth).toBe('live');
      expect(h.sourceHealthChanges()).toEqual(['stale', 'live']);
      expect(h.verdictsFor(requestId).at(-1)).toMatchObject({
        at: backAt,
        cause: 'sourceLive',
        sourceHealth: 'live',
        snapshot: h.basket,
        verdict: settlement,
      });
      expect(h.request(requestId)).toMatchObject({
        status,
        origin,
        failedReason,
        decision: 'approved',
      });
      expect(h.statusesOf(requestId)).toEqual([...statuses, status]);
      expect(h.heardStatus(requestId, status).map(({ at, to }) => ({ at, to }))).toEqual([
        { at: backAt, to: h.target() },
      ]);
      expect(h.lineById(bound.lineId).quantity).toBe(coffee);
      await h.expectNoRetry(requestId);
      expect(h.status(requestId)).toBe(status);
    },
  );
});
