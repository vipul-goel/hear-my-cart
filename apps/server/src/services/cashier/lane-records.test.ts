/*
 * A lane's command records live exactly as long as the lane (EC-PAIR-31 in docs/EDGE_CASES.md:
 * orphaned lane data is removed promptly). The register core runs as the app builds it: the real
 * store, request service, cashier adapter and register port, through the cashier bench, the
 * composed services and the session store's bench. Every ledger the core hands an executor is
 * kept here, with every command handed to an executor and the result the executor gave for it, so
 * a test can ask every ledger for the record of every command of a lane, before the lane closes
 * and after.
 */
import type {
  BasketId,
  CommandId,
  CommandResult,
  LaneLabel,
  Request,
} from '@hear-my-cart/contracts';
import type { RegisterCommand } from '@hear-my-cart/domain/commands';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import type * as ExecutorModule from '@hear-my-cart/domain/executor';
import type {
  CommandExecutor,
  CommandLedger,
  ExecutorDeps,
  LedgerRecord,
} from '@hear-my-cart/domain/executor';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MINUTE,
  closesIn,
  createBench as createSessionBench,
  openLane as openSessionLane,
} from '../../http/session/test-support.js';
import { serviceDeps } from '../bus/test-support.js';
import { createFaultSwitch } from '../faults.js';
import type {
  BasketStore,
  CashierAction,
  CashierAdapter,
  EventBus,
  FaultSwitch,
  RequestService,
} from '../ports.js';
import { createRegisterServices } from '../register-services.js';
import { COFFEE, LANE_A, LANE_B, TEA, createBench, type Bench } from './test-support.js';

/** Every ledger handed to an executor, every command handed to one, and the first result of each. */
const probe = vi.hoisted(() => ({
  ledgers: [] as CommandLedger[],
  commands: [] as RegisterCommand[],
  results: new Map<CommandId, Promise<LedgerRecord>>(),
}));

vi.mock('@hear-my-cart/domain/executor', async (importOriginal) => {
  const original = await importOriginal<typeof ExecutorModule>();
  return {
    ...original,
    createExecutor: (deps: ExecutorDeps): CommandExecutor => {
      probe.ledgers.push(deps.ledger);
      const executor = original.createExecutor(deps);
      return Object.freeze({
        execute(command: RegisterCommand, onRecorded?: (result: LedgerRecord) => void) {
          probe.commands.push(command);
          const result = executor.execute(command, onRecorded);
          if (!probe.results.has(command.commandId)) probe.results.set(command.commandId, result);
          return result;
        },
        recorded: (commandId: CommandId) => executor.recorded(commandId),
      });
    },
  };
});

beforeEach(() => {
  probe.ledgers = [];
  probe.commands = [];
  probe.results = new Map();
});

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const NOTHING_WRITTEN: LedgerRecord = { outcome: 'rejected', rejection: 'basketClosed' };

/** What a lane's session uses of the register's services, whichever bench built them. */
interface Register {
  readonly cashier: CashierAdapter;
  readonly store: BasketStore;
  readonly requests: RequestService;
  /** Null where nothing can set a fault, as in production. */
  readonly faults: FaultSwitch | null;
  /** Moves the fake clock on, and lets pending promise callbacks run. */
  advance(ms: number): Promise<void>;
}

/** Distributes Omit over a union, so each action keeps its own fields. */
type ActionWithout<K extends PropertyKey> = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, K>
    : never
  : never;

function registerOf(bench: Bench): Register {
  return {
    cashier: bench.cashier,
    store: bench.store,
    requests: bench.requests,
    faults: bench.faults,
    advance: bench.advance,
  };
}

function scopeOf(register: Register, lane: LaneLabel): BasketScope {
  const snapshot = register.store.current(lane);
  if (snapshot === null) throw new Error('expected an open lane');
  return { basketId: snapshot.basket.id, generation: snapshot.basket.generation };
}

/** An action for the lane's current generation. */
function actNow(
  register: Register,
  lane: LaneLabel,
  action: ActionWithout<'generation'>,
): Promise<CommandResult> {
  const generation = scopeOf(register, lane).generation;
  return register.cashier.act({ kind: 'lane', lane }, { ...action, generation } as CashierAction);
}

