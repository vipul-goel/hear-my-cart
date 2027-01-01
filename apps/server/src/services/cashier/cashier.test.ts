import {
  LineIdSchema,
  PairingOfferIdSchema,
  type CommandResult,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import type { RegisterCommand } from '@hear-my-cart/domain/commands';
import { createExecutor, createLedger, createSerialQueue } from '@hear-my-cart/domain/executor';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { countingRandom, serviceDeps, testCatalog } from '../bus/test-support.js';
import { createEventBus } from '../bus/index.js';
import type { CashierAction } from '../ports.js';
import { createRequestsCore } from '../requests/index.js';
import { lineChange } from '../requests/test-support.js';
import { createStoreCore } from '../store/index.js';
import { createRegisterCore } from './index.js';
import { createRegisterPort } from './register-port.js';
import {
  COFFEE,
  LANE_A,
  LANE_B,
  RICE,
  TEA,
  callHandle,
  createBench,
  createCountingFaultSwitch,
  createPairingDouble,
  type Bench,
} from './test-support.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL = callHandle('call-a');

/** Calls `act` and fails the test if it throws instead of answering with a promise. */
function answerOf(bench: Bench, lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
  let answer: Promise<CommandResult>;
  try {
    answer = bench.cashier.act({ kind: 'lane', lane }, action);
  } catch (error: unknown) {
    throw new Error(`act threw instead of answering: ${String(error)}`);
  }
  expect(answer).toBeInstanceOf(Promise);
  return answer;
}

describe('[F07] cashier adapter', () => {
  it('[F07] every action is answered through a promise, and act never throws', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    const generation = bench.scope(LANE_A).generation;

    // A lane that is not open: every kind of action is answered sessionExpired.
    const closedLane: CashierAction[] = [
      { type: 'Heartbeat' },
      { type: 'Ready', generation },
      { type: 'Scan', generation, sku: TEA },
      { type: 'IssueCode', generation },
    ];
    for (const action of closedLane) {
      expect(await answerOf(bench, LANE_B, action)).toEqual(rejected('sessionExpired'));
    }

    // An open lane: each kind of action answers through its promise.
    expect(await answerOf(bench, LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(await answerOf(bench, LANE_A, { type: 'Ready', generation })).toEqual(APPLIED);
    expect(await answerOf(bench, LANE_A, { type: 'Scan', generation, sku: TEA })).toEqual(APPLIED);

    // A step that throws gives a rejected promise, and the lane goes on answering.
    const broken = new Error('pairing broke');
    bench.pairing.throwOn('issueCode', broken);
    await expect(answerOf(bench, LANE_A, { type: 'IssueCode', generation })).rejects.toBe(broken);
    bench.pairing.throwOn('cashierAccept', broken);
    const offerId = PairingOfferIdSchema.parse('offer-one');
    // Queued for a generation the lane holds, and answered at once for one it does not.
    await expect(answerOf(bench, LANE_A, { type: 'AcceptPair', generation, offerId })).rejects.toBe(
      broken,
    );
    await expect(
      answerOf(bench, LANE_A, { type: 'AcceptPair', generation: generation + 1, offerId }),
    ).rejects.toBe(broken);
    expect(await answerOf(bench, LANE_A, { type: 'Scan', generation, sku: TEA })).toEqual(APPLIED);

    // An action the adapter does not know gives a rejected promise.
    const unknown = JSON.parse('{"type":"Teleport","generation":1}') as CashierAction;
    await expect(answerOf(bench, LANE_A, unknown)).rejects.toThrow(/does not know this action/);

    // Work that waits in the queue when its lane closes is answered sessionExpired.
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    const slowWrite = answerOf(bench, LANE_A, { type: 'Scan', generation, sku: TEA });
    const waiting = answerOf(bench, LANE_A, { type: 'End', generation, state: 'SCANNING' });
    await bench.settle();
    bench.store.closeLane(LANE_A);
    expect(await slowWrite).toEqual(rejected('sessionExpired'));
    expect(await waiting).toEqual(rejected('sessionExpired'));
    expect(bench.pairing.calls.map(({ method }) => method)).not.toContain('basketClosed');
  });

  it('[T09] each register write runs once through the executor, its guards checked inside the write', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    expect(bench.basket(LANE_A)).toMatchObject({ revision: 1, totalPaise: 114_000 });
    expect(bench.faults.commitReads(LANE_A)).toBe(1);

    // Two changes made against the same line version, sent together: the second is judged
    // against the basket the first left, inside its own write.
    const coffee = bench.line(LANE_A, COFFEE);
    const first = bench.actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 1,
    });
    const second = bench.actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 3,
    });
    expect(await first).toEqual(APPLIED);
    expect(await second).toEqual(rejected('staleVersion'));
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(bench.faults.commitReads(LANE_A)).toBe(3);

    // Every applied write appears once on the log, each with its own command ID.
    const commandIds = bench
      .eventsOf(LANE_A)
      .flatMap((event) =>
        event.kind === 'lineChanged' || event.kind === 'sampleLoaded'
          ? [event.payload.commandId]
          : [],
      );
    expect(commandIds).toHaveLength(2);
    expect(new Set(commandIds).size).toBe(2);
  });

  it('[F07] register write results and rejection reasons follow the table', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const coffee = bench.line(LANE_A, COFFEE);
    const set = (absoluteQuantity: number, lineId = coffee.lineId, version = coffee.version) =>
      bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId,
        expectedLineVersion: version,
        absoluteQuantity,
      });

    expect(await bench.actNow(LANE_A, { type: 'LoadSample' })).toEqual(rejected('notAllowed'));
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: 'NOPE' })).toEqual(
      rejected('unknownItem'),
    );
    expect(await set(coffee.quantity)).toEqual(rejected('alreadyApplied'));
    expect(await set(100)).toEqual(rejected('outOfRange'));
    expect(await set(1, LineIdSchema.parse('line-missing'))).toEqual(rejected('notFound'));
    expect(
      await bench.actNow(LANE_A, {
        type: 'ApplyRiceOffer',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
      }),
    ).toEqual(rejected('notAllowed'));
    const rice = bench.line(LANE_A, RICE);
    expect(
      await bench.actNow(LANE_A, {
        type: 'ApplyRiceOffer',
        lineId: rice.lineId,
        expectedLineVersion: rice.version,
      }),
    ).toEqual(APPLIED);
    expect(bench.basket(LANE_A).totalPaise).toBe(110_000);

    // A removed line keeps its ID and version, and takes no further change.
    expect(await set(0)).toEqual(APPLIED);
    const removed = bench.basket(LANE_A).lines.find((line) => line.lineId === coffee.lineId);
    expect(removed?.quantity).toBe(0);
    expect(await set(2, coffee.lineId, removed?.version)).toEqual(rejected('staleVersion'));

    // Another generation is refused before anything is written.
    const reads = bench.faults.commitReads(LANE_A);
    expect(await bench.act(LANE_A, { type: 'Scan', generation: 2, sku: TEA })).toEqual(
      rejected('staleGeneration'),
    );
    expect(bench.faults.commitReads(LANE_A)).toBe(reads);

    // A closed basket takes no write.
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(
      rejected('basketClosed'),
    );
  });

  it('[F08] an action on a lane that is not open is sessionExpired, and in-flight work ends quietly', async () => {
    const bench = createBench();
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(rejected('sessionExpired'));

    bench.open(LANE_A);
    bench.open(LANE_B);
    await bench.loadSample(LANE_A);
    await bench.loadSample(LANE_B);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    bench.faults.setReceiptFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    const slowWrite = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
    const heldReceipt = bench.decide(LANE_A, 'CardRendered', request);
    await bench.settle();
    const before = bench.basket(LANE_B);

    bench.store.closeLane(LANE_A);
    expect(await slowWrite).toEqual(rejected('sessionExpired'));
    expect(await heldReceipt).toEqual(rejected('sessionExpired'));
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(rejected('sessionExpired'));
    await bench.advance(60_000);

    expect(bench.scheduler.pendingCount()).toBe(0);
    expect(bench.basket(LANE_B)).toEqual(before);
    expect(bench.problems()).toEqual([]);
  });

  it('[T08] ApplyRequest answers applied once the request is APPROVED_PENDING and its command is with the executor', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    const reads = bench.faults.commitReads(LANE_A);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    const approved = bench.request(LANE_A, request.requestId);
    expect(approved.status).toBe('APPROVED_PENDING');
    expect(approved.commandId).not.toBeNull();
    await bench.settle();
    // The write has started and waits on the register; the basket is unchanged so far.
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);

    await bench.advance(5_000);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
    });
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
  });

  it('[T09] a repeated approval writes nothing more: one command ID reaches the register once', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const reads = bench.faults.commitReads(LANE_A);
    const shown = bench.request(LANE_A, request.requestId);
    const approve = () =>
      bench.act(LANE_A, {
        type: 'ApplyRequest',
        generation: shown.generation,
        requestId: shown.requestId,
        requestVersion: shown.version,
      });

    const answers = await Promise.all([approve(), approve()]);
    expect(answers).toEqual([APPLIED, rejected('staleVersion')]);
    await bench.settle();
    expect(await approve()).toEqual(rejected('staleVersion'));
    await bench.advance(60_000);

    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    const { commandId } = bench.request(LANE_A, request.requestId);
    expect(commandId).not.toBeNull();
    const writes = bench
      .eventsOf(LANE_A)
      .filter((event) => event.kind === 'lineChanged' && event.payload.commandId === commandId);
    expect(writes).toHaveLength(1);
  });

  it('[T09] a command ID the executor holds, in flight or recorded, is never written again', async () => {
    const { deps } = serviceDeps();
    const bus = createEventBus(deps);
    const ids = createIdSource(deps.random);
    const queue = createSerialQueue();
    const ledger = createLedger();
    const catalog = testCatalog();
    const store = createStoreCore({ ...deps, bus, ids });
    const requests = createRequestsCore({
      store,
      catalog,
      queue,
      commandRecord: (commandId) => ledger.get(commandId),
      logger: deps.logger,
    });
    store.connect({
      deadline: (timer) => {
        requests.deadline(timer);
      },
      sourceLive: (lane) => {
        requests.reconcileLane(lane);
      },
    });
    const faults = createCountingFaultSwitch();
    const port = createRegisterPort({ store, catalog, scheduler: deps.scheduler, faults });
    const executor = createExecutor({ port, queue, ledger });
    const scope = store.port.openLane(LANE_A);
    const command: RegisterCommand = {
      type: 'Scan',
      commandId: ids.commandId(),
      ...scope,
      requestId: null,
      sku: TEA,
    };

    const first = executor.execute(command);
    const inFlight = executor.execute(command);
    expect(await first).toEqual({ outcome: 'applied', revision: 1 });
    expect(await inFlight).toEqual({ outcome: 'applied', revision: 1 });
    expect(await executor.execute(command)).toEqual({ outcome: 'applied', revision: 1 });

    expect(faults.commitReads(LANE_A)).toBe(1);
    expect(store.port.current(LANE_A)?.basket).toMatchObject({ revision: 1, totalPaise: 16_000 });
    expect(store.port.current(LANE_A)?.basket.lines).toHaveLength(1);
  });

  it('[F10] building the register core draws no random value and writes no log line', () => {
    const random = countingRandom(4);
    const services = serviceDeps({ random });
    const bus = createEventBus(services.deps);
    createRegisterCore({
      ...services.deps,
      catalog: testCatalog(),
      bus,
      pairing: createPairingDouble([]),
      faults: null,
    });
    expect(random.draws()).toBe(0);
    expect(services.capture.records()).toEqual([]);
  });
});

