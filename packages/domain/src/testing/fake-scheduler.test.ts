import { describe, expect, it } from 'vitest';

import type { Clock, Scheduler } from '../kernel/index.js';
import { FakeScheduler, createFakeScheduler } from './index.js';

const START = 1_700_000_000_000;

describe('fake scheduler: interfaces and scheduling', () => {
  it('[F06] is a Clock and a Scheduler starting at the given time', () => {
    const fake = createFakeScheduler(START);
    const clock: Clock = fake;
    const scheduler: Scheduler = fake;
    expect(clock.now()).toBe(START);
    expect(scheduler).toBe(fake);
    expect(fake).toBeInstanceOf(FakeScheduler);
    expect(createFakeScheduler().now()).toBe(0);
  });

  it('[F06] rejects negative, fractional, NaN and infinite delays with a RangeError', () => {
    const fake = createFakeScheduler(START);
    for (const delay of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => fake.schedule(delay, () => undefined)).toThrow(RangeError);
    }
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] rejects a delay whose deadline would leave the safe integer range', () => {
    const fake = createFakeScheduler(START);
    expect(() => fake.schedule(Number.MAX_SAFE_INTEGER, () => undefined)).toThrow(RangeError);
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] rejects an invalid start time', () => {
    for (const start of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createFakeScheduler(start)).toThrow(RangeError);
    }
  });

  it('[F06] a zero delay never fires inside the scheduling call, only on the next advance', () => {
    const fake = createFakeScheduler(START);
    const fired: number[] = [];
    fake.schedule(0, () => fired.push(fake.now()));
    expect(fired).toEqual([]);
    expect(fake.pendingCount()).toBe(1);
    fake.advanceBy(0);
    expect(fired).toEqual([START]);
    expect(fake.now()).toBe(START);
  });

  it('[F06] a timer due after the target stays pending until a later advance', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(45_000, () => fired.push('draft expired'));
    fake.advanceBy(44_999);
    expect(fired).toEqual([]);
    expect(fake.pendingCount()).toBe(1);
    fake.advanceBy(1);
    expect(fired).toEqual(['draft expired']);
  });
});

describe('fake scheduler: ordering (behaviour 1)', () => {
  it('[F06] fires timers in deadline order whatever the scheduling order', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(120_000, () => fired.push('pre-approval expiry'));
    fake.schedule(5000, () => fired.push('receipt notice'));
    fake.schedule(45_000, () => fired.push('draft expiry'));
    fake.schedule(10_000, () => fired.push('uncertain'));
    fake.advanceBy(200_000);
    expect(fired).toEqual(['receipt notice', 'uncertain', 'draft expiry', 'pre-approval expiry']);
  });

  it('[F06] timers with the same deadline fire in the order they were scheduled', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(2000, () => fired.push('a'));
    fake.schedule(1000, () => fired.push('early'));
    fake.schedule(2000, () => fired.push('b'));
    fake.advanceBy(500);
    // Scheduled later, with a delay that lands on the same deadline as a and b.
    fake.schedule(1500, () => fired.push('c'));
    fake.schedule(2000 - 500, () => fired.push('d'));
    fake.advanceBy(10_000);
    expect(fired).toEqual(['early', 'a', 'b', 'c', 'd']);
  });
});

describe('fake scheduler: time during and after an advance (behaviour 2)', () => {
  it('[F06] now() equals the deadline while a callback runs, and the target afterwards', () => {
    const fake = createFakeScheduler(START);
    const seen: number[] = [];
    fake.schedule(2000, () => seen.push(fake.now()));
    fake.schedule(5000, () => seen.push(fake.now()));
    fake.advanceBy(9000);
    expect(seen).toEqual([START + 2000, START + 5000]);
    expect(fake.now()).toBe(START + 9000);
  });

  it('[F06] advanceTo moves to an absolute time and advancing to the current time is allowed', () => {
    const fake = createFakeScheduler(START);
    fake.advanceTo(START + 300);
    expect(fake.now()).toBe(START + 300);
    fake.advanceTo(START + 300);
    expect(fake.now()).toBe(START + 300);
  });
});

