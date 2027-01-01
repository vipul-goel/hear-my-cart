import type { CommandResult, Request } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS, classifyRejection } from '@hear-my-cart/domain/commands';
import { describe, expect, it } from 'vitest';

import { createFaultSwitch } from '../faults.js';
import type { CommitFault } from '../ports.js';
import { lineChange } from '../requests/test-support.js';
import { COFFEE, LANE_A, TEA, callHandle, createBench, type Bench } from './test-support.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL = callHandle('call-a');

/** A lane with the sample loaded, a linked call, and a request to set the coffee to one. */
async function withRequest(bench: Bench): Promise<Request> {
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
  bench.linkCall(LANE_A, CALL);
  return bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
}

function status(bench: Bench, request: Request): string {
  return bench.request(LANE_A, request.requestId).status;
}

function notices(bench: Bench): number {
  return bench.heard(CALL).filter((announcement) => announcement.kind === 'approvedWaiting').length;
}

describe('[T08] an approved write whose outcome is not confirmed', () => {
  it('[T08] a lost write gives the 2 s notice, then UNCERTAIN at 10 s, and is never sent again', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const reads = bench.faults.commitReads(LANE_A);
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.advance(1_999);
    expect(notices(bench)).toBe(0);
    await bench.advance(1);
    expect(notices(bench)).toBe(1);
    await bench.advance(7_999);
    expect(status(bench, request)).toBe('APPROVED_PENDING');
    await bench.advance(1);
    expect(status(bench, request)).toBe('UNCERTAIN');
    await bench.advance(600_000);
    expect(status(bench, request)).toBe('UNCERTAIN');
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);

    // Only a committed basket that meets the request settles it.
    bench.faults.clear(LANE_A);
    const coffee = bench.line(LANE_A, COFFEE);
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { quantity: 1 },
    });
  });

  it('[T08] a write applied without confirmation is VERIFIED only at UNCERTAIN, from the committed basket', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const reads = bench.faults.commitReads(LANE_A);
    bench.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.settle();
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    await bench.advance(2_000);
    expect(notices(bench)).toBe(1);
    await bench.advance(7_999);
    expect(status(bench, request)).toBe('APPROVED_PENDING');
    await bench.advance(1);
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(bench.request(LANE_A, request.requestId).origin).toBe('COMMAND');
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
  });

  it('[T08] a write delayed past 10 s does not hold up the notice or UNCERTAIN, and is VERIFIED when it commits', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const reads = bench.faults.commitReads(LANE_A);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.advance(2_000);
    expect(notices(bench)).toBe(1);
    await bench.advance(8_000);
    expect(status(bench, request)).toBe('UNCERTAIN');
    // A later write of the lane waits behind the delayed one in the serial queue.
    bench.faults.clear(LANE_A);
    let scanned: CommandResult | null = null;
    void bench.actNow(LANE_A, { type: 'Scan', sku: TEA }).then((result) => {
      scanned = result;
    });
    await bench.advance(19_999);
    expect(status(bench, request)).toBe('UNCERTAIN');
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
    expect(scanned).toBeNull();
    await bench.advance(1);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
    });
    expect(scanned).toEqual(APPLIED);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 2);
  });

  it('[T08] a delay under 10 s gives the notice and VERIFIED, with no UNCERTAIN', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 4_000 });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.advance(3_999);
    expect(notices(bench)).toBe(1);
    expect(status(bench, request)).toBe('APPROVED_PENDING');
    await bench.advance(1);
    expect(status(bench, request)).toBe('VERIFIED');
    await bench.advance(600_000);
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
  });
});

describe('[T08] a definite rejection of an approved write', () => {
  const failing = COMMAND_REJECTIONS.filter(
    (rejection) => classifyRejection(rejection) !== 'lineChanged',
  );

  it.each(failing)(
    '[T08] a write the register refuses %s ends FAILED with the reason the domain classifies',
    async (rejection) => {
      const bench = createBench();
      const request = await withRequest(bench);
      const reads = bench.faults.commitReads(LANE_A);
      bench.faults.setCommitFault(LANE_A, { kind: 'reject', rejection });

      expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
      await bench.settle();
      expect(bench.request(LANE_A, request.requestId)).toMatchObject({
        status: 'FAILED',
        failedReason: classifyRejection(rejection),
      });
      await bench.advance(600_000);
      expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
        'QUEUED',
        'APPROVED_PENDING',
        'FAILED',
      ]);
      expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
      expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
    },
  );

  it('[T08] a write refused because the cashier changed the line first ends STALE when the line does not meet the request', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const coffee = bench.line(LANE_A, COFFEE);
    const reads = bench.faults.commitReads(LANE_A);

    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    const byHand = bench.actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 3,
    });
    expect(await approval).toEqual(APPLIED);
    expect(await byHand).toEqual(APPLIED);
    await bench.settle();

    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'STALE',
      observed: { quantity: 3 },
    });
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(3);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 2);
  });

  it('[T08] a write refused because the cashier made the change first ends VERIFIED MANUAL', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const coffee = bench.line(LANE_A, COFFEE);

    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    const byHand = bench.actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 1,
    });
    expect(await approval).toEqual(APPLIED);
    expect(await byHand).toEqual(APPLIED);
    await bench.settle();

    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: { quantity: 1 },
    });
  });

  it('[T08] a rejection that is not one of the domain values is reported as an unknown outcome, never as a refusal', async () => {
    const development = createFaultSwitch();
    const malformed = JSON.parse('{"kind":"reject","rejection":"registerOnFire"}') as CommitFault;
    let broken = false;
    const bench = createBench({
      faults: {
        ...development,
        commitFault: (lane) => (broken ? malformed : development.commitFault(lane)),
      },
    });
    const request = await withRequest(bench);
    broken = true;

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.advance(9_999);
    expect(status(bench, request)).toBe('APPROVED_PENDING');
    await bench.advance(1);
    expect(status(bench, request)).toBe('UNCERTAIN');
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);

    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual({ outcome: 'unknown' });
  });
});

