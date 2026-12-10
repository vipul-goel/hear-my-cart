/*
 * The command records of each open lane, through the registry the register core keeps them in:
 * lanes from the real store, the domain's serial queue, and a register port double that keeps every
 * write and answers as a test tells it. Every ledger the registry hands an executor is kept here,
 * so a test can ask a lane's ledger directly.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CommandIdSchema, type CommandId, type LaneLabel } from '@hear-my-cart/contracts';
import type { RegisterCommand } from '@hear-my-cart/domain/commands';
import type * as ExecutorModule from '@hear-my-cart/domain/executor';
import {
  createLedger,
  createSerialQueue,
  type CommandLedger,
  type ExecutorDeps,
  type LedgerRecord,
  type RegisterPort,
} from '@hear-my-cart/domain/executor';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import { reduceLane } from '@hear-my-cart/domain/lane';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../bus/index.js';
import { laneLabel, serviceDeps } from '../bus/test-support.js';
import { createStoreCore, type LaneEntry } from '../store/index.js';
import { createLaneCommands } from './lane-commands.js';

/** Every ledger handed to an executor, in order. */
const kept = vi.hoisted(() => ({ ledgers: [] as CommandLedger[] }));

vi.mock('@hear-my-cart/domain/executor', async (importOriginal) => {
  const original = await importOriginal<typeof ExecutorModule>();
  return {
    ...original,
    createExecutor: (deps: ExecutorDeps) => {
      kept.ledgers.push(deps.ledger);
      return original.createExecutor(deps);
    },
  };
});

beforeEach(() => {
  kept.ledgers = [];
});

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');
const APPLIED: LedgerRecord = { outcome: 'applied', revision: 1 };
const REFUSED: LedgerRecord = { outcome: 'rejected', rejection: 'lineChanged' };
const UNKNOWN: LedgerRecord = { outcome: 'unknown' };

interface PortDouble extends RegisterPort {
  /** Every command written, in order. */
  readonly writes: RegisterCommand[];
  /** How each later write is answered. */
  answerWith(answer: (command: RegisterCommand) => Promise<LedgerRecord>): void;
}

/** A register port that keeps each write and answers `applied` at revision 1 unless told otherwise. */
function createPortDouble(): PortDouble {
  const writes: RegisterCommand[] = [];
  let answer: (command: RegisterCommand) => Promise<LedgerRecord> = () => Promise.resolve(APPLIED);
  return {
    writes,
    answerWith(next) {
      answer = next;
    },
    write(command) {
      writes.push(command);
      return answer(command);
    },
  };
}

function bench() {
  const { deps, scheduler } = serviceDeps();
  const bus = createEventBus(deps);
  const store = createStoreCore({ ...deps, bus, ids: createIdSource(deps.random) });
  const port = createPortDouble();
  const commands = createLaneCommands({ port, queue: createSerialQueue() });
  let drawn = 0;

  function open(label: LaneLabel): LaneEntry {
    store.port.openLane(label);
    const lane = store.laneOf(label);
    if (lane === null) throw new Error('expected an open lane');
    return lane;
  }

  /** Closes the lane in the store, then forgets its records, as the register core does. */
  function close(lane: LaneEntry): void {
    store.port.closeLane(lane.label);
    commands.forget(lane);
  }

  /** A scan of the lane's current generation, with a command ID of its own. */
  function scan(lane: LaneEntry): RegisterCommand {
    drawn += 1;
    return {
      type: 'Scan',
      commandId: CommandIdSchema.parse(`command-${String(drawn)}`),
      ...store.current(lane).scope,
      requestId: null,
      sku: 'TEA',
    };
  }

  /** The lane's Reset, taken as the cashier adapter takes the lane step. */
  function reset(lane: LaneEntry): void {
    const generation = store.current(lane).scope.generation;
    const step = reduceLane(store.laneState(lane), { type: 'reset', generation }, store.ctx());
    if (step.outcome !== 'applied') throw new Error('expected Reset to apply');
    store.commitLane(lane, step.state, step.effects);
  }

  /** The lane's End with no request open, taken as the cashier adapter takes the lane step. */
  function end(lane: LaneEntry): void {
    const generation = store.current(lane).scope.generation;
    const action = { type: 'end', generation, openRequest: null } as const;
    const step = reduceLane(store.laneState(lane), action, store.ctx());
    if (step.outcome !== 'applied') throw new Error('expected End to apply');
    store.commitLane(lane, step.state, step.effects);
  }

  /** Lets pending promise callbacks run without moving time. */
  async function settle(): Promise<void> {
    await scheduler.advanceByAsync(0);
  }

  return { store, port, commands, open, close, scan, reset, end, settle };
}