/** What an answer is once pending callbacks have run without moving time, or null while it waits. */
async function answeredNow(
  bench: Bench,
  answer: Promise<CommandResult>,
): Promise<CommandResult | null> {
  let result: CommandResult | null = null;
  void answer.then((value) => {
    result = value;
  });
  await bench.settle();
  return result;
}

/** The basket state changes on the lane's log, with their sequence numbers, from `from` on. */
function stateChanges(bench: Bench, from: number): { sequence: number; to: string }[] {
  return bench
    .eventsOf(LANE_A)
    .slice(from)
    .flatMap((event) =>
      event.kind === 'basketStateChanged'
        ? [{ sequence: event.sequence, to: event.payload.to }]
        : [],
    );
}

/** The sequence number of the scan of tea on the lane's log, from `from` on. */
function teaScanSequence(bench: Bench, from: number): number {
  const scans = bench
    .eventsOf(LANE_A)
    .slice(from)
    .filter((event) => event.kind === 'lineChanged' && event.payload.after.sku === TEA);
  expect(scans).toHaveLength(1);
  return scans[0]?.sequence ?? -1;
}

describe('[T11] cashier actions take effect in the order they arrive', () => {
  it('[T11] a scan and End sent together on a ready basket: the scan applies first, and End, which names READY, is refused and tells the shopper nothing; End pressed again on the scanning basket cancels the lane, never a completed checkout', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const toCall = bench.linkCall(LANE_A, CALL);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    const from = bench.eventsOf(LANE_A).length;
    const heardFrom = bench.heard(CALL).length;

    const scan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
    const end = bench.actNow(LANE_A, { type: 'End', state: 'READY' });
    expect(await scan).toEqual(APPLIED);
    expect(await end).toEqual(rejected('staleVersion'));

    // The scan alone took effect: every event is the scan's, the basket is open, the call linked.
    expect(bench.heard(CALL).slice(heardFrom)).toEqual([{ kind: 'reviewWithdrawn' }]);
    expect(
      bench
        .eventsOf(LANE_A)
        .slice(from)
        .map(({ kind }) => kind),
    ).toEqual(['basketStateChanged', 'lineChanged']);
    expect(stateChanges(bench, from).map(({ to }) => to)).toEqual(['SCANNING']);
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'SCANNING', totalPaise: 130_000 });
    expect(bench.line(LANE_A, TEA).quantity).toBe(2);
    expect(bench.pairing.calls).toEqual([]);
    expect(toCall.filter(({ kind }) => kind === 'link')).toEqual([
      { kind: 'link', link: { lane: LANE_A, ...bench.scope(LANE_A) } },
    ]);

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(bench.heard(CALL).slice(heardFrom)).toEqual([
      { kind: 'reviewWithdrawn' },
      { kind: 'laneEnded', reason: 'laneCancelled' },
    ]);
    // The scan's events are numbered before the close.
    const changes = stateChanges(bench, from);
    expect(changes.map(({ to }) => to)).toEqual(['SCANNING', 'CLOSED']);
    const closed = changes[1]?.sequence ?? -1;
    expect(teaScanSequence(bench, from)).toBeLessThan(closed);
    const close = bench.eventsOf(LANE_A).find((event) => event.sequence === closed);
    expect(close?.kind === 'basketStateChanged' && close.payload.reason).toBe('laneCancelled');
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'CLOSED', totalPaise: 130_000 });
    expect(bench.line(LANE_A, TEA).quantity).toBe(2);
  });

  it('[T11] a scan and End sent together on a scanning basket: End names SCANNING, so both apply in that order and the lane is cancelled', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const from = bench.eventsOf(LANE_A).length;

    const scan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
    const end = bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' });
    expect(await scan).toEqual(APPLIED);
    expect(await end).toEqual(APPLIED);

    expect(bench.heard(CALL)).toEqual([{ kind: 'laneEnded', reason: 'laneCancelled' }]);
    const changes = stateChanges(bench, from);
    expect(changes.map(({ to }) => to)).toEqual(['CLOSED']);
    const closed = changes[0]?.sequence ?? -1;
    expect(teaScanSequence(bench, from)).toBeLessThan(closed);
    const close = bench.eventsOf(LANE_A).find((event) => event.sequence === closed);
    expect(close?.kind === 'basketStateChanged' && close.payload.reason).toBe('laneCancelled');
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'CLOSED', totalPaise: 130_000 });
    expect(bench.line(LANE_A, TEA).quantity).toBe(2);
  });

  it('[T11] a scan and Ready sent together: both apply in that order, and the review total includes the scan', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const reviewed: number[] = [];
    bench.bus.subscribeCall(CALL, (message) => {
      if (message.kind === 'announcement' && message.announcement.kind === 'basketReady') {
        reviewed.push(bench.basket(LANE_A).totalPaise);
      }
    });
    const from = bench.eventsOf(LANE_A).length;

    const scan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
    const ready = bench.actNow(LANE_A, { type: 'Ready' });
    expect(await scan).toEqual(APPLIED);
    expect(await ready).toEqual(APPLIED);

    expect(reviewed).toEqual([130_000]);
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'READY', totalPaise: 130_000 });
    const changes = stateChanges(bench, from);
    expect(changes.map(({ to }) => to)).toEqual(['READY']);
    expect(teaScanSequence(bench, from)).toBeLessThan(changes[0]?.sequence ?? -1);
    expect(bench.heard(CALL).map(({ kind }) => kind)).toEqual(['basketReady']);
  });

  it('[T09] a withdrawal queued behind a slow write, then Ready: Ready applies after the withdrawal, with no blocked close', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const at = bench.scope(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    const scan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
    await bench.settle();
    bench.faults.clear(LANE_A);

    const withdrawal = bench.requests.withdraw(at, request.requestId, request.version);
    const ready = bench.actNow(LANE_A, { type: 'Ready' });
    await bench.advance(29_999);
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    expect(bench.basket(LANE_A).state).toBe('SCANNING');

    await bench.advance(1);
    expect(await scan).toEqual(APPLIED);
    const withdrawn = await withdrawal;
    expect(withdrawn.ok && withdrawn.value.status).toBe('WITHDRAWN');
    expect(await ready).toEqual(APPLIED);

    expect(bench.basket(LANE_A)).toMatchObject({ state: 'READY', totalPaise: 130_000 });
    expect(bench.eventsOf(LANE_A).filter((event) => event.kind === 'closeBlocked')).toEqual([]);
    expect(bench.heard(CALL).map(({ kind }) => kind)).not.toContain('closeBlocked');
    const withdrawnAt = bench
      .eventsOf(LANE_A)
      .find(
        (event) => event.kind === 'requestChanged' && event.payload.request.status === 'WITHDRAWN',
      );
    const readyAt = stateChanges(bench, 0).find(({ to }) => to === 'READY');
    expect(withdrawnAt?.sequence).toBeLessThan(readyAt?.sequence ?? -1);
  });

  it('[T13] End waits for the write sent before it, while heartbeats and render receipts are answered at once', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const { heartbeatMs } = bench.deps.config.timing;
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    const from = bench.eventsOf(LANE_A).length;
    let scanned: CommandResult | null = null;
    let ended: CommandResult | null = null;
    void bench.actNow(LANE_A, { type: 'Scan', sku: TEA }).then((result) => {
      scanned = result;
    });
    await bench.settle();
    bench.faults.clear(LANE_A);
    void bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' }).then((result) => {
      ended = result;
    });

    // Every heartbeat during the wait is answered at once and keeps the source live.
    let elapsed = 0;
    while (elapsed + heartbeatMs < 30_000) {
      await bench.advance(heartbeatMs);
      elapsed += heartbeatMs;
      expect(await answeredNow(bench, bench.act(LANE_A, { type: 'Heartbeat' }))).toEqual(APPLIED);
      expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
      expect(ended).toBeNull();
    }
    expect(elapsed).toBeGreaterThan(bench.deps.config.timing.staleAfterMs);
    // A render receipt during the wait is answered at once.
    const receipt = bench.decide(LANE_A, 'CardRendered', request);
    expect(await answeredNow(bench, receipt)).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId).status).toBe('DELIVERED');
    await bench.advance(30_000 - elapsed - 1);
    expect(scanned).toBeNull();
    expect(ended).toBeNull();
    expect(bench.basket(LANE_A).state).toBe('SCANNING');

    // The write is recorded, and only then does End take effect.
    await bench.advance(1);
    expect(scanned).toEqual(APPLIED);
    expect(ended).toEqual(APPLIED);
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'CLOSED', totalPaise: 130_000 });
    const changes = stateChanges(bench, from);
    expect(changes.map(({ to }) => to)).toEqual(['CLOSED']);
    expect(teaScanSequence(bench, from)).toBeLessThan(changes[0]?.sequence ?? -1);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'laneCancelled',
    });
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
  });

  it('[T09] a write sent in the same tick after Reset waits behind it and is refused basketClosed against the kept basket, writing nothing', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const old = bench.scope(LANE_A);
    const before = bench.store.snapshot(old)?.basket;
    if (before === undefined) throw new Error('expected the current basket');
    const reads = bench.faults.commitReads(LANE_A);

    const reset = bench.act(LANE_A, { type: 'Reset', generation: old.generation });
    const scan = bench.act(LANE_A, { type: 'Scan', generation: old.generation, sku: TEA });
    expect(await reset).toEqual(APPLIED);
    expect(await scan).toEqual(rejected('basketClosed'));

    // The write ran once, after the Reset, and was judged against the kept, CLOSED basket.
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
    expect(bench.store.snapshot(old)?.basket).toEqual({
      ...before,
      revision: before.revision + 1,
      state: 'CLOSED',
    });
    expect(bench.eventsOf(LANE_A).filter((event) => event.kind === 'lineChanged')).toEqual([]);
    // The new generation is untouched.
    const next = bench.store.current(LANE_A);
    expect(next?.basket).toMatchObject({
      generation: old.generation + 1,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
    });
    expect(next?.sequence).toBe(0);
  });

  it('[T11] ApplyRequest and End sent together on a ready basket: the approval runs first, End is refused requestOpen, and the approved write applies', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    // A request sent while the basket is READY leaves it READY.
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(bench.basket(LANE_A).state).toBe('READY');
    const from = bench.eventsOf(LANE_A).length;
    const heardFrom = bench.heard(CALL).length;

    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    const end = bench.actNow(LANE_A, { type: 'End', state: 'READY' });
    expect(await approval).toEqual(APPLIED);
    expect(await end).toEqual(rejected('requestOpen'));
    await bench.settle();

    // The approved write applied, and the request is verified by it.
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
    });
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
    // End found the request APPROVED_PENDING and was blocked; the write came after it.
    const events = bench.eventsOf(LANE_A).slice(from);
    const approved = events.find(
      (event) =>
        event.kind === 'requestChanged' && event.payload.request.status === 'APPROVED_PENDING',
    );
    const blocked = events.filter((event) => event.kind === 'closeBlocked');
    const written = events.find(
      (event) =>
        event.kind === 'lineChanged' && event.payload.after.lineId === lineChange(request).lineId,
    );
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ requestId: request.requestId, payload: { action: 'end' } });
    expect(approved?.sequence).toBeLessThan(blocked[0]?.sequence ?? -1);
    expect(blocked[0]?.sequence).toBeLessThan(written?.sequence ?? -1);
    // The basket never closed: the approved edit took it back to SCANNING.
    expect(stateChanges(bench, from).map(({ to }) => to)).toEqual(['SCANNING']);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
    expect(bench.heard(CALL).slice(heardFrom)).toEqual([
      { kind: 'closeBlocked', requestId: request.requestId, action: 'end' },
      { kind: 'reviewWithdrawn' },
      { kind: 'requestStatus', request: bench.request(LANE_A, request.requestId) },
    ]);
  });
});

