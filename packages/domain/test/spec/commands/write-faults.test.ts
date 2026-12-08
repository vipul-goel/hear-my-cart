/*
 * Write outcomes with the fault-injecting register, written from the write-outcome rules and the
 * executor and fault contracts: a delayed write is pending until the injected scheduler lets it
 * through; a forced rejection is recorded with its reason; a lost confirmation is recorded as
 * unknown, the register was changed once, and nothing is ever retried; a port that throws, rejects
 * or answers with no record is unknown too; the executor never times a write out, because the
 * deadline belongs to the request.
 */
import { RequestIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { CommandRejection, RegisterCommand } from '../../../src/commands/api.js';
import { classifyRejection } from '../../../src/commands/index.js';
import type { LedgerRecord, RegisterPort } from '../../../src/executor/api.js';
import { createExecutor, createLedger, createSerialQueue } from '../../../src/executor/index.js';
import {
  COFFEE,
  RegisterBench,
  TEA,
  deepCopy,
  executorFor,
  settle,
  track,
} from './command-harness.js';

const REQUEST = RequestIdSchema.parse('req-coffee');

describe('[T08] a delayed write', () => {
  test('[T08] a delayed write stays pending, with nothing recorded, until the scheduler advances', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'delay', delayMs: 3_000 });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const pending = track(kit.executor.execute(command));
    await settle();
    expect(pending.isSettled()).toBe(false);
    expect(kit.executor.recorded(command.commandId)).toBeNull();
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writes).toEqual([]);
    expect(bench.line(COFFEE).quantity).toBe(2);

    await bench.scheduler.advanceByAsync(2_999);
    expect(pending.isSettled()).toBe(false);
    expect(bench.register.writes).toEqual([]);

    await bench.scheduler.advanceByAsync(1);
    expect(pending.isSettled()).toBe(true);
    const result = await pending.promise;
    expect(result).toEqual({ outcome: 'applied', revision: bench.basket.revision });
    expect(kit.executor.recorded(command.commandId)).toEqual(result);
    expect(bench.register.writes).toEqual([command]);
    expect(bench.line(COFFEE).quantity).toBe(1);
  });

  test('[T08] a later write of the same basket waits behind the delayed one', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'delay', delayMs: 2_000 });
    const change = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
    const scan = bench.scan(TEA);

    const changed = track(kit.executor.execute(change));
    const scanned = track(kit.executor.execute(scan));
    await settle();
    expect(kit.faulty.received).toEqual([change]);
    expect(scanned.isSettled()).toBe(false);

    await bench.scheduler.advanceByAsync(2_000);
    expect(changed.isSettled()).toBe(true);
    expect(kit.faulty.received).toEqual([change, scan]);

    await bench.scheduler.advanceByAsync(2_000);
    expect(scanned.isSettled()).toBe(true);
    expect(bench.register.writes).toEqual([change, scan]);
  });

  test('[T08] the executor never times a write out: a write delayed past ten seconds is still pending, then applies once', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'delay', delayMs: 60_000 });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const pending = track(kit.executor.execute(command));
    for (const step of [10_000, 20_000, 29_999]) {
      await bench.scheduler.advanceByAsync(step);
      expect(pending.isSettled()).toBe(false);
      expect(kit.executor.recorded(command.commandId)).toBeNull();
    }
    expect(bench.line(COFFEE).quantity).toBe(2);

    await bench.scheduler.advanceByAsync(1);
    expect(await pending.promise).toEqual({
      outcome: 'applied',
      revision: bench.basket.revision,
    });
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writesFor(command.commandId)).toBe(1);
  });

  test('[T08] a fault set while a write is in flight does not change that write', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'delay', delayMs: 1_000 });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const pending = track(kit.executor.execute(command));
    await settle();
    kit.faulty.setFault({ kind: 'reject', rejection: 'basketClosed' });
    await bench.scheduler.advanceByAsync(1_000);

    expect(await pending.promise).toEqual({
      outcome: 'applied',
      revision: bench.basket.revision,
    });
    expect(bench.line(COFFEE).quantity).toBe(1);
  });
});

