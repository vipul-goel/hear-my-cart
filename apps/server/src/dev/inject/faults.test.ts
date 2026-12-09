import type { CommandResult } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS, classifyRejection } from '@hear-my-cart/domain/commands';
import { afterEach, describe, expect, it } from 'vitest';

import type { CommitFault, ReceiptFault } from '../../services/index.js';
import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  type TestSeamPath,
} from './index.js';
import {
  advance,
  closeApps,
  createRequest,
  decide,
  deleteFaults,
  faultsOf,
  laneWithSample,
  lineOf,
  putFault,
  requestNow,
  sendRaw,
  startApp,
  statusesOf,
  type Created,
  type WatchedLane,
  type World,
} from './test-support.js';

afterEach(closeApps);

const APPLIED: CommandResult = { outcome: 'applied' };
const UNKNOWN: CommandResult = { outcome: 'unknown' };
const NONE = { kind: 'none' };
const BAD_REQUEST = '{"error":"Bad Request"}';

/** A lane with the sample loaded and a confirmed request, made through the seam, to set the coffee to one. */
async function laneWithRequest(world: World): Promise<{ lane: WatchedLane; created: Created }> {
  const lane = await laneWithSample(world, 'Lane A');
  const created = await createRequest(world, lane.label, 'COF-I', {
    kind: 'setQuantity',
    quantity: 1,
  });
  return { lane, created };
}

async function expectNoContent(response: Promise<{ statusCode: number; body: string }>) {
  const answered = await response;
  expect(answered.statusCode).toBe(204);
  expect(answered.body).toBe('');
}

describe('[T07] receipt faults set through the seam, as the cashier adapter meets them', () => {
  it('[T07] a dropped receipt: CardRendered gives unknown and the request stays QUEUED', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(putFault(world, 'receipt', lane.label, { kind: 'drop' }));

    expect(await decide(world, lane.label, 'CardRendered', created.requestId)).toEqual(UNKNOWN);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('QUEUED');
    await advance(world, 60_000);
    expect(requestNow(world, lane.label, created.requestId)).toMatchObject({
      status: 'QUEUED',
      version: 1,
    });
    expect(statusesOf(lane.messages, created.requestId)).toEqual(['QUEUED']);
  });

  it('[T07] a delayed receipt: the request stays QUEUED until the scheduler passes the delay, then is DELIVERED', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(
      putFault(world, 'receipt', lane.label, { kind: 'delay', delayMs: 3_000 }),
    );

    let answered: CommandResult | null = null;
    void decide(world, lane.label, 'CardRendered', created.requestId).then((result) => {
      answered = result;
    });
    await advance(world, 2_999);
    expect(answered).toBeNull();
    expect(requestNow(world, lane.label, created.requestId).status).toBe('QUEUED');
    await advance(world, 1);
    expect(answered).toEqual(APPLIED);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('DELIVERED');
    expect(statusesOf(lane.messages, created.requestId)).toEqual(['QUEUED', 'DELIVERED']);
  });

  it('[T07] after DELETE clears the faults, a receipt is processed at once', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(putFault(world, 'receipt', lane.label, { kind: 'drop' }));
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'lost' }));

    await expectNoContent(deleteFaults(world, lane.label));

    expect(faultsOf(world).receiptFault(lane.label)).toEqual(NONE);
    expect(faultsOf(world).commitFault(lane.label)).toEqual(NONE);
    expect(await decide(world, lane.label, 'CardRendered', created.requestId)).toEqual(APPLIED);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('DELIVERED');
    // Clearing a lane with no faults is the same no-op.
    await expectNoContent(deleteFaults(world, lane.label));
  });
});

