import type { Clock, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

/**
 * Counts attempts per key in a sliding window: a key may make `limit` attempts in any span of
 * `windowMs`. The pairing service uses it for its per-caller limit on code entries (docs/TRD.md
 * section 6.7; EC-PAIR-26 in docs/EDGE_CASES.md).
 *
 * Rules the implementation keeps:
 * - `take` counts an attempt and returns true while the key has fewer than `limit` counted
 *   attempts in the window; otherwise it counts nothing and returns false. An attempt made at `t`
 *   stops counting at `t + windowMs`.
 * - A refused attempt is not counted and does not extend how long the key is held.
 * - A key is held only while one of its counted attempts is in the window. It is forgotten
 *   `windowMs` after its latest counted attempt, by a timer on the scheduler, or at its next `take`
 *   if that timer has not run yet. So the limiter holds only the keys of the last window.
 */
export interface AttemptLimiter<K> {
  take(key: K): boolean;
  /** How many keys are held now. */
  size(): number;
}

export interface AttemptLimiterOptions {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** How many attempts a key may make in any span of `windowMs`: a whole number above zero. */
  readonly limit: number;
  /** The span, in milliseconds: a whole number above zero. */
  readonly windowMs: number;
}

interface HeldKey {
  /** When the key's counted attempts still in the window were made, oldest first. */
  readonly times: readonly number[];
  /** Forgets the key when its latest counted attempt leaves the window. */
  readonly expiry: TimerHandle;
}

function assertWholeAboveZero(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a whole number above zero; got ${String(value)}.`);
  }
}

/**
 * Creates a limiter. All of its state lives in the returned object.
 *
 * @throws RangeError when the limit or the window is not a whole number above zero.
 */
export function createAttemptLimiter<K>(options: AttemptLimiterOptions): AttemptLimiter<K> {
  const { clock, scheduler, limit, windowMs } = options;
  assertWholeAboveZero('The attempt limit', limit);
  assertWholeAboveZero('The attempt window', windowMs);
  const held = new Map<K, HeldKey>();

  return {
    take(key) {
      const now = clock.now();
      const current = held.get(key);
      const recent = current === undefined ? [] : current.times.filter((at) => now - at < windowMs);
      if (recent.length >= limit) return false;
      current?.expiry.cancel();
      const entry: HeldKey = {
        times: [...recent, now],
        expiry: scheduler.schedule(windowMs, () => {
          if (held.get(key) === entry) held.delete(key);
        }),
      };
      held.set(key, entry);
      return true;
    },
    size: () => held.size,
  };
}
