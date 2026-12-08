import { describe, expect, it } from 'vitest';
import { classifyRejection, type CommandRejection } from '../commands/index.js';
import { COFFEE, START_MS, TEA, line, scene } from '../commands/test-support.js';
import { createExecutor, createLedger, createSerialQueue } from '../executor/index.js';
import { MemoryRegister, flush, probe } from '../executor/test-support.js';
import { createFakeScheduler, createFaultyRegister, type Fault } from './index.js';

/** A register over a fresh sample basket, the fault-injecting register around it, an executor. */
function rig() {
  const s = scene();
  const register = new MemoryRegister(s.sample());
  const scheduler = createFakeScheduler(START_MS);
  const faulty = createFaultyRegister({ inner: register, scheduler });
  const executor = createExecutor({
    port: faulty,
    queue: createSerialQueue(),
    ledger: createLedger(),
  });
  return { s, register, scheduler, faulty, executor };
}

describe('fault-injecting register', () => {
  it('[T08] with no fault every write is forwarded unchanged and its result passed back', async () => {
    const { s, register, faulty, executor } = rig();
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    expect(await executor.execute(command)).toEqual({ outcome: 'applied', revision: 2 });
    // The executor writes its own copy of the command; the copy arrives with every field intact.
    expect(register.writes).toHaveLength(1);
    expect(register.writes[0]).toEqual(command);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    expect(faulty.received).toEqual([command]);
    expect(faulty.writesFor(command.commandId)).toBe(1);

    // Sent straight to it, the very object it receives is the one it forwards.
    const direct = s.scan(TEA);
    expect(await faulty.write(direct)).toEqual({ outcome: 'applied', revision: 3 });
    expect(register.writes).toHaveLength(2);
    expect(register.writes[1]).toBe(direct);
  });

  it('[T08] a delayed write waits on the injected scheduler, then forwards; it settles only when fake time moves', async () => {
    const { s, register, scheduler, faulty, executor } = rig();
    faulty.setFault({ kind: 'delay', delayMs: 3_000 });
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    const result = probe(executor.execute(command));
    await flush();
    expect(result.status).toBe('pending');
    expect(register.writes).toEqual([]);
    expect(scheduler.pendingCount()).toBe(1);
    expect(faulty.writesFor(command.commandId)).toBe(1);

    await scheduler.advanceByAsync(2_999);
    expect(result.status).toBe('pending');
    expect(line(register.basket, COFFEE).quantity).toBe(2);

    await scheduler.advanceByAsync(1);
    expect(result).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 2 },
    });
    expect(register.writes).toEqual([command]);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
  });

  it('[T08] while a write is delayed, the next write of the basket waits its turn and is not sent', async () => {
    const { s, register, scheduler, faulty, executor } = rig();
    faulty.setFault({ kind: 'delay', delayMs: 10_000 });
    const slow = s.setQuantity(line(register.basket, COFFEE), 1);
    const next = s.scan(TEA);
    const slowResult = probe(executor.execute(slow));
    const nextResult = probe(executor.execute(next));
    await scheduler.advanceByAsync(9_999);
    expect(faulty.received).toEqual([slow]);
    expect([slowResult.status, nextResult.status]).toEqual(['pending', 'pending']);

    await scheduler.advanceByAsync(1);
    expect(slowResult.status).toBe('fulfilled');
    expect(faulty.received).toEqual([slow, next]);
    await scheduler.advanceByAsync(10_000);
    expect(nextResult).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } });
    expect(register.writes).toEqual([slow, next]);
  });

  it('[T08] a rejected write never reaches the register and is recorded with the given reason', async () => {
    const reasons: CommandRejection[] = [
      'basketClosed',
      'quantityOutOfRange',
      'offerNotApplicable',
      'amountUnsafe',
      'lineChanged',
    ];
    for (const rejection of reasons) {
      const { s, register, faulty, executor } = rig();
      faulty.setFault({ kind: 'reject', rejection });
      const before = register.basket;
      const command = s.setQuantity(line(before, COFFEE), 1);
      expect(await executor.execute(command)).toEqual({ outcome: 'rejected', rejection });
      expect(executor.recorded(command.commandId)).toEqual({ outcome: 'rejected', rejection });
      expect(register.writes).toEqual([]);
      expect(register.basket).toBe(before);
      expect(faulty.writesFor(command.commandId)).toBe(1);
    }
    // What an approved request then records: a failed reason, or the line having changed.
    expect(reasons.map(classifyRejection)).toEqual([
      'basketClosed',
      'quantityOutOfRange',
      'offerNotApplicable',
      'registerRejected',
      'lineChanged',
    ]);
  });

  it('[T08] applied but unconfirmed: the register applies the write, the result is unknown, and no second write is sent', async () => {
    const { s, register, faulty, executor } = rig();
    faulty.setFault({ kind: 'appliedUnconfirmed' });
    const command = s.setQuantity(line(register.basket, COFFEE), 1);
    expect(await executor.execute(command)).toEqual({ outcome: 'unknown' });
    expect(line(register.basket, COFFEE).quantity).toBe(1);
    expect(register.basket.revision).toBe(2);

    faulty.setFault({ kind: 'none' });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await executor.execute(command)).toEqual({ outcome: 'unknown' });
    }
    expect(executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(faulty.writesFor(command.commandId)).toBe(1);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(line(register.basket, COFFEE).quantity).toBe(1);
  });

  it('[T08] applied but unconfirmed reports unknown even when the inner write fails', async () => {
    const scheduler = createFakeScheduler(START_MS);
    const s = scene();
    const failing = {
      calls: 0,
      write(): Promise<never> {
        this.calls += 1;
        return Promise.reject(new Error('the register dropped the connection'));
      },
    };
    const faulty = createFaultyRegister({ inner: failing, scheduler });
    faulty.setFault({ kind: 'appliedUnconfirmed' });
    expect(await faulty.write(s.scan(TEA))).toEqual({ outcome: 'unknown' });
    expect(failing.calls).toBe(1);
  });

  it('[T08] every write is counted whatever its fault, and the executor lets each command ID through once', async () => {
    const { s, register, scheduler, faulty, executor } = rig();
    const coffee = line(register.basket, COFFEE);
    const plain = s.scan(TEA);
    const slow = s.scan(TEA);
    const refused = s.scan(TEA);
    const unconfirmed = s.setQuantity(coffee, 1);
    const faults: Fault[] = [
      { kind: 'none' },
      { kind: 'delay', delayMs: 500 },
      { kind: 'reject', rejection: 'basketClosed' },
      { kind: 'appliedUnconfirmed' },
    ];
    const commands = [plain, slow, refused, unconfirmed];
    for (const [index, command] of commands.entries()) {
      faulty.setFault(faults[index] ?? { kind: 'none' });
      const first = executor.execute(command);
      const repeat = executor.execute(command);
      await scheduler.advanceByAsync(500);
      expect(await repeat).toBe(await first);
      expect(await executor.execute(command)).toBe(await first);
    }
    expect(faulty.received).toEqual(commands);
    for (const command of commands) expect(faulty.writesFor(command.commandId)).toBe(1);
    expect(register.writes).toEqual([plain, slow, unconfirmed]);

    // Writes sent straight to it, not through the executor, are each counted.
    faulty.setFault({ kind: 'reject', rejection: 'lineChanged' });
    await faulty.write(plain);
    await faulty.write(plain);
    expect(faulty.writesFor(plain.commandId)).toBe(3);
    expect(faulty.received).toHaveLength(6);
  });

  it('[T08] setFault changes only later writes: a delayed write already waiting still forwards', async () => {
    const { s, register, scheduler, faulty } = rig();
    faulty.setFault({ kind: 'delay', delayMs: 1_000 });
    const waiting = s.setQuantity(line(register.basket, COFFEE), 1);
    const waitingResult = probe(faulty.write(waiting));
    await flush();

    faulty.setFault({ kind: 'reject', rejection: 'basketClosed' });
    const later = s.scan(TEA);
    expect(await faulty.write(later)).toEqual({ outcome: 'rejected', rejection: 'basketClosed' });
    expect(waitingResult.status).toBe('pending');

    await scheduler.advanceByAsync(1_000);
    expect(waitingResult).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } });
    expect(register.writes).toEqual([waiting]);
  });

  it('[T08] setFault refuses an invalid delay, kind or rejection, and the previous fault stays', async () => {
    const { s, register, faulty } = rig();
    faulty.setFault({ kind: 'reject', rejection: 'basketClosed' });
    for (const delayMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => faulty.setFault({ kind: 'delay', delayMs })).toThrow(RangeError);
    }
    expect(() => faulty.setFault({ kind: 'explode' } as unknown as Fault)).toThrow(TypeError);
    for (const rejection of ['registerRejected', 'notReady', '', 7]) {
      const fault = { kind: 'reject', rejection } as unknown as Fault;
      expect(() => faulty.setFault(fault)).toThrow(TypeError);
    }
    expect(await faulty.write(s.scan(TEA))).toEqual({
      outcome: 'rejected',
      rejection: 'basketClosed',
    });
    expect(register.writes).toEqual([]);
  });

  it('[T08] a fault is copied when set: changing the object afterwards changes nothing', async () => {
    const { s, register, scheduler, faulty } = rig();
    const fault = { kind: 'delay' as const, delayMs: 10 };
    faulty.setFault(fault);
    fault.delayMs = 60_000;
    const result = probe(faulty.write(s.scan(TEA)));
    await scheduler.advanceByAsync(10);
    expect(result).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } });
    expect(register.writes).toHaveLength(1);
  });

  it('[T08] the list of received writes is a frozen copy', async () => {
    const { s, faulty } = rig();
    await faulty.write(s.scan(TEA));
    const seen = faulty.received;
    expect(Object.isFrozen(seen)).toBe(true);
    await faulty.write(s.scan(COFFEE));
    expect(seen).toHaveLength(1);
    expect(faulty.received).toHaveLength(2);
  });
});