describe('[T08] commit faults set through the seam, on an approved request', () => {
  it('[T08] a rejection quantityOutOfRange: the approved request ends FAILED, and the line is unchanged', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(
      putFault(world, 'commit', lane.label, { kind: 'reject', rejection: 'quantityOutOfRange' }),
    );

    expect(await decide(world, lane.label, 'ApplyRequest', created.requestId)).toEqual(APPLIED);
    await advance(world, 0);

    expect(requestNow(world, lane.label, created.requestId)).toMatchObject({
      status: 'FAILED',
      failedReason: classifyRejection('quantityOutOfRange'),
    });
    expect(statusesOf(lane.messages, created.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'FAILED',
    ]);
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(2);
  });

  it('[T08] a delay under 10 s: APPROVED_PENDING until the delay passes, then VERIFIED, with no UNCERTAIN', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'delay', delayMs: 4_000 }));

    expect(await decide(world, lane.label, 'ApplyRequest', created.requestId)).toEqual(APPLIED);
    await advance(world, 3_999);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('APPROVED_PENDING');
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(2);
    await advance(world, 1);

    expect(requestNow(world, lane.label, created.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
    });
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(1);
    await advance(world, 60_000);
    expect(statusesOf(lane.messages, created.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
  });

  it('[T08] a lost write: APPROVED_PENDING until 10 s after approval, then UNCERTAIN, and the line is unchanged', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'lost' }));

    expect(await decide(world, lane.label, 'ApplyRequest', created.requestId)).toEqual(APPLIED);
    await advance(world, 9_999);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('APPROVED_PENDING');
    await advance(world, 1);

    expect(requestNow(world, lane.label, created.requestId).status).toBe('UNCERTAIN');
    await advance(world, 60_000);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('UNCERTAIN');
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(2);
    expect(statusesOf(lane.messages, created.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
    ]);
  });

  it('[T08] a write applied without confirmation: UNCERTAIN at 10 s, then VERIFIED from the committed basket', async () => {
    const world = await startApp();
    const { lane, created } = await laneWithRequest(world);
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'appliedUnconfirmed' }));

    expect(await decide(world, lane.label, 'ApplyRequest', created.requestId)).toEqual(APPLIED);
    await advance(world, 0);
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(1);
    await advance(world, 9_999);
    expect(requestNow(world, lane.label, created.requestId).status).toBe('APPROVED_PENDING');
    await advance(world, 1);

    expect(statusesOf(lane.messages, created.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
  });
});

describe('[T08] fault bodies the seam takes and refuses', () => {
  const commitFaults: readonly CommitFault[] = [
    { kind: 'none' },
    { kind: 'delay', delayMs: 0 },
    { kind: 'delay', delayMs: 4_000 },
    { kind: 'delay', delayMs: Number.MAX_SAFE_INTEGER },
    ...COMMAND_REJECTIONS.map((rejection): CommitFault => ({ kind: 'reject', rejection })),
    { kind: 'appliedUnconfirmed' },
    { kind: 'lost' },
  ];
  const receiptFaults: readonly ReceiptFault[] = [
    { kind: 'none' },
    { kind: 'delay', delayMs: 0 },
    { kind: 'delay', delayMs: 3_000 },
    { kind: 'drop' },
  ];

  it('[T08] every commit fault and every receipt fault is set on the switch as given, and only for its lane', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const other = await laneWithSample(world, 'Lane B');
    const faults = faultsOf(world);

    for (const fault of commitFaults) {
      await expectNoContent(putFault(world, 'commit', lane.label, fault));
      expect(faults.commitFault(lane.label)).toEqual(fault);
      expect(faults.receiptFault(lane.label)).toEqual(NONE);
    }
    for (const fault of receiptFaults) {
      await expectNoContent(putFault(world, 'receipt', lane.label, fault));
      expect(faults.receiptFault(lane.label)).toEqual(fault);
      expect(faults.commitFault(lane.label)).toEqual({ kind: 'lost' });
    }
    expect(faults.commitFault(other.label)).toEqual(NONE);
    expect(faults.receiptFault(other.label)).toEqual(NONE);
  });

  const invalidCommit: readonly unknown[] = [
    { kind: 'explode' },
    { kind: 'drop' },
    { kind: 'reject', rejection: 'notARejection' },
    { kind: 'reject', rejection: 'QuantityOutOfRange' },
    { kind: 'reject' },
    { kind: 'delay', delayMs: -1 },
    { kind: 'delay', delayMs: 1.5 },
    { kind: 'delay', delayMs: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'delay', delayMs: 1e300 },
    { kind: 'delay', delayMs: '100' },
    { kind: 'delay', delayMs: null },
    { kind: 'delay' },
    { kind: 'lost', note: 'quietmarker' },
    { kind: 'none', delayMs: 0 },
    { kind: 'reject', rejection: 'lineChanged', delayMs: 0 },
    {},
    [],
    'lost',
    null,
  ];
  const invalidReceipt: readonly unknown[] = [
    { kind: 'explode' },
    { kind: 'lost' },
    { kind: 'appliedUnconfirmed' },
    { kind: 'reject', rejection: 'quantityOutOfRange' },
    { kind: 'delay', delayMs: -5 },
    { kind: 'delay', delayMs: 0.5 },
    { kind: 'delay', delayMs: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'delay' },
    { kind: 'drop', delayMs: 10 },
    { kind: 'none', note: 'quietmarker' },
    {},
    [],
    'drop',
    null,
  ];

  it('[T08] an unknown kind or rejection, a negative, fractional or unsafe delay, or an extra property is refused 400 and leaves the switch as it was', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const bare = await laneWithSample(world, 'Lane B');
    const faults = faultsOf(world);
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'delay', delayMs: 4_000 }));
    await expectNoContent(putFault(world, 'receipt', lane.label, { kind: 'drop' }));

    const cases: readonly (readonly [TestSeamPath, readonly unknown[]])[] = [
      [TEST_SEAM_COMMIT_FAULT_PATH, invalidCommit],
      [TEST_SEAM_RECEIPT_FAULT_PATH, invalidReceipt],
    ];
    for (const [path, bodies] of cases) {
      for (const label of [lane.label, bare.label]) {
        for (const body of bodies) {
          const response = await sendRaw(
            world,
            'PUT',
            path,
            label,
            JSON.stringify(body),
            'application/json',
          );
          expect(response.statusCode, `${path} ${JSON.stringify(body)}`).toBe(400);
          expect(response.body).toBe(BAD_REQUEST);
        }
        for (const [payload, contentType] of [
          ['{"kind":"lost"', 'application/json'],
          ['', 'application/json'],
          ['lost', 'text/plain'],
        ] as const) {
          const response = await sendRaw(world, 'PUT', path, label, payload, contentType);
          expect(response.statusCode, payload).toBe(400);
          expect(response.body).toBe(BAD_REQUEST);
        }
      }
    }

    expect(faults.commitFault(lane.label)).toEqual({ kind: 'delay', delayMs: 4_000 });
    expect(faults.receiptFault(lane.label)).toEqual({ kind: 'drop' });
    expect(faults.commitFault(bare.label)).toEqual(NONE);
    expect(faults.receiptFault(bare.label)).toEqual(NONE);
  });
});

