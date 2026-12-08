/*
 * Double application, written from the serial executor and ledger rules: each approved action has
 * one immutable command ID; a repeated command ID returns the recorded or pending result and the
 * register receives at most one write for it; duplicate taps, reloads, retries and redelivery never
 * apply a second change. The register is reached through the fault-injecting register, which
 * counts every write by command ID.
 */
import { BasketIdSchema, RequestIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { closeBasket, createBasket } from '../../../src/basket/index.js';
import { classifyRejection } from '../../../src/commands/index.js';
import type { LedgerRecord } from '../../../src/executor/api.js';
import { createLedger } from '../../../src/executor/index.js';
import {
  BREAD,
  COFFEE,
  LANE,
  RegisterBench,
  TEA,
  deepCopy,
  executorFor,
  settle,
  track,
  unwrap,
} from './command-harness.js';

const REQUEST = RequestIdSchema.parse('req-coffee');

describe('[T09] a repeated command ID', () => {
  test('[T09] the same command ID executed twice reaches the register once and the second call returns the first result', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
    expect(kit.executor.recorded(command.commandId)).toBeNull();

    const first = await kit.executor.execute(command);
    const second = await kit.executor.execute(command);

    expect(first).toEqual({ outcome: 'applied', revision: bench.basket.revision });
    expect(second).toEqual(first);
    expect(kit.executor.recorded(command.commandId)).toEqual(first);
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writesFor(command.commandId)).toBe(1);
    expect(bench.line(COFFEE).quantity).toBe(1);
    expect(bench.basket.totalPaise).toBe(90_000);
  });

  test('[T09] a second click while the first write is still in flight gets the same pending result and sends no second write', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'delay', delayMs: 1_000 });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const first = track(kit.executor.execute(command));
    const second = track(kit.executor.execute(command));
    await settle();
    expect(first.isSettled()).toBe(false);
    expect(second.isSettled()).toBe(false);
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);

    await bench.scheduler.advanceByAsync(1_000);
    const [a, b] = await Promise.all([first.promise, second.promise]);

    expect(a).toEqual({ outcome: 'applied', revision: bench.basket.revision });
    expect(b).toEqual(a);
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writesFor(command.commandId)).toBe(1);
    expect(bench.line(COFFEE).quantity).toBe(1);
  });

  test('[T09] a click and a redelivery as two command IDs bound to the same line version leave coffee at one, not zero', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const coffee = bench.line(COFFEE);
    const click = bench.setQuantity(coffee, 1, { requestId: REQUEST });
    const redelivery = bench.setQuantity(coffee, 1, { requestId: REQUEST });
    expect(redelivery.commandId).not.toBe(click.commandId);

    const [clicked, redelivered] = await Promise.all([
      kit.executor.execute(click),
      kit.executor.execute(redelivery),
    ]);

    expect(clicked).toEqual({ outcome: 'applied', revision: bench.basket.revision });
    expect(redelivered).toEqual({ outcome: 'rejected', rejection: 'lineChanged' });
    expect(bench.line(COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 1 });
    expect(bench.basket.totalPaise).toBe(90_000);
    expect(kit.faulty.writesFor(click.commandId)).toBe(1);
    expect(kit.faulty.writesFor(redelivery.commandId)).toBe(1);
  });

  test('[T09] two removals of bread as two command IDs remove it once', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const bread = bench.line(BREAD);

    const results = await Promise.all([
      kit.executor.execute(bench.setQuantity(bread, 0, { requestId: REQUEST })),
      kit.executor.execute(bench.setQuantity(bread, 0, { requestId: REQUEST })),
    ]);

    expect(results.map((result) => result.outcome)).toEqual(['applied', 'rejected']);
    expect(bench.lineById(bread.lineId).quantity).toBe(0);
    expect(bench.basket.totalPaise).toBe(104_000);
  });

  test('[T09] a repeated command ID after a rejection returns the rejection and writes nothing', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const coffee = bench.line(COFFEE);
    await kit.executor.execute(bench.setQuantity(coffee, 3));
    const stale = bench.setQuantity(coffee, 1, { requestId: REQUEST });

    const first = await kit.executor.execute(stale);
    const again = await kit.executor.execute(stale);

    expect(first).toEqual({ outcome: 'rejected', rejection: 'lineChanged' });
    expect(again).toEqual(first);
    expect(kit.faulty.writesFor(stale.commandId)).toBe(1);
    expect(bench.line(COFFEE).quantity).toBe(3);
  });
});

