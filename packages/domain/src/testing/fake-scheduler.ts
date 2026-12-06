import {
  assertValidDelayMs,
  type Clock,
  type Scheduler,
  type TimerHandle,
} from '../kernel/index.js';

/** Options for a fake scheduler. */
export interface FakeSchedulerOptions {
  /**
   * How many microtask turns an async advance yields at each settling point (before the first
   * timer, after each timer, and at the end). Each turn is one `await` of a resolved promise, so a
   * chain of up to this many awaits started by a callback completes before the advance moves on.
   * Defaults to 100.
   */
  readonly settleTurns?: number;
}

interface PendingTimer {
  readonly deadline: number;
  readonly order: number;
  readonly callback: () => void;
  state: 'pending' | 'fired' | 'cancelled';
}

const DEFAULT_SETTLE_TURNS = 100;

function assertTime(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `${name} must be a whole number of milliseconds, zero or more; got ${String(value)}.`,
    );
  }
}

/**
 * A clock and scheduler with no real time, for tests. Time moves only when the test advances it.
 *
 * - Timers fire in deadline order; timers with the same deadline fire in the order they were
 *   scheduled.
 * - While a callback runs, `now()` is that timer's deadline. After an advance, `now()` is the
 *   target time.
 * - A timer scheduled from a callback fires in the same advance when its deadline is within the
 *   target. A zero-delay timer is never run inside the call that schedules it.
 * - If a callback throws, that timer is consumed, time stays at its deadline, later timers stay
 *   pending, and the error is thrown from the advance.
 * - Advancing from inside a callback, or while an async advance is running, is refused.
 */
export class FakeScheduler implements Clock, Scheduler {
  #now: number;
  #nextOrder = 0;
  #advancing = false;
  readonly #settleTurns: number;
  /** Pending timers sorted by deadline, then by scheduling order. */
  readonly #queue: PendingTimer[] = [];

  constructor(startMs = 0, options: FakeSchedulerOptions = {}) {
    assertTime('The start time', startMs);
    const settleTurns = options.settleTurns ?? DEFAULT_SETTLE_TURNS;
    if (!Number.isSafeInteger(settleTurns) || settleTurns < 0) {
      throw new RangeError(
        `settleTurns must be a whole number, zero or more; got ${String(settleTurns)}.`,
      );
    }
    this.#now = startMs;
    this.#settleTurns = settleTurns;
  }

  now(): number {
    return this.#now;
  }

  schedule(delayMs: number, callback: () => void): TimerHandle {
    assertValidDelayMs(delayMs);
    const deadline = this.#now + delayMs;
    if (!Number.isSafeInteger(deadline)) {
      throw new RangeError(`A timer deadline must be a safe integer; got ${String(deadline)}.`);
    }
    const timer: PendingTimer = {
      deadline,
      order: this.#nextOrder,
      callback,
      state: 'pending',
    };
    this.#nextOrder += 1;
    this.#insert(timer);
    return {
      cancel: () => {
        if (timer.state !== 'pending') return;
        timer.state = 'cancelled';
        const index = this.#queue.indexOf(timer);
        if (index !== -1) this.#queue.splice(index, 1);
      },
    };
  }

  /** The number of timers that have neither fired nor been cancelled. */
  pendingCount(): number {
    return this.#queue.length;
  }

  /** The deadline of the next timer to fire, or `undefined` when none is pending. */
  nextDeadline(): number | undefined {
    return this.#queue[0]?.deadline;
  }

  /**
   * Moves time forward by `ms`, firing every timer due on the way, then sets `now()` to the
   * target. `ms` may be zero, which fires timers already due now.
   *
   * @throws RangeError when `ms` is negative, fractional or not finite.
   * @throws Error when called from a callback or during an async advance.
   */
  advanceBy(ms: number): void {
    this.advanceTo(this.#targetAfter(ms));
  }

  /**
   * Moves time forward to `targetMs`, as `advanceBy` does.
   *
   * @throws RangeError when `targetMs` is before `now()` or not a safe integer.
   */
  advanceTo(targetMs: number): void {
    this.#checkTarget(targetMs);
    this.#enter();
    try {
      for (let timer = this.#takeDue(targetMs); timer; timer = this.#takeDue(targetMs)) {
        timer.callback();
      }
      this.#now = targetMs;
    } finally {
      this.#advancing = false;
    }
  }

  /**
   * Moves time forward by `ms` like `advanceBy`, but lets pending promise callbacks run before
   * the first timer, after each timer and after time reaches the target. Work that a callback
   * starts, awaits and then schedules within the window fires in this same advance.
   */
  async advanceByAsync(ms: number): Promise<void> {
    await this.advanceToAsync(this.#targetAfter(ms));
  }

  /** Moves time forward to `targetMs`, as `advanceByAsync` does. */
  async advanceToAsync(targetMs: number): Promise<void> {
    this.#checkTarget(targetMs);
    this.#enter();
    try {
      await this.#settle();
      for (let timer = this.#takeDue(targetMs); timer; timer = this.#takeDue(targetMs)) {
        timer.callback();
        await this.#settle();
      }
      this.#now = targetMs;
      await this.#settle();
    } finally {
      this.#advancing = false;
    }
  }

  #targetAfter(ms: number): number {
    if (!Number.isSafeInteger(ms) || ms < 0) {
      throw new RangeError(
        `An advance must be a whole number of milliseconds, zero or more; got ${String(ms)}.`,
      );
    }
    return this.#now + ms;
  }

  #checkTarget(targetMs: number): void {
    assertTime('The target time', targetMs);
    if (targetMs < this.#now) {
      throw new RangeError(
        `Time never goes backwards: the target ${String(targetMs)} is before now (${String(this.#now)}).`,
      );
    }
  }

  #enter(): void {
    if (this.#advancing) {
      throw new Error('The fake scheduler is already advancing; advances cannot be nested.');
    }
    this.#advancing = true;
  }

  /** Removes and returns the next timer due at or before `targetMs`, moving time to its deadline. */
  #takeDue(targetMs: number): PendingTimer | undefined {
    const next = this.#queue[0];
    if (next === undefined || next.deadline > targetMs) return undefined;
    this.#queue.shift();
    next.state = 'fired';
    this.#now = next.deadline;
    return next;
  }

  #insert(timer: PendingTimer): void {
    // Orders are increasing, so a new timer goes after every timer with the same or an earlier
    // deadline: find the first timer with a later deadline.
    let low = 0;
    let high = this.#queue.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const other = this.#queue[middle];
      if (other !== undefined && other.deadline <= timer.deadline) low = middle + 1;
      else high = middle;
    }
    this.#queue.splice(low, 0, timer);
  }

  async #settle(): Promise<void> {
    for (let turn = 0; turn < this.#settleTurns; turn += 1) {
      await Promise.resolve();
    }
  }
}

/** Creates a fake clock and scheduler starting at `startMs` epoch milliseconds. */
export function createFakeScheduler(
  startMs = 0,
  options: FakeSchedulerOptions = {},
): FakeScheduler {
  return new FakeScheduler(startMs, options);
}
