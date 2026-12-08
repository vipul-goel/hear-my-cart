import { BasketIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  classifyRejection,
  type RegisterCommand,
  type SetQuantityCommand,
} from '../commands/index.js';
import { COFFEE, TEA, closed, line, scene, type Scene } from '../commands/test-support.js';
import { reduceRequests, type RequestAction } from '../requests/index.js';
import {
  createExecutor,
  createLedger,
  createSerialQueue,
  type CommandExecutor,
  type CommandLedger,
  type ExecutorDeps,
  type LedgerRecord,
  type RegisterPort,
  type SerialQueue,
} from './index.js';
import {
  HeldPort,
  MemoryRegister,
  commandsOf,
  flush,
  probe,
  queuedCoffeeRequest,
} from './test-support.js';

interface Rig {
  readonly s: Scene;
  readonly ledger: CommandLedger;
  readonly queue: SerialQueue;
  readonly executor: CommandExecutor;
}

function rig(port: RegisterPort, s: Scene = scene(), ledger: CommandLedger = createLedger()): Rig {
  const queue = createSerialQueue();
  return { s, ledger, queue, executor: createExecutor({ port, queue, ledger }) };
}

/** A register over a fresh sample basket, with an executor in front of it. */
function sampleRig(seed = 1) {
  const s = scene({ seed });
  const register = new MemoryRegister(s.sample());
  return { ...rig(register, s), register };
}

interface CountingPort extends RegisterPort {
  readonly calls: number;
}

/** A port that counts its calls and answers each with `answer`. */
function countingPort(answer: () => Promise<LedgerRecord>): CountingPort {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    write: () => {
      calls += 1;
      return answer();
    },
  };
}

const UNKNOWN: LedgerRecord = { outcome: 'unknown' };

/** The same object with its fields open to change, as a careless caller might treat it. */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

