/**
 * The addition of an item through the command executor: a repeat of its command ID is answered from
 * the ledger and never reaches the register, so one approval can add the item at most once.
 */
import { describe, expect, it } from 'vitest';
import { activeLineFor } from '../basket/index.js';
import { classifyRejection, type RegisterCommand } from '../commands/index.js';
import { COFFEE, FILTER_COFFEE, TEA, line, scene, snapshotOf } from '../commands/test-support.js';
import { createExecutor, createLedger, createSerialQueue, type LedgerRecord } from './index.js';
import { HeldPort, MemoryRegister, flush, probe } from './test-support.js';

/** A register over a fresh sample basket, with an executor in front of it. */
function sampleRig(seed = 1) {
  const s = scene({ seed });
  const register = new MemoryRegister(s.sample());
  const ledger = createLedger();
  const executor = createExecutor({ port: register, queue: createSerialQueue(), ledger });
  return { s, register, ledger, executor };
}

/** How many active lines of the item the basket shows. */
function activeLines(register: MemoryRegister, sku: string): number {
  return register.basket.lines.filter((each) => each.sku === sku && each.quantity > 0).length;
}

describe('an addition through the executor', () => {
  it('[T08] [T09] is written once and recorded as applied with the revision it produced', async () => {
    const { s, executor, register, ledger } = sampleRig();
    const before = register.basket;
    const command = s.addItem(FILTER_COFFEE, 2);
    const result = await executor.execute(command);
    expect(result).toEqual({ outcome: 'applied', revision: before.revision + 1 });
    expect(line(register.basket, FILTER_COFFEE)).toMatchObject({ version: 1, quantity: 2 });
    expect(register.writes).toEqual([command]);
    expect(ledger.get(command.commandId)).toBe(result);
  });

  it('[T09] repeated with the same command ID it changes nothing: the first result comes back, the register sees one write and the item has one line', async () => {
    const { s, executor, register } = sampleRig();
    const command = s.addItem(FILTER_COFFEE, 2);
    const hooks: LedgerRecord[] = [];
    const first = await executor.execute(command, (record) => hooks.push(record));
    const after = snapshotOf(register.basket);

    const burst = await Promise.all(Array.from({ length: 5 }, () => executor.execute(command)));
    const later = await executor.execute(command, (record) => hooks.push(record));
    for (const result of [...burst, later]) expect(result).toBe(first);
    expect(hooks).toEqual([first]);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(snapshotOf(register.basket)).toBe(after);
    expect(activeLines(register, FILTER_COFFEE)).toBe(1);
    expect(line(register.basket, FILTER_COFFEE).quantity).toBe(2);
  });

  it('[T09] a repeat after the line was removed again does not add the item a second time', async () => {
    const { s, executor, register } = sampleRig();
    const command = s.addItem(FILTER_COFFEE, 2);
    const first = await executor.execute(command);
    const created = line(register.basket, FILTER_COFFEE);
    // The cashier removes the line. Sent to the register again, the command would now apply.
    await executor.execute(s.setQuantity(created, 0));
    expect(activeLineFor(register.basket, FILTER_COFFEE)).toBeNull();
    const removed = snapshotOf(register.basket);

    expect(await executor.execute(command)).toBe(first);
    expect(await executor.execute({ ...command })).toBe(first);
    expect(register.writesFor(command.commandId)).toBe(1);
    expect(snapshotOf(register.basket)).toBe(removed);
    expect(activeLines(register, FILTER_COFFEE)).toBe(0);
    expect(register.basket.lines.filter((each) => each.sku === FILTER_COFFEE)).toHaveLength(1);
  });

  it('[T09] a repeat is matched by command ID alone: another quantity or item under the same ID is never written', async () => {
    const { s, executor, register } = sampleRig();
    const command = s.addItem(FILTER_COFFEE, 2);
    const more: RegisterCommand = { ...command, absoluteQuantity: 9 };
    const other: RegisterCommand = { ...command, sku: 'BRD' };
    const results = await Promise.all([
      executor.execute(command),
      executor.execute(more),
      executor.execute(other),
    ]);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    expect(register.writes).toEqual([command]);
    expect(line(register.basket, FILTER_COFFEE).quantity).toBe(2);
  });

  it('[T09] a concurrent repeat shares the pending result, and the port sees one write', async () => {
    const port = new HeldPort();
    const s = scene();
    const executor = createExecutor({ port, queue: createSerialQueue(), ledger: createLedger() });
    const command = s.addItem(FILTER_COFFEE, 1);
    const first = probe(executor.execute(command));
    const second = probe(executor.execute(command));
    await flush();
    expect(port.writes).toEqual([command]);
    expect([first.status, second.status]).toEqual(['pending', 'pending']);

    port.settle(command.commandId, { outcome: 'applied', revision: 2 });
    await flush();
    expect(first).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 2 },
    });
    expect(second.value).toBe(first.value);
    expect(port.writesFor(command.commandId)).toBe(1);
  });

  it('[T09] a double click as two command IDs applies once: the second is rejected as itemOnBill, which reads as the line having changed', async () => {
    const { s, executor, register } = sampleRig();
    const first = s.addItem(FILTER_COFFEE, 2);
    const second = s.addItem(FILTER_COFFEE, 2);
    const results = await Promise.all([executor.execute(first), executor.execute(second)]);
    expect(results).toEqual([
      { outcome: 'applied', revision: 2 },
      { outcome: 'rejected', rejection: 'itemOnBill' },
    ]);
    expect(classifyRejection('itemOnBill')).toBe('lineChanged');
    expect(activeLines(register, FILTER_COFFEE)).toBe(1);
    expect(line(register.basket, FILTER_COFFEE).quantity).toBe(2);
    expect(register.basket.totalPaise).toBe(114_000 + 52_000);
  });

  it('[T09] an addition of an item that is on the bill is recorded as rejected and leaves the basket as it was', async () => {
    const { s, executor, register } = sampleRig();
    const before = snapshotOf(register.basket);
    for (const sku of [COFFEE, TEA]) {
      const command = s.addItem(sku, 1);
      const rejection = await executor.execute(command);
      expect(rejection).toEqual({ outcome: 'rejected', rejection: 'itemOnBill' });
      expect(await executor.execute(command)).toBe(rejection);
      expect(register.writesFor(command.commandId)).toBe(1);
    }
    expect(snapshotOf(register.basket)).toBe(before);
  });
});
