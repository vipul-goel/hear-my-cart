/** The current time. Domain code never reads the system clock; it is given one of these. */
export interface Clock {
  /** Epoch milliseconds as an integer. */
  now(): number;
}

/** A pending one-shot timer. */
export interface TimerHandle {
  /**
   * Stops the timer from firing. Idempotent: cancelling twice, or after the timer has fired, does
   * nothing.
   */
  cancel(): void;
}

/**
 * Runs a callback once after a delay. Every deadline in the product (draft expiry, receipt notice,
 * approval deadlines, heartbeats, session expiry) is a timer from an injected scheduler. Repeating
 * work is built by scheduling again from the callback.
 */
export interface Scheduler {
  /**
   * Runs `callback` once, `delayMs` milliseconds from now. A delay of zero runs on the scheduler's
   * next turn, never synchronously inside this call.
   *
   * @throws RangeError when `delayMs` is negative, fractional, NaN, infinite or above
   *   `Number.MAX_SAFE_INTEGER`.
   */
  schedule(delayMs: number, callback: () => void): TimerHandle;
}

/** True when `delayMs` is a delay every scheduler accepts: a safe integer of zero or more. */
export function isValidDelayMs(delayMs: number): boolean {
  return Number.isSafeInteger(delayMs) && delayMs >= 0;
}

/**
 * Throws a `RangeError` unless `delayMs` is a safe integer of zero or more. Scheduler
 * implementations call this first so that every implementation refuses the same delays.
 */
export function assertValidDelayMs(delayMs: number): void {
  if (!isValidDelayMs(delayMs)) {
    throw new RangeError(
      `A timer delay must be a whole number of milliseconds, zero or more; got ${String(delayMs)}.`,
    );
  }
}