describe('[T09] the command ledger', () => {
  test('[T09] the ledger keeps the first record for a command ID and never overwrites it', () => {
    const bench = new RegisterBench();
    const ledger = createLedger();
    const commandId = bench.ids.commandId();
    const unknown: LedgerRecord = { outcome: 'unknown' };
    const applied: LedgerRecord = { outcome: 'applied', revision: 7 };

    expect(ledger.get(commandId)).toBeNull();
    expect(ledger.record(commandId, unknown)).toEqual(unknown);
    expect(ledger.record(commandId, applied)).toEqual(unknown);
    expect(ledger.get(commandId)).toEqual(unknown);
    expect(ledger.get(bench.ids.commandId())).toBeNull();
  });
});

describe('[T09] reconciling against the basket a write left', () => {
  test('[T09] onRecorded runs once, before any later task of the scope, and not for a repeated command ID', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
    const start = bench.basket.revision;
    const order: string[] = [];
    const seen: { result: LedgerRecord; teaQuantity: number; revision: number }[] = [];

    const executed = kit.executor.execute(command, (result) => {
      order.push('recorded');
      seen.push({
        result,
        teaQuantity: bench.line(TEA).quantity,
        revision: bench.basket.revision,
      });
    });
    const later = kit.queue.run(bench.scope(), () => {
      order.push('later task');
    });
    const scan = kit.executor.execute(bench.scan(TEA));
    const [result] = await Promise.all([executed, later, scan]);

    // One change on a scanning basket is one event, so one revision; the tea scan is the next.
    expect(result).toEqual({ outcome: 'applied', revision: start + 1 });
    expect(order).toEqual(['recorded', 'later task']);
    expect(seen).toEqual([{ result, teaQuantity: 1, revision: start + 1 }]);
    expect(bench.basket.revision).toBe(start + 2);
    expect(bench.line(TEA).quantity).toBe(2);

    let repeatedCallbacks = 0;
    expect(
      await kit.executor.execute(command, () => {
        repeatedCallbacks += 1;
      }),
    ).toEqual(result);
    expect(repeatedCallbacks).toBe(0);
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
  });

  test('[T08] when onRecorded throws, the result stays recorded, the call rejects and a repeat writes nothing', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    await expect(
      kit.executor.execute(command, () => {
        throw new Error('reconciliation failed');
      }),
    ).rejects.toThrow('reconciliation failed');

    const recorded = kit.executor.recorded(command.commandId);
    expect(recorded).toEqual({ outcome: 'applied', revision: bench.basket.revision });
    expect(await kit.executor.execute(command)).toEqual(recorded);
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.line(COFFEE).quantity).toBe(1);
    // The queue goes on.
    expect(await kit.queue.run(bench.scope(), () => 'next')).toBe('next');
  });
});

describe('[T14] a late write of a reset generation', () => {
  test('[T14] a write approved before Reset is refused with staleGeneration and leaves the new generation untouched', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench);
    const late = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const closed = unwrap(closeBasket(bench.basket, 'laneReset'), 'Reset closing the basket');
    bench.recorder.record(closed.events);
    const next = createBasket({
      id: BasketIdSchema.parse('basket-next'),
      generation: bench.basket.generation + 1,
      mode: 'staffed',
      lane: LANE,
    });
    bench.recorder.record(next.events);
    bench.register.adopt(next.basket);
    bench.applied(bench.loadSample(), 'Load sample on the new generation');
    const before = deepCopy(bench.basket);

    const result = await kit.executor.execute(late);

    expect(result).toEqual({ outcome: 'rejected', rejection: 'staleGeneration' });
    expect(classifyRejection('staleGeneration')).toBe('basketClosed');
    expect(bench.basket).toEqual(before);
    expect(bench.line(COFFEE).quantity).toBe(2);
  });
});