describe('fake scheduler: timers scheduled from callbacks (behaviour 3)', () => {
  it('[F06] a timer scheduled in a callback fires in the same advance, in deadline order', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(1000, () => {
      fired.push(`first at ${String(fake.now() - START)}`);
      fake.schedule(500, () => fired.push(`nested at ${String(fake.now() - START)}`));
    });
    fake.schedule(1200, () => fired.push(`between at ${String(fake.now() - START)}`));
    fake.schedule(2000, () => fired.push(`last at ${String(fake.now() - START)}`));
    fake.advanceBy(3000);
    expect(fired).toEqual(['first at 1000', 'between at 1200', 'nested at 1500', 'last at 2000']);
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] a timer scheduled in a callback beyond the target waits for a later advance', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(1000, () => fake.schedule(5000, () => fired.push('heartbeat')));
    fake.advanceBy(3000);
    expect(fired).toEqual([]);
    expect(fake.nextDeadline()).toBe(START + 6000);
    fake.advanceBy(3000);
    expect(fired).toEqual(['heartbeat']);
  });

  it('[F06] a zero-delay timer scheduled in a callback fires in the same advance, not re-entrantly', () => {
    const fake = createFakeScheduler(START);
    const log: string[] = [];
    fake.schedule(1000, () => {
      log.push('outer start');
      fake.schedule(0, () => log.push(`zero at ${String(fake.now() - START)}`));
      log.push('outer end');
    });
    fake.schedule(1000, () => log.push('sibling'));
    fake.advanceBy(1000);
    // The sibling was scheduled first for the same deadline, so it runs before the zero-delay timer.
    expect(log).toEqual(['outer start', 'outer end', 'sibling', 'zero at 1000']);
  });

  it('[F06] a repeating timer is built by rescheduling from its callback', () => {
    const fake = createFakeScheduler(START);
    const beats: number[] = [];
    const beat = (): void => {
      beats.push(fake.now() - START);
      fake.schedule(5000, beat);
    };
    fake.schedule(5000, beat);
    fake.advanceBy(20_000);
    expect(beats).toEqual([5000, 10_000, 15_000, 20_000]);
    expect(fake.pendingCount()).toBe(1);
    expect(fake.nextDeadline()).toBe(START + 25_000);
  });
});

describe('fake scheduler: cancellation (behaviour 4)', () => {
  it('[F06] a cancelled timer never fires', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const handle = fake.schedule(1000, () => fired.push('cancelled'));
    fake.schedule(2000, () => fired.push('kept'));
    handle.cancel();
    expect(fake.pendingCount()).toBe(1);
    fake.advanceBy(5000);
    expect(fired).toEqual(['kept']);
  });

  it('[F06] cancelling twice or after firing does nothing', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const once = fake.schedule(1000, () => fired.push('once'));
    const other = fake.schedule(3000, () => fired.push('other'));
    fake.advanceBy(1000);
    expect(fired).toEqual(['once']);
    expect(() => {
      once.cancel();
      once.cancel();
    }).not.toThrow();
    expect(fake.pendingCount()).toBe(1);

    other.cancel();
    other.cancel();
    expect(fake.pendingCount()).toBe(0);
    fake.advanceBy(5000);
    expect(fired).toEqual(['once']);
  });

  it('[F06] a callback may cancel another pending timer due at the same time', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const handles: { cancel(): void }[] = [];
    fake.schedule(1000, () => {
      fired.push('approval');
      handles[0]?.cancel();
    });
    handles.push(fake.schedule(1000, () => fired.push('expiry')));
    fake.schedule(1000, () => fired.push('unrelated'));
    fake.advanceBy(1000);
    expect(fired).toEqual(['approval', 'unrelated']);
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] a callback may cancel itself without effect', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const self = fake.schedule(1000, () => {
      fired.push('ran');
      self.cancel();
    });
    fake.advanceBy(1000);
    expect(fired).toEqual(['ran']);
  });
});

describe('fake scheduler: invalid advances (behaviour 5)', () => {
  it('[F06] rejects negative, fractional and non-finite advances; time never goes backwards', () => {
    const fake = createFakeScheduler(START);
    fake.advanceBy(100);
    for (const ms of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => fake.advanceBy(ms)).toThrow(RangeError);
    }
    expect(() => fake.advanceTo(START + 99)).toThrow(RangeError);
    expect(() => fake.advanceTo(START + 100.5)).toThrow(RangeError);
    expect(() => fake.advanceTo(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(fake.now()).toBe(START + 100);
  });

  it('[F06] async advances reject the same invalid amounts', async () => {
    const fake = createFakeScheduler(START);
    await expect(fake.advanceByAsync(-1)).rejects.toThrow(RangeError);
    await expect(fake.advanceByAsync(0.5)).rejects.toThrow(RangeError);
    await expect(fake.advanceByAsync(Number.NaN)).rejects.toThrow(RangeError);
    await expect(fake.advanceToAsync(START - 1)).rejects.toThrow(RangeError);
    expect(fake.now()).toBe(START);
    // The scheduler is still usable after the refusals.
    await fake.advanceByAsync(10);
    expect(fake.now()).toBe(START + 10);
  });
});

describe('fake scheduler: inspection (behaviour 6)', () => {
  it('[F06] reports the number of pending timers and the next deadline', () => {
    const fake = createFakeScheduler(START);
    expect(fake.pendingCount()).toBe(0);
    expect(fake.nextDeadline()).toBeUndefined();

    const late = fake.schedule(120_000, () => undefined);
    fake.schedule(5000, () => undefined);
    expect(fake.pendingCount()).toBe(2);
    expect(fake.nextDeadline()).toBe(START + 5000);

    fake.advanceBy(5000);
    expect(fake.pendingCount()).toBe(1);
    expect(fake.nextDeadline()).toBe(START + 120_000);

    late.cancel();
    expect(fake.pendingCount()).toBe(0);
    expect(fake.nextDeadline()).toBeUndefined();
  });
});

describe('fake scheduler: a callback that throws (behaviour 7)', () => {
  it('[F06] the error reaches the caller, the timer is consumed and time stays at its deadline', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(1000, () => fired.push('before'));
    fake.schedule(2000, () => {
      throw new Error('callback failed');
    });
    fake.schedule(3000, () => fired.push('after'));

    expect(() => fake.advanceBy(5000)).toThrow('callback failed');
    expect(fired).toEqual(['before']);
    expect(fake.now()).toBe(START + 2000);
    expect(fake.pendingCount()).toBe(1);
    expect(fake.nextDeadline()).toBe(START + 3000);

    // The scheduler is consistent: the next advance continues from the failed timer's deadline.
    fake.advanceBy(3000);
    expect(fired).toEqual(['before', 'after']);
    expect(fake.now()).toBe(START + 5000);
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] an async advance rejects with the callback error and stays consistent', async () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    fake.schedule(1000, () => {
      throw new Error('async callback failed');
    });
    fake.schedule(2000, () => fired.push('after'));
    await expect(fake.advanceByAsync(5000)).rejects.toThrow('async callback failed');
    expect(fake.now()).toBe(START + 1000);
    expect(fake.pendingCount()).toBe(1);
    await fake.advanceByAsync(1000);
    expect(fired).toEqual(['after']);
  });
});