/** What every kept ledger answers for a command now. */
function answers(commandId: CommandId): (LedgerRecord | null)[] {
  return kept.ledgers.map((ledger) => ledger.get(commandId));
}

/** What a call throws, or null when it returns. */
function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (error: unknown) {
    return error;
  }
  return null;
}

describe('[T09] one executor and one ledger per open lane', () => {
  it('[T01][T09] each open lane gets an executor and a ledger of its own at its first need, the same ones for as long as it is open', async () => {
    const { open, commands, scan } = bench();
    const a = open(LANE_A);
    const b = open(LANE_B);
    const ofA = scan(a);

    // Reading a record creates nothing.
    expect(commands.recorded(a, ofA.commandId)).toBeNull();
    expect(kept.ledgers).toHaveLength(0);

    const executorA = commands.executorOf(a);
    const executorB = commands.executorOf(b);
    expect(commands.executorOf(a)).toBe(executorA);
    expect(commands.executorOf(b)).toBe(executorB);
    expect(executorB).not.toBe(executorA);
    // One ledger for each executor: no two executors share one.
    expect(kept.ledgers).toHaveLength(2);
    expect(kept.ledgers[0]).not.toBe(kept.ledgers[1]);

    expect(await executorA.execute(ofA)).toEqual(APPLIED);
    expect(commands.recorded(a, ofA.commandId)).toEqual(APPLIED);
    expect(commands.recorded(b, ofA.commandId)).toBeNull();
    expect(executorB.recorded(ofA.commandId)).toBeNull();
    expect(answers(ofA.commandId)).toEqual([APPLIED, null]);
  });

  it('[T09] a repeated or in-flight command ID gets the recorded or pending result, and the register port gets one write', async () => {
    const { open, commands, port, scan, settle } = bench();
    const a = open(LANE_A);
    const held = Promise.withResolvers<LedgerRecord>();
    port.answerWith(() => held.promise);
    const command = scan(a);

    const first = commands.executorOf(a).execute(command);
    const inFlight = commands.executorOf(a).execute({ ...command });
    await settle();
    expect(port.writes).toHaveLength(1);
    held.resolve(APPLIED);
    expect(await first).toEqual(APPLIED);
    expect(await inFlight).toEqual(APPLIED);

    port.answerWith(() => Promise.resolve(REFUSED));
    expect(await commands.executorOf(a).execute(command)).toEqual(APPLIED);
    expect(port.writes).toHaveLength(1);
    expect(commands.recorded(a, command.commandId)).toEqual(APPLIED);
  });

  it('[T08] an unknown result is never replaced: the command is never written again, and its record stays unknown', async () => {
    const { open, commands, port, scan } = bench();
    const a = open(LANE_A);
    port.answerWith(() => Promise.resolve(UNKNOWN));
    const lost = scan(a);
    expect(await commands.executorOf(a).execute(lost)).toEqual(UNKNOWN);

    port.answerWith(() => Promise.resolve(APPLIED));
    expect(await commands.executorOf(a).execute(lost)).toEqual(UNKNOWN);
    expect(port.writes).toHaveLength(1);
    // The lane's ledger keeps the first record, whatever is recorded for the command later.
    const [ledger] = kept.ledgers;
    expect(ledger?.record(lost.commandId, APPLIED)).toEqual(UNKNOWN);
    expect(commands.recorded(a, lost.commandId)).toEqual(UNKNOWN);

    // A port that fails cannot say whether the write took effect: that is unknown too, for good.
    port.answerWith(() => Promise.reject(new Error('the register went away')));
    const failed = scan(a);
    expect(await commands.executorOf(a).execute(failed)).toEqual(UNKNOWN);
    port.answerWith(() => Promise.resolve(APPLIED));
    expect(await commands.executorOf(a).execute(failed)).toEqual(UNKNOWN);
    expect(port.writes).toHaveLength(2);
  });

  it('[T08] every generation of a lane uses the lane’s one ledger: after Reset an earlier generation’s record is read, until the lane closes', async () => {
    const { open, close, commands, port, scan, reset } = bench();
    const a = open(LANE_A);
    const before = scan(a);
    port.answerWith(() => Promise.resolve(UNKNOWN));
    expect(await commands.executorOf(a).execute(before)).toEqual(UNKNOWN);

    reset(a);
    const after = scan(a);
    expect(after.generation).toBe(before.generation + 1);
    expect(after.basketId).not.toBe(before.basketId);
    port.answerWith(() => Promise.resolve(APPLIED));
    expect(await commands.executorOf(a).execute(after)).toEqual(APPLIED);

    expect(kept.ledgers).toHaveLength(1);
    expect(commands.recorded(a, before.commandId)).toEqual(UNKNOWN);
    expect(commands.recorded(a, after.commandId)).toEqual(APPLIED);
    // The earlier generation's command is still never written again.
    expect(await commands.executorOf(a).execute(before)).toEqual(UNKNOWN);
    expect(port.writes.map(({ commandId }) => commandId)).toEqual([
      before.commandId,
      after.commandId,
    ]);

    close(a);
    expect(commands.recorded(a, before.commandId)).toBeNull();
    expect(commands.recorded(a, after.commandId)).toBeNull();
  });

  it('[T08] a generation closed by End keeps its records in the lane’s ledger: after End, and a Reset after it, its command is read and never written again, until the lane closes', async () => {
    const { store, open, close, commands, port, scan, end, reset } = bench();
    const a = open(LANE_A);
    const ended = scan(a);
    expect(await commands.executorOf(a).execute(ended)).toEqual(APPLIED);

    end(a);
    expect(store.current(a).basket.state).toBe('CLOSED');
    expect(commands.recorded(a, ended.commandId)).toEqual(APPLIED);
    reset(a);
    const later = scan(a);
    expect(later.generation).toBe(ended.generation + 1);
    expect(await commands.executorOf(a).execute(later)).toEqual(APPLIED);

    expect(kept.ledgers).toHaveLength(1);
    expect(commands.recorded(a, ended.commandId)).toEqual(APPLIED);
    port.answerWith(() => Promise.resolve(REFUSED));
    expect(await commands.executorOf(a).execute(ended)).toEqual(APPLIED);
    expect(port.writes.map(({ commandId }) => commandId)).toEqual([
      ended.commandId,
      later.commandId,
    ]);

    close(a);
    expect(commands.recorded(a, ended.commandId)).toBeNull();
    expect(commands.recorded(a, later.commandId)).toBeNull();
  });

  it('[T09] forgetting a lane that is still open is refused, and its records still guard its writes', async () => {
    const { open, commands, port, scan } = bench();
    const a = open(LANE_A);
    const command = scan(a);
    expect(await commands.executorOf(a).execute(command)).toEqual(APPLIED);

    expect(() => {
      commands.forget(a);
    }).toThrow(/only once the lane has closed/);
    expect(commands.recorded(a, command.commandId)).toEqual(APPLIED);
    expect(await commands.executorOf(a).execute(command)).toEqual(APPLIED);
    expect(port.writes).toHaveLength(1);
    expect(kept.ledgers).toHaveLength(1);
  });
});