describe('executing a command', () => {
  it('[T08] [T09] a command is written once and recorded as applied with the revision it produced', async () => {
    const { s, executor, ledger, register } = sampleRig();
    const before = register.basket;
    const command = s.setQuantity(line(before, COFFEE), 1);
    expect(executor.recorded(command.commandId)).toBeNull();

    const result = await executor.execute(command);
    expect(result).toEqual({ outcome: 'applied', revision: before.revision + 1 });
    expect(register.basket.revision).toBe(before.revision + 1);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(ledger.get(command.commandId)).toBe(result);
    expect(executor.recorded(command.commandId)).toBe(result);
  });

  it('[T08] [T09] a refused write is recorded as rejected with its reason', async () => {
    const { s, executor, register } = sampleRig();
    const coffee = line(register.basket, COFFEE);
    const stale = s.setQuantity(coffee, 1, { version: coffee.version + 1 });
    expect(await executor.execute(stale)).toEqual({
      outcome: 'rejected',
      rejection: 'lineChanged',
    });
    expect(classifyRejection('lineChanged')).toBe('lineChanged');

    const outOfRange = s.setQuantity(coffee, 100);
    expect(await executor.execute(outOfRange)).toEqual({
      outcome: 'rejected',
      rejection: 'quantityOutOfRange',
    });
    expect(executor.recorded(outOfRange.commandId)).toEqual({
      outcome: 'rejected',
      rejection: 'quantityOutOfRange',
    });

    register.basket = closed(register.basket);
    const late = s.scan(TEA);
    expect(await executor.execute(late)).toEqual({
      outcome: 'rejected',
      rejection: 'basketClosed',
    });
    expect(line(register.basket, COFFEE).quantity).toBe(2);
  });

  it('[T08] [T09] a repeated command ID returns the first result, writes nothing and skips onRecorded', async () => {
    const { s, executor, register } = sampleRig();
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    const hooks: LedgerRecord[] = [];
    const first = await executor.execute(command, (record) => hooks.push(record));

    // The basket moves on; a repeat still gets the first result and never reaches the register.
    await executor.execute(s.scan(TEA));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await executor.execute(command, (record) => hooks.push(record))).toBe(first);
    }
    expect(hooks).toEqual([first]);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(line(register.basket, COFFEE).quantity).toBe(1);

    const refused = s.setQuantity(line(register.basket, COFFEE), 1);
    const rejection = await executor.execute(refused);
    expect(rejection).toEqual({ outcome: 'rejected', rejection: 'noChange' });
    expect(await executor.execute(refused)).toBe(rejection);
    expect(register.writesFor(refused.commandId)).toBe(1);
  });

  it('[T08] [T09] a concurrent repeat shares the pending result, and the port sees one write', async () => {
    const port = new HeldPort();
    const { s, executor } = rig(port);
    const command = s.scan(TEA);
    const hooks: string[] = [];
    const first = probe(executor.execute(command, () => hooks.push('first')));
    const second = probe(executor.execute(command, () => hooks.push('second')));
    const third = probe(executor.execute({ ...command }, () => hooks.push('third')));
    await flush();
    expect(port.writes).toEqual([command]);
    expect([first.status, second.status, third.status]).toEqual(['pending', 'pending', 'pending']);
    expect(executor.recorded(command.commandId)).toBeNull();

    port.settle(command.commandId, { outcome: 'applied', revision: 4 });
    await flush();
    expect(first).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 4 },
    });
    expect(second.value).toBe(first.value);
    expect(third.value).toBe(first.value);
    expect(hooks).toEqual(['first']);
    expect(port.writesFor(command.commandId)).toBe(1);
  });

  it('[T08] [T09] a repeat is matched by command ID alone and is never written', async () => {
    const { s, executor, register } = sampleRig();
    const coffee = line(register.basket, COFFEE);
    const command = s.setQuantity(coffee, 1);
    const altered: RegisterCommand = { ...command, absoluteQuantity: 0 };
    const elsewhere: RegisterCommand = {
      ...command,
      basketId: BasketIdSchema.parse('basket-elsewhere'),
      generation: 9,
    };
    const results = await Promise.all([
      executor.execute(command),
      executor.execute(altered),
      executor.execute(elsewhere),
    ]);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    expect(await executor.execute(altered)).toBe(results[0]);
    expect(register.writes).toEqual([command]);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
  });

  it('[T08] [T09] the port receives the command as accepted, once, though the caller changes its object before the write', async () => {
    const { s, executor, queue, register } = sampleRig();
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    const accepted = { ...command };
    const gate = Promise.withResolvers<void>();
    const blocker = queue.run(
      { basketId: command.basketId, generation: command.generation },
      () => gate.promise,
    );
    const result = probe(executor.execute(command));
    await flush();
    expect(register.writes).toEqual([]);

    // While the task waits its turn, the caller reuses its object for another command ID and
    // quantity. Written as it now stands, it would remove the coffee line.
    const reused = command as Writable<SetQuantityCommand>;
    const otherId = s.ctx.ids.commandId();
    reused.commandId = otherId;
    reused.absoluteQuantity = 0;

    gate.resolve();
    await blocker;
    await flush();
    expect(result).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 2 },
    });
    expect(register.writes).toEqual([accepted]);
    expect(Object.isFrozen(register.writes[0])).toBe(true);
    expect(register.writesFor(accepted.commandId)).toBe(1);
    expect(register.writesFor(otherId)).toBe(0);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    expect(executor.recorded(accepted.commandId)).toEqual({ outcome: 'applied', revision: 2 });
    expect(executor.recorded(otherId)).toBeNull();
  });

  it('[T09] a double click as two command IDs bound to one line version applies once: coffee ends at one', async () => {
    const { s, executor, register } = sampleRig();
    const coffee = line(register.basket, COFFEE);
    const first = s.setQuantity(coffee, 1);
    const second = s.setQuantity(coffee, 1);
    const results = await Promise.all([executor.execute(first), executor.execute(second)]);
    expect(results).toEqual([
      { outcome: 'applied', revision: 2 },
      { outcome: 'rejected', rejection: 'lineChanged' },
    ]);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    expect(register.basket.totalPaise).toBe(90_000);
  });

  it('[T09] redelivery of one approved command ID, at once and later, applies one change', async () => {
    const { s, executor, register } = sampleRig();
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    const burst = await Promise.all(Array.from({ length: 5 }, () => executor.execute(command)));
    const later = await executor.execute(command);
    for (const result of [...burst, later]) expect(result).toBe(burst[0]);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
  });
});

