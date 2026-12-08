import { BasketIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COFFEE, line, scene } from '../commands/test-support.js';
import { reduceRequests, type RequestAction, type RequestBook } from '../requests/index.js';
import { createSerialQueue, type QueueScope } from './index.js';
import { commandsOf, flush, probe, queuedCoffeeRequest, type RequestStep } from './test-support.js';

const BASKET_A = BasketIdSchema.parse('basket-a');
const BASKET_B = BasketIdSchema.parse('basket-b');
const A1: QueueScope = { basketId: BASKET_A, generation: 1 };
const A2: QueueScope = { basketId: BASKET_A, generation: 2 };
const B1: QueueScope = { basketId: BASKET_B, generation: 1 };

describe('serial queue', () => {
  it('[T09] tasks of one scope run one at a time, in call order, each after the previous settled', async () => {
    const queue = createSerialQueue();
    const log: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = queue.run(A1, async () => {
      log.push('start 1');
      await gate.promise;
      log.push('end 1');
      return 1;
    });
    const second = queue.run(A1, () => {
      log.push('run 2');
      return 2;
    });
    const third = queue.run(A1, async () => {
      log.push('start 3');
      await Promise.resolve();
      log.push('end 3');
      return 3;
    });
    await flush();
    expect(log).toEqual(['start 1']);
    gate.resolve();
    expect(await Promise.all([first, second, third])).toEqual([1, 2, 3]);
    expect(log).toEqual(['start 1', 'end 1', 'run 2', 'start 3', 'end 3']);
  });

  it('[T09] over a long chain, never more than one task of a scope runs at once', async () => {
    const queue = createSerialQueue();
    const count = 40;
    let running = 0;
    let most = 0;
    const finished: number[] = [];
    const runs = Array.from({ length: count }, (_, index) =>
      queue.run(A1, async () => {
        running += 1;
        most = Math.max(most, running);
        for (let turn = 0; turn < (index * 7) % 5; turn += 1) await Promise.resolve();
        finished.push(index);
        running -= 1;
        return index;
      }),
    );
    const inOrder = Array.from({ length: count }, (_, index) => index);
    expect(await Promise.all(runs)).toEqual(inOrder);
    expect(finished).toEqual(inOrder);
    expect(most).toBe(1);
  });

  it('[T09] a task never starts inside run, even when its scope is idle', async () => {
    const queue = createSerialQueue();
    let started = false;
    const result = queue.run(A1, () => {
      started = true;
      return 'done';
    });
    expect(started).toBe(false);
    expect(await result).toBe('done');
    expect(started).toBe(true);
  });

  it('[T09] different scopes never wait for each other: another basket or another generation', async () => {
    const queue = createSerialQueue();
    const gate = Promise.withResolvers<string>();
    const blocked = probe(queue.run(A1, () => gate.promise));
    const sameScope = probe(queue.run(A1, () => 'a1 later'));
    const otherBasket = probe(queue.run(B1, () => 'b1'));
    const otherGeneration = probe(queue.run(A2, () => 'a2'));
    await flush();
    expect(blocked.status).toBe('pending');
    expect(sameScope.status).toBe('pending');
    expect(otherBasket).toMatchObject({ status: 'fulfilled', value: 'b1' });
    expect(otherGeneration).toMatchObject({ status: 'fulfilled', value: 'a2' });

    gate.resolve('a1');
    await flush();
    expect(blocked).toMatchObject({ status: 'fulfilled', value: 'a1' });
    expect(sameScope).toMatchObject({ status: 'fulfilled', value: 'a1 later' });
  });

  it('[T09] a task that throws or rejects fails only its own run call, and the queue goes on', async () => {
    const queue = createSerialQueue();
    const log: string[] = [];
    const thrown = new Error('thrown');
    const rejected = new Error('rejected');
    const one = queue.run(A1, () => {
      log.push('1');
      throw thrown;
    });
    const two = queue.run(A1, async () => {
      log.push('2');
      await Promise.resolve();
      throw rejected;
    });
    const three = queue.run(A1, () => {
      log.push('3');
      return Promise.reject(rejected);
    });
    const four = queue.run(A1, () => {
      log.push('4');
      return 'four';
    });
    await expect(one).rejects.toBe(thrown);
    await expect(two).rejects.toBe(rejected);
    await expect(three).rejects.toBe(rejected);
    await expect(four).resolves.toBe('four');
    expect(log).toEqual(['1', '2', '3', '4']);
    await expect(queue.run(A1, () => 'five')).resolves.toBe('five');
  });

  it('[T09] a task queued from inside a task of its scope runs after the tasks already queued', async () => {
    const queue = createSerialQueue();
    const log: string[] = [];
    const inner: Promise<string>[] = [];
    const outer = queue.run(A1, () => {
      log.push('outer');
      inner.push(
        queue.run(A1, () => {
          log.push('inner');
          return 'inner';
        }),
      );
      return 'outer';
    });
    const waiting = queue.run(A1, () => {
      log.push('queued before inner');
      return 'waiting';
    });
    expect(await Promise.all([outer, waiting])).toEqual(['outer', 'waiting']);
    expect(await Promise.all(inner)).toEqual(['inner']);
    expect(log).toEqual(['outer', 'queued before inner', 'inner']);
  });

  it('[T09] a task may run a task of another scope and wait for it', async () => {
    const queue = createSerialQueue();
    const result = await queue.run(A1, async () => {
      const other = await queue.run(B1, () => 'from b1');
      return `a1 saw ${other}`;
    });
    expect(result).toBe('a1 saw from b1');
  });
});

