/*
 * Approval racing withdrawal, written from the race rules: all writes for a basket run one at a
 * time, scoped by basket ID and generation; withdrawal and approval enter the same queue and only
 * the first to be processed succeeds; there is no implicit rollback. Each contender reads the
 * request book when its task starts and holds its task open across awaits, so a queue that let two
 * tasks of one scope overlap would let both succeed.
 */
import { BasketIdSchema, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { Step } from '../../../src/effects.js';
import type { QueueScope, SerialQueue } from '../../../src/executor/api.js';
import { createSerialQueue } from '../../../src/executor/index.js';
import { createSeededRandom } from '../../../src/kernel/index.js';
import type { RequestAction, RequestBook, RequestRefusal } from '../../../src/requests/api.js';
import { findRequest, reduceRequests } from '../../../src/requests/index.js';
import {
  COFFEE,
  RegisterBench,
  commandsIn,
  effectsOf,
  executorFor,
  gate,
  must,
  openRequest,
  settle,
  track,
  type ExecutorKit,
} from './command-harness.js';

type RequestStep = Step<RequestBook, RequestRefusal>;
type Contender = 'approve' | 'withdraw';

interface RaceResult {
  readonly bench: RegisterBench;
  readonly kit: ExecutorKit;
  readonly winner: RequestStep;
  readonly loser: RequestStep;
  readonly book: RequestBook;
  readonly trace: readonly string[];
  /** What had happened while the first task was held open. */
  readonly whileHeld: readonly string[];
  readonly mostAtOnce: number;
  readonly requestId: RequestId;
}

/**
 * Sends "coffee from two to one", lets it be delivered, then queues the two contenders in the
 * given order, both made against the version the cashier and the shopper saw. The first task is
 * held open while the rest of the queue settles, and the trace at that point is kept.
 */
async function race(
  first: Contender,
  second: Contender,
  queueOf: (kit: ExecutorKit) => SerialQueue = (kit) => kit.queue,
): Promise<RaceResult> {
  const bench = new RegisterBench();
  const kit = executorFor(bench);
  const queue = queueOf(kit);
  const opened = openRequest(bench, COFFEE, { kind: 'setQuantity', quantity: 1 });
  const { requestId, version } = opened.request;
  const actions: Record<Contender, RequestAction> = {
    approve: { type: 'approve', requestId, expectedVersion: version, line: opened.line },
    withdraw: { type: 'withdraw', requestId, expectedVersion: version },
  };

  let book = opened.book;
  const trace: string[] = [];
  let running = 0;
  let mostAtOnce = 0;
  const hold = gate();

  const contender =
    (name: Contender, wait: Promise<void> | null) => async (): Promise<RequestStep> => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      trace.push(`${name} started`);
      const found = book;
      if (wait !== null) await wait;
      await settle(5);
      const step = reduceRequests(found, actions[name], bench.ctx());
      book = step.state;
      bench.recorder.recordEffects(effectsOf(step));
      trace.push(`${name} finished`);
      running -= 1;
      return step;
    };

  const firstRun = queue.run(bench.scope(), contender(first, hold.opened));
  const secondRun = queue.run(bench.scope(), contender(second, null));
  await settle();
  const whileHeld = [...trace];
  hold.open();
  const [winner, loser] = await Promise.all([firstRun, secondRun]);
  return { bench, kit, winner, loser, book, trace, whileHeld, mostAtOnce, requestId };
}

/** A queue that starts every task at once: what the race rules forbid. */
const overlapping: SerialQueue = {
  run<T>(_scope: QueueScope, task: () => T | Promise<T>): Promise<T> {
    return Promise.resolve().then(task);
  },
};

