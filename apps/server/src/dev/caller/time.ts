import { assertValidDelayMs, type Clock, type Scheduler } from '@hear-my-cart/domain/kernel';

/*
 * The real clock and timers of the typed caller's terminal. The server's own are part of its app
 * module, which brings the whole server with it; the terminal is only a client of that server.
 * Its delays are short, so one Node timer holds each of them.
 */

export function createTerminalClock(): Clock {
  return { now: () => Date.now() };
}

export function createTerminalScheduler(): Scheduler {
  return {
    schedule(delayMs, callback) {
      assertValidDelayMs(delayMs);
      const timer = setTimeout(callback, delayMs);
      return {
        cancel() {
          clearTimeout(timer);
        },
      };
    },
  };
}