describe('[T08] faults end with their lane', () => {
  it('[T08] closing the lane clears both its faults, other lanes keep theirs, and a later lane with the same label starts with none', async () => {
    const world = await startApp();
    const faults = faultsOf(world);
    const lane = await laneWithSample(world, 'Lane A');
    const other = await laneWithSample(world, 'Lane B');
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'lost' }));
    await expectNoContent(putFault(world, 'receipt', lane.label, { kind: 'drop' }));
    await expectNoContent(
      putFault(world, 'commit', other.label, { kind: 'delay', delayMs: 4_000 }),
    );

    world.services.closeLane(lane.label);

    expect(faults.commitFault(lane.label)).toEqual(NONE);
    expect(faults.receiptFault(lane.label)).toEqual(NONE);
    expect(faults.commitFault(other.label)).toEqual({ kind: 'delay', delayMs: 4_000 });

    // A later lane that draws the same label starts with none, and its own faults end with it.
    const later = await laneWithSample(world, 'Lane A');
    expect(faults.commitFault(later.label)).toEqual(NONE);
    expect(faults.receiptFault(later.label)).toEqual(NONE);
    await expectNoContent(
      putFault(world, 'receipt', later.label, { kind: 'delay', delayMs: 3_000 }),
    );
    expect(faults.receiptFault(later.label)).toEqual({ kind: 'delay', delayMs: 3_000 });
    world.services.closeLane(later.label);
    expect(faults.receiptFault(later.label)).toEqual(NONE);

    world.services.closeLane(other.label);
    expect(faults.commitFault(other.label)).toEqual(NONE);
  });

  it('[T08] a lane whose faults were set and cleared again still loses a fault set later when it closes', async () => {
    const world = await startApp();
    const faults = faultsOf(world);
    const lane = await laneWithSample(world, 'Lane A');
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'lost' }));
    await expectNoContent(deleteFaults(world, lane.label));
    await expectNoContent(putFault(world, 'commit', lane.label, { kind: 'none' }));
    await expectNoContent(putFault(world, 'receipt', lane.label, { kind: 'drop' }));

    world.services.closeLane(lane.label);

    expect(faults.receiptFault(lane.label)).toEqual(NONE);
    expect(faults.commitFault(lane.label)).toEqual(NONE);
  });
});