describe('[T08] a forced rejection', () => {
  test.each<CommandRejection>([
    'lineChanged',
    'basketClosed',
    'quantityOutOfRange',
    'offerNotApplicable',
  ])(
    '[T08] a forced %s rejection is recorded as rejected with that reason, and the register is not changed',
    async (rejection) => {
      const bench = new RegisterBench();
      const kit = executorFor(bench, { kind: 'reject', rejection });
      const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
      const before = deepCopy(bench.basket);

      const result = await kit.executor.execute(command);

      expect(result).toEqual({ outcome: 'rejected', rejection });
      expect(kit.executor.recorded(command.commandId)).toEqual(result);
      expect(kit.faulty.received).toEqual([command]);
      expect(bench.register.writes).toEqual([]);
      expect(bench.basket).toEqual(before);
      // Each of these four keeps its name when classified for an approved request.
      expect(classifyRejection(rejection)).toBe(rejection);

      // No retry: the same command ID returns the rejection and sends nothing.
      kit.faulty.setFault({ kind: 'none' });
      expect(await kit.executor.execute(command)).toEqual(result);
      expect(kit.faulty.writesFor(command.commandId)).toBe(1);
      expect(bench.basket).toEqual(before);
    },
  );
});

describe('[T08] a lost confirmation', () => {
  test('[T08] a lost confirmation leaves the register changed once, is recorded unknown, and a repeat sends no second write', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'appliedUnconfirmed' });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });

    const result = await kit.executor.execute(command);

    expect(result).toEqual({ outcome: 'unknown' });
    expect(kit.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(bench.register.writesFor(command.commandId)).toBe(1);
    expect(bench.line(COFFEE).quantity).toBe(1);
    expect(bench.basket.totalPaise).toBe(90_000);
    const changed = deepCopy(bench.basket);

    // The register answers again, and the click is repeated: the recorded result stands.
    kit.faulty.setFault({ kind: 'none' });
    expect(await kit.executor.execute(command)).toEqual({ outcome: 'unknown' });
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writesFor(command.commandId)).toBe(1);
    expect(kit.ledger.get(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(bench.basket).toEqual(changed);
  });

  test('[T08] a lost confirmation is never replaced by a later result for the same command ID', async () => {
    const bench = new RegisterBench();
    const kit = executorFor(bench, { kind: 'appliedUnconfirmed' });
    const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
    await kit.executor.execute(command);

    expect(
      kit.ledger.record(command.commandId, { outcome: 'applied', revision: bench.basket.revision }),
    ).toEqual({ outcome: 'unknown' });
    expect(kit.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
  });
});

interface BrokenPort {
  readonly port: string;
  readonly answer: () => Promise<LedgerRecord>;
}

const BROKEN_PORTS: readonly BrokenPort[] = [
  {
    port: 'throws',
    answer: () => {
      throw new Error('the port threw');
    },
  },
  { port: 'rejects', answer: () => Promise.reject(new Error('the port rejected')) },
  {
    port: 'answers with no record',
    answer: () => Promise.resolve({ outcome: 'maybe' } as unknown as LedgerRecord),
  },
];

describe('[T08] a port that cannot say what happened', () => {
  test.each(BROKEN_PORTS)(
    '[T08] a port that $port leaves the write unknown: recorded unknown, passed to onRecorded once, and never written again',
    async ({ answer }) => {
      const bench = new RegisterBench();
      const received: RegisterCommand[] = [];
      const port: RegisterPort = {
        write: (command) => {
          received.push(command);
          return answer();
        },
      };
      const executor = createExecutor({
        port,
        queue: createSerialQueue(),
        ledger: createLedger(),
      });
      const command = bench.setQuantity(bench.line(COFFEE), 1, { requestId: REQUEST });
      const seen: LedgerRecord[] = [];

      const result = await executor.execute(command, (recorded) => {
        seen.push(recorded);
      });

      expect(result).toEqual({ outcome: 'unknown' });
      expect(seen).toEqual([{ outcome: 'unknown' }]);
      expect(executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });

      expect(await executor.execute(command)).toEqual({ outcome: 'unknown' });
      expect(received).toEqual([command]);
      expect(seen).toHaveLength(1);
    },
  );
});