describe('approval and withdrawal of one request', () => {
  /**
   * Runs a request step on a shared book. Each step reads the book, yields to the event loop, then
   * reduces and writes the book back, so two steps that overlapped would both see the same version.
   */
  function stepper(
    book: RequestBook,
    run: (task: () => Promise<RequestStep>) => Promise<RequestStep>,
  ) {
    const s = scene({ seed: 21 });
    let current = book;
    const step = (action: RequestAction) =>
      run(async () => {
        const read = current;
        await Promise.resolve();
        const result = reduceRequests(read, action, s.ctx);
        current = result.state;
        return result;
      });
    return { step, book: () => current };
  }

  function setUp() {
    const s = scene();
    const basket = s.sample();
    const queued = queuedCoffeeRequest(basket, s.ctx);
    const scope: QueueScope = { basketId: basket.id, generation: basket.generation };
    const version = queued.book.open?.request.version ?? -1;
    const approve: RequestAction = {
      type: 'approve',
      requestId: queued.requestId,
      expectedVersion: version,
      line: queued.line,
    };
    const withdraw: RequestAction = {
      type: 'withdraw',
      requestId: queued.requestId,
      expectedVersion: version,
    };
    return { basket, queued, scope, approve, withdraw };
  }

  it('[T09] approval first: the approval succeeds, the withdrawal is refused, one command is sent', async () => {
    const { basket, queued, scope, approve, withdraw } = setUp();
    const queue = createSerialQueue();
    const shared = stepper(queued.book, (task) => queue.run(scope, task));
    const [approved, withdrawn] = await Promise.all([shared.step(approve), shared.step(withdraw)]);

    expect(approved.outcome).toBe('applied');
    expect(withdrawn).toMatchObject({ outcome: 'rejected', reason: 'staleVersion' });
    expect(shared.book().open?.request.status).toBe('APPROVED_PENDING');
    expect(commandsOf(approved)).toEqual([
      {
        type: 'SetQuantity',
        commandId: shared.book().open?.request.commandId,
        basketId: basket.id,
        generation: basket.generation,
        requestId: queued.requestId,
        lineId: line(basket, COFFEE).lineId,
        expectedLineVersion: line(basket, COFFEE).version,
        absoluteQuantity: 1,
      },
    ]);
    expect(commandsOf(withdrawn)).toEqual([]);
  });

  it('[T09] withdrawal first: the withdrawal succeeds, the approval is refused, no command is sent', async () => {
    const { queued, scope, approve, withdraw } = setUp();
    const queue = createSerialQueue();
    const shared = stepper(queued.book, (task) => queue.run(scope, task));
    const [withdrawn, approved] = await Promise.all([shared.step(withdraw), shared.step(approve)]);

    expect(withdrawn.outcome).toBe('applied');
    expect(approved).toMatchObject({ outcome: 'rejected', reason: 'staleVersion' });
    expect(shared.book().open).toBeNull();
    expect(shared.book().closed.at(-1)?.request.status).toBe('WITHDRAWN');
    expect(commandsOf(approved)).toEqual([]);
    expect(commandsOf(withdrawn)).toEqual([]);
  });

  it('[T09] exactly one of the two succeeds in either order, and outside the queue both would', async () => {
    const { queued, scope, approve, withdraw } = setUp();
    for (const order of [
      [approve, withdraw],
      [withdraw, approve],
    ]) {
      const queue = createSerialQueue();
      const shared = stepper(queued.book, (task) => queue.run(scope, task));
      const steps = await Promise.all(order.map((action) => shared.step(action)));
      expect(steps.filter((step) => step.outcome === 'applied')).toHaveLength(1);
      expect(steps.filter((step) => step.outcome === 'rejected')).toHaveLength(1);
    }

    // The control: the same steps run side by side, with no queue, both read version 1 and both
    // apply. The queue is what makes the second one see the first one's change.
    const unqueued = stepper(queued.book, (task) => task());
    const steps = await Promise.all([unqueued.step(approve), unqueued.step(withdraw)]);
    expect(steps.map((step) => step.outcome)).toEqual(['applied', 'applied']);
  });
});