describe('outcomes the register cannot confirm', () => {
  it('[T08] after a lost confirmation the result is unknown and no second write is ever sent', async () => {
    const s = scene();
    const register = new MemoryRegister(s.sample());
    // The write takes effect on the register, but the confirmation is lost.
    const lossy: RegisterPort = {
      write: async (command) => {
        await register.write(command);
        return UNKNOWN;
      },
    };
    const { executor } = rig(lossy, s);
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    const hooks: LedgerRecord[] = [];
    expect(await executor.execute(command, (record) => hooks.push(record))).toEqual(UNKNOWN);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await executor.execute(command)).toEqual(UNKNOWN);
    }
    expect(hooks).toEqual([UNKNOWN]);
    expect(executor.recorded(command.commandId)).toEqual(UNKNOWN);
    expect(register.writesFor(command.commandId)).toBe(1);
  });

  it('[T08] a port that throws or rejects is recorded unknown, resolves unknown, and is never called again', async () => {
    const answers: (() => Promise<LedgerRecord>)[] = [
      () => {
        throw new Error('the socket closed before the write was sent');
      },
      () => Promise.reject(new Error('the confirmation never arrived')),
      async () => {
        await Promise.resolve();
        throw new Error('the register went away');
      },
    ];
    for (const answer of answers) {
      const port = countingPort(answer);
      const { s, executor } = rig(port);
      const command = s.scan(TEA);
      const hooks: LedgerRecord[] = [];
      expect(await executor.execute(command, (record) => hooks.push(record))).toEqual(UNKNOWN);
      expect(await executor.execute(command)).toEqual(UNKNOWN);
      expect(executor.recorded(command.commandId)).toEqual(UNKNOWN);
      expect(hooks).toEqual([UNKNOWN]);
      expect(port.calls).toBe(1);
    }
  });

  it('[T08] a port answer that is not one of the three records counts as unknown', async () => {
    const malformed: unknown[] = [
      undefined,
      null,
      'applied',
      { outcome: 'applied' },
      { outcome: 'applied', revision: -1 },
      { outcome: 'rejected', rejection: 'registerRejected' },
      { outcome: 'rejected', rejection: 'notReady' },
      { outcome: 'failed' },
      { outcome: 'verified', revision: 3 },
    ];
    for (const answer of malformed) {
      const port = countingPort(() => Promise.resolve(answer as LedgerRecord));
      const { s, executor } = rig(port);
      const command = s.scan(TEA);
      expect(await executor.execute(command), JSON.stringify(answer)).toEqual(UNKNOWN);
      expect(await executor.execute(command)).toEqual(UNKNOWN);
      expect(port.calls).toBe(1);
    }
  });

  it('[T08] a write is never timed out or retried: one that never settles stays pending', async () => {
    const port = new HeldPort();
    const { s, executor } = rig(port);
    const command = s.scan(TEA);
    const pending = probe(executor.execute(command));
    for (let round = 0; round < 20; round += 1) await flush();
    expect(pending.status).toBe('pending');
    expect(executor.recorded(command.commandId)).toBeNull();
    const repeat = probe(executor.execute(command));
    await flush();
    expect(repeat.status).toBe('pending');
    expect(port.writesFor(command.commandId)).toBe(1);

    port.settle(command.commandId, { outcome: 'applied', revision: 2 });
    await flush();
    expect(pending.value).toEqual({ outcome: 'applied', revision: 2 });
    expect(repeat.value).toBe(pending.value);
    // The executor is given no clock and no scheduler: it has nothing to time a write out with.
    expectTypeOf<keyof ExecutorDeps>().toEqualTypeOf<'port' | 'queue' | 'ledger'>();
  });
});

describe('order and scope', () => {
  it('[T09] writes of one basket generation never overlap, and other scopes do not wait', async () => {
    const port = new HeldPort();
    const { s, executor } = rig(port);
    const first = s.scan(TEA);
    const second = s.scan(COFFEE);
    const otherBasket = s.scan(TEA, { basketId: BasketIdSchema.parse('basket-next-lane') });
    const otherGeneration = s.scan(TEA, { generation: 2 });
    const results = [first, second, otherBasket, otherGeneration].map((command) =>
      probe(executor.execute(command)),
    );
    await flush();
    expect(port.writes).toEqual([first, otherBasket, otherGeneration]);

    port.settle(otherBasket.commandId, { outcome: 'applied', revision: 1 });
    port.settle(otherGeneration.commandId, { outcome: 'applied', revision: 1 });
    await flush();
    expect(port.writes).toEqual([first, otherBasket, otherGeneration]);

    port.settle(first.commandId, { outcome: 'applied', revision: 2 });
    await flush();
    expect(port.writes).toEqual([first, otherBasket, otherGeneration, second]);
    port.settle(second.commandId, { outcome: 'applied', revision: 3 });
    await flush();
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
  });

  it('[T09] many writes to one basket generation reach the register one at a time, in call order', async () => {
    const port = new HeldPort();
    const { s, executor } = rig(port);
    const commands = Array.from({ length: 12 }, () => s.scan(TEA));
    const results = commands.map((command) => executor.execute(command));
    for (const [index, command] of commands.entries()) {
      await flush();
      expect(port.writes).toEqual(commands.slice(0, index + 1));
      expect(port.inFlight).toBe(1);
      port.settle(command.commandId, { outcome: 'applied', revision: index + 2 });
    }
    await Promise.all(results);
    expect(port.maxInFlight).toBe(1);
  });

  it('[T09] the ledger is read again just before the write: a record made meanwhile is a repeat', async () => {
    const ledger = createLedger();
    const port = new HeldPort();
    const { s, executor, queue } = rig(port, scene(), ledger);
    const command = s.scan(TEA);
    const gate = Promise.withResolvers<void>();
    const blocker = queue.run(
      { basketId: command.basketId, generation: command.generation },
      () => gate.promise,
    );
    const hooks: LedgerRecord[] = [];
    const result = probe(executor.execute(command, (record) => hooks.push(record)));
    await flush();
    // Another executor sharing the ledger records the command first.
    const elsewhere = ledger.record(command.commandId, { outcome: 'applied', revision: 6 });
    gate.resolve();
    await blocker;
    await flush();
    expect(result).toMatchObject({ status: 'fulfilled', value: elsewhere });
    expect(port.writes).toEqual([]);
    expect(hooks).toEqual([]);
  });
});

