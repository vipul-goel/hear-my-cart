import type { Scheduler } from '@hear-my-cart/domain/kernel';

/** A scheduler that shows which of the timers set on it are still to fire. */
export interface WatchedScheduler extends Scheduler {
  /** The delays of the timers that have neither fired nor been cancelled, the oldest first. */
  live(): number[];
}

/** Sets every timer on `scheduler`, and keeps count of the live ones. For the timers of one flow. */
export function watchTimers(scheduler: Scheduler): WatchedScheduler {
  const timers = new Set<{ readonly delayMs: number }>();
  return {
    schedule(delayMs, callback) {
      const timer = { delayMs };
      timers.add(timer);
      const handle = scheduler.schedule(delayMs, () => {
        timers.delete(timer);
        callback();
      });
      return {
        cancel() {
          timers.delete(timer);
          handle.cancel();
        },
      };
    },
    live: () => [...timers].map(({ delayMs }) => delayMs),
  };
}