describe('[T01] a lane’s command records live as long as the lane (EC-PAIR-31)', () => {
  it('[T01] a lane’s records are its own: another lane, and a later lane that draws the same label, read none of them', async () => {
    const { open, close, commands, scan } = bench();
    const first = open(LANE_A);
    const b = open(LANE_B);
    const command = scan(first);
    expect(await commands.executorOf(first).execute(command)).toEqual(APPLIED);
    expect(commands.recorded(b, command.commandId)).toBeNull();

    close(first);
    const again = open(LANE_A);
    expect(again).not.toBe(first);
    expect(again.label).toBe(first.label);
    expect(commands.recorded(again, command.commandId)).toBeNull();
    expect(commands.executorOf(again).recorded(command.commandId)).toBeNull();
    expect(answers(command.commandId)).toEqual([null, null]);
  });

  it('[T01] once a lane closes, its ledger answers nothing, for the executor that held it too, and every other lane keeps its own', async () => {
    const { open, close, commands, port, scan } = bench();
    const a = open(LANE_A);
    const b = open(LANE_B);
    const executorA = commands.executorOf(a);
    const sent = [scan(a), scan(a), scan(a)];
    const outcomes = [APPLIED, REFUSED, UNKNOWN];
    const byId = new Map(sent.map((command, index) => [command.commandId, outcomes[index]]));
    port.answerWith((command) => Promise.resolve(byId.get(command.commandId) ?? APPLIED));
    for (const command of sent) await executorA.execute(command);
    const ofB = scan(b);
    expect(await commands.executorOf(b).execute(ofB)).toEqual(APPLIED);
    const [ledgerA, ledgerB] = kept.ledgers;

    // While the lane is open, each record is answered.
    expect(sent.map(({ commandId }) => commands.recorded(a, commandId))).toEqual(outcomes);
    expect(sent.map(({ commandId }) => executorA.recorded(commandId))).toEqual(outcomes);

    close(a);
    for (const { commandId } of sent) {
      expect(commands.recorded(a, commandId)).toBeNull();
      expect(executorA.recorded(commandId)).toBeNull();
      expect(ledgerA?.get(commandId)).toBeNull();
    }
    expect(commands.recorded(b, ofB.commandId)).toEqual(APPLIED);
    expect(ledgerB?.get(ofB.commandId)).toEqual(APPLIED);
    // Forgetting again changes nothing.
    expect(() => {
      commands.forget(a);
    }).not.toThrow();
    expect(commands.recorded(b, ofB.commandId)).toEqual(APPLIED);
  });

  it('[T01] a forgotten ledger checks a late record as the domain’s ledger does, returns it, and keeps it nowhere', () => {
    const { open, close, commands } = bench();
    const a = open(LANE_A);
    commands.executorOf(a);
    const [ledger] = kept.ledgers;
    if (ledger === undefined) throw new Error('expected the lane’s ledger');
    close(a);

    const late = CommandIdSchema.parse('command-late');
    const record = ledger.record(late, { outcome: 'applied', revision: 3 });
    expect(record).toEqual({ outcome: 'applied', revision: 3 });
    expect(Object.isFrozen(record)).toBe(true);
    expect(ledger.get(late)).toBeNull();

    const malformed = JSON.parse('{"outcome":"applied","revision":-1}') as LedgerRecord;
    const byTheDomain = thrownBy(() => createLedger().record(late, malformed));
    expect(byTheDomain).toBeInstanceOf(TypeError);
    const byTheLane = thrownBy(() => ledger.record(late, malformed));
    expect(byTheLane).toBeInstanceOf(TypeError);
    expect(byTheLane).toEqual(byTheDomain);
    expect(ledger.get(late)).toBeNull();
  });

  it('[T01] a write in flight when its lane closes settles with its record, which no ledger keeps', async () => {
    const { open, close, commands, port, scan, settle } = bench();
    const a = open(LANE_A);
    const held = Promise.withResolvers<LedgerRecord>();
    port.answerWith(() => held.promise);
    const executor = commands.executorOf(a);
    const command = scan(a);
    const result = executor.execute(command);
    await settle();
    expect(port.writes).toHaveLength(1);

    close(a);
    held.resolve(APPLIED);
    expect(await result).toEqual(APPLIED);
    expect(executor.recorded(command.commandId)).toBeNull();
    expect(commands.recorded(a, command.commandId)).toBeNull();
    expect(answers(command.commandId)).toEqual([null]);
  });

  it('[T01] nothing is held for a lane that is not open: a command handed to it is recorded nowhere, and any call naming it drops what was held', async () => {
    const { store, open, commands, port, scan } = bench();
    const a = open(LANE_A);
    const executor = commands.executorOf(a);
    const before = scan(a);
    expect(await executor.execute(before)).toEqual(APPLIED);

    // The store has closed the lane; the registry was not told yet.
    store.port.closeLane(LANE_A);
    expect(a.open).toBe(false);
    expect(commands.recorded(a, before.commandId)).toBeNull();
    expect(executor.recorded(before.commandId)).toBeNull();

    const late = scan(a);
    const unheld = commands.executorOf(a);
    expect(unheld).not.toBe(executor);
    expect(await unheld.execute(late)).toEqual(APPLIED);
    expect(unheld.recorded(late.commandId)).toBeNull();
    expect(commands.recorded(a, late.commandId)).toBeNull();
    expect(commands.executorOf(a)).not.toBe(unheld);
    expect(answers(late.commandId).every((record) => record === null)).toBe(true);
    expect(answers(before.commandId).every((record) => record === null)).toBe(true);
    expect(port.writes).toHaveLength(2);
  });
});

describe('[F07] only the cashier adapter runs a register command', () => {
  const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
  const productionFiles = readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .filter((name) => !name.endsWith('.test.ts') && !name.endsWith('test-support.ts'))
    .map((name) => join(sourceRoot, name));
  const pathOf = (file: string): string => relative(sourceRoot, file).split(sep).join('/');
  const callersOf = (call: RegExp): string[] =>
    productionFiles.filter((file) => call.test(readFileSync(file, 'utf8'))).map(pathOf);

  it('[F07] in the server’s production code only the cashier adapter hands a command to an executor, and only the register port applies one; the lane registry runs none', () => {
    expect(productionFiles.length).toBeGreaterThan(20);
    expect(productionFiles.map(pathOf)).toContain('services/cashier/lane-commands.ts');
    expect(callersOf(/\bexecute\s*\(/)).toEqual(['services/cashier/adapter.ts']);
    expect(callersOf(/\bapplyCommand\s*\(/)).toEqual(['services/cashier/register-port.ts']);
  });
});