/** The shopper drafts a request on an item's active line of the lane and confirms it. */
function send(register: Register, lane: LaneLabel, sku: string, proposal: Proposal): Request {
  const at = scopeOf(register, lane);
  const line = register.store
    .current(lane)
    ?.basket.lines.find((candidate) => candidate.sku === sku && candidate.quantity > 0);
  if (line === undefined) throw new Error(`expected an active ${sku} line`);
  const drafted = register.requests.draft(at, line.lineId, proposal);
  if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
  const submitted = register.requests.submit(at, drafted.value.draftId);
  if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
  return submitted.value;
}

/** The cashier approves the request at the version it shows now. */
function approve(register: Register, lane: LaneLabel, request: Request): Promise<CommandResult> {
  const scope = { basketId: request.basketId, generation: request.generation };
  const now = register.requests.request(scope, request.requestId);
  if (now === null) throw new Error('expected the request');
  return register.cashier.act(
    { kind: 'lane', lane },
    {
      type: 'ApplyRequest',
      generation: now.generation,
      requestId: now.requestId,
      requestVersion: now.version,
    },
  );
}

/**
 * Takes a lane through a session that leaves every kind of record. In its first generation: an
 * applied sample and scan, a second sample the register refuses and, where a fault can be set, an
 * approval whose write is lost, which is recorded `unknown`. Then Reset, and an applied sample in
 * the second generation. Returns the lane's generations, oldest first.
 */
