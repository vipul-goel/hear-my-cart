import { describe, expect, it } from 'vitest';

import { createSerialRunner } from './serial.js';

describe('[F05] serial runner', () => {
  it('[F05] runs posted tasks in order, never one inside another', () => {
    const runner = createSerialRunner(() => undefined);
    const order: string[] = [];
    let depth = 0;
    let deepest = 0;
    const task = (name: string, then?: () => void) => () => {
      depth += 1;
      deepest = Math.max(deepest, depth);
      order.push(`${name} start`);
      then?.();
      order.push(`${name} end`);
      depth -= 1;
    };
    runner.post(
      task('a', () => {
        runner.post(task('b', () => runner.post(task('d'))));
        runner.post(task('c'));
      }),
    );
    expect(order).toEqual([
      'a start',
      'a end',
      'b start',
      'b end',
      'c start',
      'c end',
      'd start',
      'd end',
    ]);
    expect(deepest).toBe(1);
  });

  it('[F05] enter runs inside the work in progress, or alone and then what it posted', () => {
    const runner = createSerialRunner(() => undefined);
    const order: string[] = [];
    runner.post(() => {
      order.push('task start');
      runner.enter(() => order.push('entered inline'));
      order.push('task end');
    });
    runner.enter(() => {
      order.push('entered alone');
      runner.post(() => order.push('posted by it'));
      order.push('entered done');
    });
    expect(order).toEqual([
      'task start',
      'entered inline',
      'task end',
      'entered alone',
      'entered done',
      'posted by it',
    ]);
  });

  it('[F05] a task that throws is reported and the tasks after it still run', () => {
    const failures: unknown[] = [];
    const runner = createSerialRunner((error) => failures.push(error));
    const order: string[] = [];
    runner.post(() => {
      runner.post(() => {
        throw new Error('task failed');
      });
      runner.post(() => order.push('after'));
    });
    expect(failures).toHaveLength(1);
    expect(order).toEqual(['after']);
    // A reporter that throws does not stop the runner either.
    const quiet = createSerialRunner(() => {
      throw new Error('reporter failed');
    });
    quiet.post(() => {
      throw new Error('task failed');
    });
    quiet.post(() => order.push('still runs'));
    expect(order).toEqual(['after', 'still runs']);
  });
});