describe('[T09] approval racing withdrawal in one serial queue', () => {
  test('[T09] approval queued first: the approval succeeds, the withdrawal is refused, and exactly one write reaches the register', async () => {
    const { bench, kit, winner, loser, book, trace, whileHeld, mostAtOnce, requestId } = await race(
      'approve',
      'withdraw',
    );

    expect(whileHeld, 'the withdrawal waits while the approval is running').toEqual([
      'approve started',
    ]);
    expect(trace).toEqual([
      'approve started',
      'approve finished',
      'withdraw started',
      'withdraw finished',
    ]);
    expect(mostAtOnce).toBe(1);
    expect(winner.outcome).toBe('applied');
    expect(loser.outcome).toBe('rejected');
    expect(loser.state).toEqual(winner.state);
    expect(effectsOf(loser)).toEqual([]);
    expect(must(findRequest(book, requestId), 'the request').request.status).toBe(
      'APPROVED_PENDING',
    );

    // The approval's one command runs after the reducer step, never inside it.
    const commands = commandsIn(effectsOf(winner));
    expect(commands).toHaveLength(1);
    const command = must(commands[0], 'the approved command');
    expect(await kit.executor.execute(command)).toEqual({
      outcome: 'applied',
      revision: bench.basket.revision,
    });
    expect(kit.faulty.writesFor(command.commandId)).toBe(1);
    expect(bench.register.writes).toEqual([command]);
    expect(bench.line(COFFEE).quantity).toBe(1);
  });

  test('[T09] withdrawal queued first: the withdrawal succeeds, the approval is refused, and no write reaches the register', async () => {
    const { bench, winner, loser, book, trace, whileHeld, mostAtOnce, requestId } = await race(
      'withdraw',
      'approve',
    );

    expect(whileHeld, 'the approval waits while the withdrawal is running').toEqual([
      'withdraw started',
    ]);
    expect(trace).toEqual([
      'withdraw started',
      'withdraw finished',
      'approve started',
      'approve finished',
    ]);
    expect(mostAtOnce).toBe(1);
    expect(winner.outcome).toBe('applied');
    expect(loser.outcome).toBe('rejected');
    expect(loser.state).toEqual(winner.state);
    expect(effectsOf(loser)).toEqual([]);
    expect(commandsIn(effectsOf(winner))).toEqual([]);
    expect(must(findRequest(book, requestId), 'the request').request).toMatchObject({
      status: 'WITHDRAWN',
      commandId: null,
    });
    expect(bench.register.writes).toEqual([]);
    expect(bench.line(COFFEE).quantity).toBe(2);
  });

  test('[T09] the race is reproduced deterministically: if the two tasks could overlap, both would succeed', async () => {
    const { winner, loser, whileHeld, mostAtOnce } = await race(
      'approve',
      'withdraw',
      () => overlapping,
    );

    expect(whileHeld).toEqual(['approve started', 'withdraw started', 'withdraw finished']);
    expect(mostAtOnce).toBe(2);
    expect(winner.outcome).toBe('applied');
    expect(loser.outcome).toBe('applied');
  });
});

describe('[T09] the serial queue', () => {
  const scopeOf = (basket: string, generation: number): QueueScope => ({
    basketId: BasketIdSchema.parse(basket),
    generation,
  });

  test('[T09] tasks of one scope run one at a time, in the order run was called', async () => {
    const queue = createSerialQueue();
    const scope = scopeOf('basket-queue', 1);
    const random = createSeededRandom(5);
    const trace: string[] = [];
    let running = 0;
    let mostAtOnce = 0;

    const runs = Array.from({ length: 8 }, (_, index) => {
      const turns = random.nextInt(12);
      if (index % 3 === 2) {
        // A task that returns at once still waits for the tasks before it.
        return queue.run(scope, () => {
          running += 1;
          mostAtOnce = Math.max(mostAtOnce, running);
          trace.push(`start ${String(index)}`, `end ${String(index)}`);
          running -= 1;
          return index;
        });
      }
      return queue.run(scope, async () => {
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        trace.push(`start ${String(index)}`);
        await settle(turns);
        trace.push(`end ${String(index)}`);
        running -= 1;
        return index;
      });
    });

    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(mostAtOnce).toBe(1);
    expect(trace).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].flatMap((index) => [
        `start ${String(index)}`,
        `end ${String(index)}`,
      ]),
    );
  });

  test('[T09] tasks of another basket or another generation do not wait for a running task', async () => {
    const queue = createSerialQueue();
    const hold = gate();
    const blocked = track(
      queue.run(scopeOf('basket-queue', 1), async () => {
        await hold.opened;
        return 'first';
      }),
    );
    const otherBasket = track(queue.run(scopeOf('basket-other', 1), () => 'other basket'));
    const nextGeneration = track(queue.run(scopeOf('basket-queue', 2), () => 'next generation'));
    const sameScope = track(queue.run(scopeOf('basket-queue', 1), () => 'same scope'));

    await settle();
    expect(otherBasket.isSettled()).toBe(true);
    expect(nextGeneration.isSettled()).toBe(true);
    expect(blocked.isSettled()).toBe(false);
    expect(sameScope.isSettled()).toBe(false);

    hold.open();
    expect(await Promise.all([blocked.promise, sameScope.promise])).toEqual([
      'first',
      'same scope',
    ]);
    expect(await otherBasket.promise).toBe('other basket');
    expect(await nextGeneration.promise).toBe('next generation');
  });

  test('[T09] a task that throws or rejects fails only its own run, and the queue goes on', async () => {
    const queue = createSerialQueue();
    const scope = scopeOf('basket-queue', 1);

    const results = await Promise.allSettled([
      queue.run(scope, () => {
        throw new Error('task threw');
      }),
      queue.run(scope, () => Promise.reject(new Error('task rejected'))),
      queue.run(scope, () => 'next'),
    ]);

    expect(results[0]).toMatchObject({ status: 'rejected', reason: { message: 'task threw' } });
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { message: 'task rejected' } });
    expect(results[2]).toEqual({ status: 'fulfilled', value: 'next' });
  });
});