async function busyLane(register: Register, lane: LaneLabel): Promise<BasketScope[]> {
  const first = scopeOf(register, lane);
  expect(await actNow(register, lane, { type: 'LoadSample' })).toEqual(APPLIED);
  expect(await actNow(register, lane, { type: 'LoadSample' })).toEqual(rejected('notAllowed'));
  expect(await actNow(register, lane, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
  if (register.faults !== null) {
    const request = send(register, lane, COFFEE, { kind: 'setQuantity', quantity: 1 });
    register.faults.setCommitFault(lane, { kind: 'lost' });
    expect(await approve(register, lane, request)).toEqual(APPLIED);
    await register.advance(0);
    register.faults.clear(lane);
  }
  expect(await actNow(register, lane, { type: 'Reset' })).toEqual(APPLIED);
  const second = scopeOf(register, lane);
  expect(second.generation).toBe(first.generation + 1);
  expect(await actNow(register, lane, { type: 'LoadSample' })).toEqual(APPLIED);
  return [first, second];
}

/** The commands handed to an executor for any of these generations, in order. */
function commandsOf(scopes: readonly BasketScope[]): RegisterCommand[] {
  const baskets = new Set<BasketId>(scopes.map(({ basketId }) => basketId));
  return probe.commands.filter(({ basketId }) => baskets.has(basketId));
}

/** Every record the kept ledgers answer for a command now. */
function recordsOf(commandId: CommandId | null): LedgerRecord[] {
  if (commandId === null) throw new Error('expected a command ID');
  return probe.ledgers.flatMap((ledger) => {
    const record = ledger.get(commandId);
    return record === null ? [] : [record];
  });
}

/** The result the executor gave for a command. */
function resultOf(commandId: CommandId | null): Promise<LedgerRecord> {
  const result = commandId === null ? undefined : probe.results.get(commandId);
  if (result === undefined) throw new Error('expected the command to have reached an executor');
  return result;
}

/**
 * While the lane is open: every command of these generations is recorded by exactly one kept
 * ledger, the records hold each of `outcomes` and nothing else, and some command is of the first,
 * earlier generation. Returns the commands.
 */
function expectHeld(
  scopes: readonly BasketScope[],
  outcomes: readonly LedgerRecord['outcome'][],
): RegisterCommand[] {
  const commands = commandsOf(scopes);
  for (const { commandId } of commands) expect(recordsOf(commandId)).toHaveLength(1);
  const held = new Set(commands.flatMap(({ commandId }) => recordsOf(commandId)));
  expect(new Set([...held].map(({ outcome }) => outcome))).toEqual(new Set(outcomes));
  const earlier = scopes[0]?.basketId;
  expect(commands.some(({ basketId }) => basketId === earlier)).toBe(true);
  return commands;
}

/** Once the lane has closed: no kept ledger answers any of its commands. */
function expectForgotten(commands: readonly RegisterCommand[]): void {
  expect(commands.length).toBeGreaterThan(0);
  for (const { commandId } of commands) expect(recordsOf(commandId)).toEqual([]);
}

/**
 * What a listener of the lane's `laneClosed` finds of these commands' records when it is told:
 * one entry per delivery, with every record any kept ledger still answers.
 */
function recordsAtClose(
  bus: EventBus,
  lane: LaneLabel,
  commands: readonly RegisterCommand[],
): LedgerRecord[][] {
  const found: LedgerRecord[][] = [];
  bus.subscribeLane(lane, (message) => {
    if (message.kind !== 'laneClosed') return;
    found.push(commands.flatMap(({ commandId }) => recordsOf(commandId)));
  });
  return found;
}

/** Another lane goes on: its records are answered, and its next write applies and is recorded. */
async function expectUntouched(register: Register, lane: LaneLabel): Promise<void> {
  const scope = scopeOf(register, lane);
  const before = commandsOf([scope]);
  expect(before.length).toBeGreaterThan(0);
  for (const { commandId } of before) expect(recordsOf(commandId)).toHaveLength(1);
  expect(await actNow(register, lane, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
  const after = commandsOf([scope]);
  expect(after).toHaveLength(before.length + 1);
  for (const { commandId } of after) expect(recordsOf(commandId)).toHaveLength(1);
}

describe('[T01] a closed lane’s command records are forgotten, by every route that closes it (EC-PAIR-31)', () => {
  it('[T01] closing a lane in the register core’s store leaves no ledger record of any command of it, of either generation, and keeps every other lane’s', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    bench.open(LANE_B);
    const register = registerOf(bench);
    const generationsA = await busyLane(register, LANE_A);
    await bench.loadSample(LANE_B);
    const commandsA = expectHeld(generationsA, ['applied', 'rejected', 'unknown']);
    const atClose = recordsAtClose(bench.bus, LANE_A, commandsA);

    bench.store.closeLane(LANE_A);
    await bench.settle();

    expect(atClose).toEqual([[]]);
    expectForgotten(commandsA);
    await expectUntouched(register, LANE_B);
    expect(bench.problems()).toEqual([]);
  });

  it('[T01] closing a lane through the composed services leaves no ledger record of any command of it, and keeps every other lane’s', async () => {
    const { scheduler, capture, deps } = serviceDeps({ random: createSeededRandom(21) });
    const faults = createFaultSwitch();
    const services = createRegisterServices({ ...deps, faults });
    const register: Register = {
      cashier: services.cashier,
      store: services.store,
      requests: services.requests,
      faults,
      advance: (ms) => scheduler.advanceByAsync(ms),
    };
    services.openLane(LANE_A);
    services.openLane(LANE_B);
    const generationsA = await busyLane(register, LANE_A);
    expect(await actNow(register, LANE_B, { type: 'LoadSample' })).toEqual(APPLIED);
    const commandsA = expectHeld(generationsA, ['applied', 'rejected', 'unknown']);
    const atClose = recordsAtClose(services.bus, LANE_A, commandsA);

    services.closeLane(LANE_A);
    await register.advance(0);

    expect(services.store.hasLane(LANE_A)).toBe(false);
    expect(atClose).toEqual([[]]);
    expectForgotten(commandsA);
    await expectUntouched(register, LANE_B);
    expect(capture.records().filter((record) => Number(record['level']) >= 40)).toEqual([]);
  });

  it('[T01] when a lane’s idle session expires, the server holds no ledger record of any command of the lane, and keeps every other lane’s', async () => {
    const bench = createSessionBench();
    const register: Register = {
      cashier: bench.services.cashier,
      store: bench.services.store,
      requests: bench.services.requests,
      faults: bench.services.faults,
      advance: (ms) => bench.scheduler.advanceByAsync(ms),
    };
    const laneA = openSessionLane(bench, LANE_A);
    const generationsA = await busyLane(register, LANE_A);
    const commandsA = expectHeld(generationsA, ['applied', 'rejected']);
    const atClose = recordsAtClose(bench.services.bus, LANE_A, commandsA);
    // Lane B opens later, so its session outlives lane A's.
    await register.advance(10 * MINUTE);
    const laneB = openSessionLane(bench, LANE_B);
    expect(await actNow(register, LANE_B, { type: 'LoadSample' })).toEqual(APPLIED);

    await register.advance(bench.config.timing.sessionIdleMs - 10 * MINUTE);

    expect(bench.closedByStore).toEqual([LANE_A]);
    expect(closesIn(laneA.messages)).toBe(1);
    expect(closesIn(laneB.messages)).toBe(0);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(atClose).toEqual([[]]);
    expectForgotten(commandsA);
    await expectUntouched(register, LANE_B);
    expect(bench.capture.records().filter((record) => Number(record['level']) >= 40)).toEqual([]);
  });

  it('[T01] writes in flight when their lane closes settle as before, keep no record, and change nothing of another lane', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const bench = createBench();
      bench.open(LANE_A);
      bench.open(LANE_B);
      await bench.loadSample(LANE_A);
      await bench.loadSample(LANE_B);
      const requestB = bench.send(LANE_B, COFFEE, { kind: 'setQuantity', quantity: 1 });
      const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
      const first = bench.scope(LANE_A);
      const reads = bench.faults.commitReads(LANE_A);

      // A slow scan holds the first generation's queue; the approval waits behind it, and Reset
      // behind the approval. The approved write joins the queue when the approval is taken, so
      // behind Reset, and is then held by a delay; so is a cashier's scan of the second generation.
      bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });
      const scan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
      await bench.settle();
      bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
      const approval = bench.decide(LANE_A, 'ApplyRequest', request);
      const reset = bench.actNow(LANE_A, { type: 'Reset' });
      await bench.advance(5_000);
      expect(await scan).toEqual(APPLIED);
      expect(await approval).toEqual(APPLIED);
      expect(await reset).toEqual(APPLIED);
      const second = bench.scope(LANE_A);
      expect(second.generation).toBe(first.generation + 1);
      let slowAnswer: CommandResult | null = null;
      const slowScan = bench.actNow(LANE_A, { type: 'Scan', sku: TEA });
      void slowScan.then((result) => {
        slowAnswer = result;
      });
      await bench.settle();

      // Both writes have started and wait on the register; neither has a record yet.
      const approvedId = bench.request(LANE_A, request.requestId, first.generation).commandId;
      const [slow] = commandsOf([second]);
      const slowId = slow?.commandId ?? null;
      expect(bench.request(LANE_A, request.requestId, first.generation).status).toBe(
        'APPROVED_PENDING',
      );
      expect(bench.faults.commitReads(LANE_A)).toBe(reads + 3);
      expect(slowAnswer).toBeNull();
      expect(recordsOf(approvedId)).toEqual([]);
      expect(recordsOf(slowId)).toEqual([]);
      const commandsA = commandsOf([first, second]);
      expect(commandsA.filter(({ commandId }) => recordsOf(commandId).length === 1)).toHaveLength(
        commandsA.length - 2,
      );
      const basketB = bench.basket(LANE_B);

      bench.store.closeLane(LANE_A);

      // The cashier's write is answered sessionExpired, as before. Each write settles with the
      // register's refusal: nothing is written to a basket the store no longer holds.
      expect(await slowScan).toEqual(rejected('sessionExpired'));
      expect(await resultOf(approvedId)).toEqual(NOTHING_WRITTEN);
      expect(await resultOf(slowId)).toEqual(NOTHING_WRITTEN);
      await bench.settle();
      expect(bench.faults.commitReads(LANE_A)).toBe(reads + 3);
      expect(bench.store.snapshot(first)).toBeNull();
      expect(bench.store.snapshot(second)).toBeNull();
      const written = bench
        .eventsOf(LANE_A)
        .flatMap((event) => (event.kind === 'lineChanged' ? [event.payload.commandId] : []));
      expect(written).not.toContain(approvedId);
      expect(written).not.toContain(slowId);
      // No ledger keeps their records, or any other record of the lane.
      expectForgotten(commandsA);
      await bench.advance(60_000);
      expectForgotten(commandsA);

      // Lane B: its basket and records are as they were, its next write applies, and its open
      // request still reconciles, from its own lane's record.
      expect(bench.basket(LANE_B)).toEqual(basketB);
      await expectUntouched(registerOf(bench), LANE_B);
      expect(bench.request(LANE_B, requestB.requestId).status).toBe('QUEUED');
      expect(await bench.decide(LANE_B, 'ApplyRequest', requestB)).toEqual(APPLIED);
      await bench.settle();
      const approvedB = bench.request(LANE_B, requestB.requestId);
      expect(approvedB).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      expect(recordsOf(approvedB.commandId)).toEqual([
        { outcome: 'applied', revision: bench.basket(LANE_B).revision },
      ]);
      expect(bench.problems()).toEqual([]);
      // Let the process report any rejection that nothing handled.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

describe('[T08] while a lane is open, an earlier generation’s request reads its command’s record', () => {
  it('[T08] after End, and a Reset after it, each command of the ended generation keeps one record in the lane’s one ledger, until the lane closes', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    bench.open(LANE_B);
    const ended = bench.scope(LANE_A);
    expect(await bench.actNow(LANE_A, { type: 'LoadSample' })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('CLOSED');
    // A write to the ended basket is refused, and recorded once like any other.
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(
      rejected('basketClosed'),
    );
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    const later = bench.scope(LANE_A);
    expect(later.generation).toBe(ended.generation + 1);
    expect(await bench.actNow(LANE_A, { type: 'LoadSample' })).toEqual(APPLIED);
    await bench.loadSample(LANE_B);

    const commandsA = expectHeld([ended, later], ['applied', 'rejected']);
    expect(commandsOf([ended])).toHaveLength(3);
    // One ledger holds every record of the lane, of both generations, and none of lane B's.
    const ledgersOfA = new Set(
      probe.ledgers.filter((ledger) =>
        commandsA.some(({ commandId }) => ledger.get(commandId) !== null),
      ),
    );
    expect(ledgersOfA.size).toBe(1);
    const [ledgerA] = ledgersOfA;
    const commandsB = commandsOf([bench.scope(LANE_B)]);
    expect(commandsB).toHaveLength(1);
    expect(commandsB.map(({ commandId }) => ledgerA?.get(commandId))).toEqual([null]);

    bench.store.closeLane(LANE_A);
    await bench.settle();

    expectForgotten(commandsA);
    await expectUntouched(registerOf(bench), LANE_B);
    expect(bench.problems()).toEqual([]);
  });

  it('[T08] after Reset, an approved write applied without confirmation is VERIFIED from the lane’s record when the old generation’s request turns UNCERTAIN', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const reads = bench.faults.commitReads(LANE_A);
    bench.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });

    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.settle();
    bench.faults.clear(LANE_A);
    // The write took effect, but the register could not confirm it.
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    const old = bench.scope(LANE_A).generation;
    const { commandId } = bench.request(LANE_A, request.requestId, old);
    expect(recordsOf(commandId)).toEqual([{ outcome: 'unknown' }]);

    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    expect(bench.scope(LANE_A).generation).toBe(old + 1);
    expect(bench.request(LANE_A, request.requestId, old).status).toBe('APPROVED_PENDING');
    expect(recordsOf(commandId)).toEqual([{ outcome: 'unknown' }]);

    await bench.advance(9_999);
    expect(bench.request(LANE_A, request.requestId, old).status).toBe('APPROVED_PENDING');
    await bench.advance(1);
    // Only the record can settle it: without one the request would stay UNCERTAIN.
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(bench.request(LANE_A, request.requestId, old)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { quantity: 1 },
    });
    expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
    expect(bench.problems()).toEqual([]);
  });

  it('[T08] after Reset, an earlier generation’s request left UNCERTAIN while the source was stale is VERIFIED from the lane’s record when the source turns live again', async () => {
    const bench = createBench();
    bench.open(LANE_A);
    await bench.loadSample(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    await bench.advance(bench.deps.config.timing.staleAfterMs);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('stale');

    bench.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.settle();
    bench.faults.clear(LANE_A);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    const old = bench.scope(LANE_A).generation;
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);

    // At its deadline the old request turns UNCERTAIN; while the source is stale nothing settles it.
    await bench.advance(10_000);
    expect(bench.request(LANE_A, request.requestId, old).status).toBe('UNCERTAIN');
    await bench.advance(60_000);
    expect(bench.request(LANE_A, request.requestId, old).status).toBe('UNCERTAIN');

    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
    expect(bench.request(LANE_A, request.requestId, old)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { quantity: 1 },
    });
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    expect(bench.problems()).toEqual([]);
  });
});