describe('[T09] races between the cashier, the shopper and the register', () => {
  it('[T09] approval racing withdrawal: the approval reaches the queue first and wins', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const at = bench.scope(LANE_A);
    const reads = bench.faults.commitReads(LANE_A);

    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    const withdrawal = bench.requests.withdraw(at, request.requestId, request.version);
    expect(await approval).toEqual(APPLIED);
    expect(await withdrawal).toEqual({ ok: false, error: 'staleVersion' });
    await bench.settle();

    expect(status(bench, request)).toBe('VERIFIED');
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
  });

  it('[T09] approval racing withdrawal: the withdrawal reaches the queue first and wins', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const at = bench.scope(LANE_A);
    const reads = bench.faults.commitReads(LANE_A);

    const withdrawal = bench.requests.withdraw(at, request.requestId, request.version);
    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    const withdrawn = await withdrawal;
    expect(withdrawn.ok && withdrawn.value.status).toBe('WITHDRAWN');
    expect(await approval).toEqual(rejected('staleVersion'));
    await bench.advance(60_000);

    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'WITHDRAWN']);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads);
  });

  it('[T09] an unrelated scan leaves an open request valid, and its approval is VERIFIED', async () => {
    const bench = createBench();
    const request = await withRequest(bench);

    // One scan adds to another line, one adds a new line: the coffee line is untouched.
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: 'COF-F' })).toEqual(APPLIED);
    expect(status(bench, request)).toBe('QUEUED');
    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.settle();

    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
    });
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(bench.line(LANE_A, TEA).quantity).toBe(2);
    expect(bench.line(LANE_A, 'COF-F').quantity).toBe(1);
  });

  it('[T09] a manual fix before approval gives VERIFIED MANUAL, and a later approval does nothing', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const coffee = bench.line(LANE_A, COFFEE);

    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    const reads = bench.faults.commitReads(LANE_A);
    const revision = bench.basket(LANE_A).revision;

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(rejected('notAllowed'));
    expect(
      await bench.act(LANE_A, {
        type: 'ApplyRequest',
        generation: request.generation,
        requestId: request.requestId,
        requestVersion: request.version,
      }),
    ).toEqual(rejected('staleVersion'));
    await bench.advance(60_000);

    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'VERIFIED']);
    expect(bench.faults.commitReads(LANE_A)).toBe(reads);
    expect(bench.basket(LANE_A).revision).toBe(revision);
  });

  it('[T09] a change to the bound line queued before the approval settles the request first, and the approval is refused', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const coffee = bench.line(LANE_A, COFFEE);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 1_000 });
    const byHand = bench.actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 5,
    });
    await bench.settle();
    bench.faults.clear(LANE_A);
    // The approval queues behind the change by hand, and is judged after it.
    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    await bench.advance(1_000);

    expect(await byHand).toEqual(APPLIED);
    expect(await approval).toEqual(rejected('staleVersion'));
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'STALE']);
    expect(lineChange(bench.request(LANE_A, request.requestId)).observed?.quantity).toBe(5);
  });

  it('[T09] an approval of a line changed while the source was stale is refused, and the request settles when the source is live', async () => {
    const bench = createBench();
    const request = await withRequest(bench);
    const coffee = bench.line(LANE_A, COFFEE);
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    await bench.advance(bench.deps.config.timing.staleAfterMs);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('stale');
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 5,
      }),
    ).toEqual(APPLIED);
    // While the source is stale the change cannot be judged, so the request stays open.
    expect(status(bench, request)).toBe('QUEUED');
    const reads = bench.faults.commitReads(LANE_A);

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(rejected('staleVersion'));
    expect(status(bench, request)).toBe('QUEUED');
    expect(bench.faults.commitReads(LANE_A)).toBe(reads);

    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'STALE']);
    expect(lineChange(bench.request(LANE_A, request.requestId)).observed?.quantity).toBe(5);
  });
});