describe('fake scheduler: async advances (behaviour 8)', () => {
  it('[F06] pending promise callbacks run before the first timer', async () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const startWork = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
      fake.schedule(10, () => fired.push(`started late at ${String(fake.now() - START)}`));
    };
    void startWork();
    fake.schedule(20, () => fired.push('timer at 20'));
    await fake.advanceByAsync(100);
    expect(fired).toEqual(['started late at 10', 'timer at 20']);
  });

  it('[F06] a callback that resumes awaiting work which schedules within the window fires in the same advance', async () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const approval = Promise.withResolvers<void>();
    const waitThenSchedule = async (): Promise<void> => {
      await approval.promise;
      await Promise.resolve();
      fake.schedule(100, () => fired.push(`follow-up at ${String(fake.now() - START)}`));
    };
    void waitThenSchedule();
    fake.schedule(1000, () => {
      fired.push('approved');
      approval.resolve();
    });
    fake.schedule(1050, () => fired.push('between at 1050'));
    await fake.advanceByAsync(5000);
    expect(fired).toEqual(['approved', 'between at 1050', 'follow-up at 1100']);
    expect(fake.now()).toBe(START + 5000);
    expect(fake.pendingCount()).toBe(0);
  });

  it('[F06] awaiting work started by the last timer completes before the advance resolves', async () => {
    const fake = createFakeScheduler(START);
    const steps: number[] = [];
    const done = Promise.withResolvers<void>();
    const longChain = async (): Promise<void> => {
      await done.promise;
      for (let step = 0; step < 20; step += 1) {
        await Promise.resolve();
        steps.push(step);
      }
    };
    void longChain();
    fake.schedule(1000, () => done.resolve());
    await fake.advanceByAsync(2000);
    expect(steps).toHaveLength(20);
  });

  it('[F06] the synchronous advance does not wait for promise callbacks', () => {
    const fake = createFakeScheduler(START);
    const fired: string[] = [];
    const later = async (): Promise<void> => {
      await Promise.resolve();
      fake.schedule(10, () => fired.push('late'));
    };
    void later();
    fake.advanceBy(100);
    expect(fired).toEqual([]);
  });
});

describe('fake scheduler: nested advances', () => {
  it('[F06] advancing from inside a callback is rejected and the error reaches the caller', () => {
    const fake = createFakeScheduler(START);
    fake.schedule(1000, () => fake.advanceBy(10));
    expect(() => fake.advanceBy(2000)).toThrow('advances cannot be nested');
    expect(fake.now()).toBe(START + 1000);
    // The scheduler recovers for the next advance.
    fake.advanceBy(10);
    expect(fake.now()).toBe(START + 1010);
  });

  it('[F06] advancing while an async advance is running is rejected', async () => {
    const fake = createFakeScheduler(START);
    const attempts: string[] = [];
    fake.schedule(1000, () => {
      try {
        fake.advanceBy(1);
      } catch (error) {
        attempts.push((error as Error).message);
      }
    });
    const running = fake.advanceByAsync(2000);
    expect(() => fake.advanceBy(1)).toThrow('advances cannot be nested');
    await expect(fake.advanceByAsync(1)).rejects.toThrow('advances cannot be nested');
    await running;
    expect(attempts).toHaveLength(1);
    expect(fake.now()).toBe(START + 2000);
  });
});