describe('onRecorded', () => {
  it('[T09] runs once inside the queue task, after the record is written and before the next task', async () => {
    const { s, executor, queue, register } = sampleRig();
    const first = s.setQuantity(line(register.basket, COFFEE), 1);
    const second = s.scan(TEA);
    const log: string[] = [];
    const firstResult = executor.execute(first, (record) => {
      log.push(`recorded ${record.outcome}`);
      // The record is written, and the basket is exactly the one the write left.
      expect(executor.recorded(first.commandId)).toBe(record);
      expect(record).toEqual({ outcome: 'applied', revision: register.basket.revision });
      expect(register.writes).toEqual([first]);
    });
    const secondResult = executor.execute(second, () => log.push('second recorded'));
    const plainTask = queue.run({ basketId: first.basketId, generation: first.generation }, () =>
      log.push('next task'),
    );
    await Promise.all([firstResult, secondResult, plainTask]);
    expect(log).toEqual(['recorded applied', 'second recorded', 'next task']);
  });

  it('[T09] when it throws, the record stays, execute rejects, repeats get the record and the queue goes on', async () => {
    const port = new HeldPort();
    const { s, executor } = rig(port);
    const command = s.scan(TEA);
    const next = s.scan(COFFEE);
    const failure = new Error('reconciliation failed');
    const first = probe(
      executor.execute(command, () => {
        throw failure;
      }),
    );
    const repeat = probe(executor.execute(command));
    const later = probe(executor.execute(next));
    await flush();
    port.settle(command.commandId, { outcome: 'applied', revision: 2 });
    await flush();

    expect(first).toMatchObject({ status: 'rejected', error: failure });
    expect(repeat).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 2 },
    });
    expect(executor.recorded(command.commandId)).toEqual({ outcome: 'applied', revision: 2 });
    expect(await executor.execute(command)).toEqual({ outcome: 'applied', revision: 2 });
    expect(port.writesFor(command.commandId)).toBe(1);

    expect(port.writes).toEqual([command, next]);
    port.settle(next.commandId, { outcome: 'applied', revision: 3 });
    await flush();
    expect(later).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 3 },
    });
  });
});

describe('a ledger that fails', () => {
  it('[T08] if recording throws, execute and its repeats reject and the command is never written again', async () => {
    const broken: CommandLedger = {
      get: () => null,
      record: () => {
        throw new Error('the ledger is full');
      },
    };
    const port = countingPort(() => Promise.resolve({ outcome: 'applied', revision: 2 }));
    const { s, executor } = rig(port, scene(), broken);
    const command = s.scan(TEA);
    const first = probe(executor.execute(command));
    const repeat = probe(executor.execute(command));
    await flush();
    expect(first.status).toBe('rejected');
    expect(repeat.status).toBe('rejected');
    await expect(executor.execute(command)).rejects.toThrow('the ledger is full');
    expect(port.calls).toBe(1);
  });
});

describe('approval and withdrawal, then the write', () => {
  it('[T09] the approval that wins the queue sends one command, which takes coffee to one once', async () => {
    const { s, executor, queue, register } = sampleRig();
    const basket = register.basket;
    const queued = queuedCoffeeRequest(basket, s.ctx);
    const scope = { basketId: basket.id, generation: basket.generation };
    const version = queued.book.open?.request.version ?? -1;
    let book = queued.book;
    const step = (action: RequestAction) =>
      queue.run(scope, () => {
        const result = reduceRequests(book, action, s.ctx);
        book = result.state;
        return result;
      });

    const [approved, withdrawn] = await Promise.all([
      step({
        type: 'approve',
        requestId: queued.requestId,
        expectedVersion: version,
        line: queued.line,
      }),
      step({ type: 'withdraw', requestId: queued.requestId, expectedVersion: version }),
    ]);
    expect(approved.outcome).toBe('applied');
    expect(withdrawn).toMatchObject({ outcome: 'rejected', reason: 'staleVersion' });

    // The command runs after the step's task, never awaited from inside it.
    const commands = commandsOf(approved);
    expect(commands).toHaveLength(1);
    const results = await Promise.all(commands.map((command) => executor.execute(command)));
    expect(results).toEqual([{ outcome: 'applied', revision: basket.revision + 1 }]);
    for (const command of commands) await executor.execute(command);
    expect(register.writes).toEqual(commands);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
  });
});