describe('[F07] what a bus listener sends while the core performs a step', () => {
  it('[T07] a render receipt sent while the new card is delivered is taken after the submit: QUEUED is numbered and heard first', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const receipts: Promise<CommandResult>[] = [];
    bench.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'card' || message.delivery !== 'new') return;
      receipts.push(
        bench.act(LANE_A, {
          type: 'CardRendered',
          generation: bench.scope(LANE_A).generation,
          requestId: message.card.requestId,
          requestVersion: message.card.requestVersion,
        }),
      );
    });

    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    // The receipt waits until the submit has returned.
    expect(receipts).toHaveLength(1);
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    expect(await receipts[0]).toEqual(APPLIED);

    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'DELIVERED']);
    const numbered = bench
      .eventsOf(LANE_A)
      .flatMap((event) =>
        event.kind === 'requestChanged' && event.requestId === request.requestId
          ? [event.sequence]
          : [],
      );
    expect(numbered).toEqual([...numbered].sort((a, b) => a - b));
    expect(
      bench
        .heard(CALL)
        .flatMap((announcement) =>
          announcement.kind === 'requestStatus' ? [announcement.request.status] : [],
        ),
    ).toEqual(['QUEUED', 'DELIVERED']);
    expect(bench.problems()).toEqual([]);
  });

  it('[T09] a decision sent while the new card is delivered joins the queue: the request is QUEUED when the submit returns, and DECLINED is numbered and heard after QUEUED', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    const decisions: Promise<CommandResult>[] = [];
    bench.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'card' || message.delivery !== 'new') return;
      decisions.push(
        bench.act(LANE_A, {
          type: 'Decline',
          generation: bench.scope(LANE_A).generation,
          requestId: message.card.requestId,
          requestVersion: message.card.requestVersion,
        }),
      );
    });

    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    // The decision waits in the queue: the submit returned a QUEUED request, and it still is.
    expect(decisions).toHaveLength(1);
    expect(request.status).toBe('QUEUED');
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    expect(await decisions[0]).toEqual(APPLIED);

    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'DECLINED']);
    const numbered = bench
      .eventsOf(LANE_A)
      .flatMap((event) =>
        event.kind === 'requestChanged' && event.requestId === request.requestId
          ? [event.sequence]
          : [],
      );
    expect(numbered).toHaveLength(2);
    expect(numbered[0]).toBeLessThan(numbered[1] ?? -1);
    expect(
      bench
        .heard(CALL)
        .flatMap((announcement) =>
          announcement.kind === 'requestStatus' ? [announcement.request.status] : [],
        ),
    ).toEqual(['QUEUED', 'DECLINED']);
    expect(bench.problems()).toEqual([]);
  });

  it('[T13] a heartbeat sent while the core performs a step is taken once the step returns', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const { staleAfterMs } = bench.deps.config.timing;
    const heartbeats: Promise<CommandResult>[] = [];
    const timersAdded: number[] = [];
    bench.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'event' || message.event.kind !== 'lineChanged') return;
      const before = bench.scheduler.pendingCount();
      heartbeats.push(bench.act(LANE_A, { type: 'Heartbeat' }));
      timersAdded.push(bench.scheduler.pendingCount() - before);
    });

    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    // Nothing of the heartbeat ran inside the scan's step: it started no deadline there.
    expect(timersAdded).toEqual([0]);
    expect(heartbeats).toHaveLength(1);
    expect(await heartbeats[0]).toEqual(APPLIED);

    // It was taken afterwards: the source it started turns stale staleAfterMs later.
    await bench.advance(staleAfterMs - 1);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
    await bench.advance(1);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('stale');
  });
});
