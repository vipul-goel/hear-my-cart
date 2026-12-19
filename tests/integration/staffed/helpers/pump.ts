import { setImmediate as nextTurn } from 'node:timers/promises';

import type { FakeScheduler } from '@hear-my-cart/domain/testing';

/*
 * The one place where a staffed test moves the server's clock and waits. Sockets are real, so a
 * frame arrives when the event loop gets to it; the server's timers are fake, so they run only when
 * the clock is advanced. A wait therefore does both on every turn until its condition holds.
 */

/** The real-time limit of every wait, in milliseconds. A wait that reaches it fails by name. */
export const DEADLINE_MS = 3_000;

/** Moves one server's fake clock. Advances never overlap, whatever a test runs side by side. */
export class Pump {
  readonly #scheduler: FakeScheduler;
  readonly #deadlineMs: number;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(scheduler: FakeScheduler, deadlineMs = DEADLINE_MS) {
    this.#scheduler = scheduler;
    this.#deadlineMs = deadlineMs;
  }

  /** The server's time now, in epoch milliseconds. */
  now(): number {
    return this.#scheduler.now();
  }

  /** Moves the clock on by exactly `ms` and runs every timer on the way. */
  advance(ms: number): Promise<void> {
    const run = this.#tail.then(() => this.#scheduler.advanceByAsync(ms));
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** Runs the timers due now and one turn of the event loop. The time does not move. */
  async turn(): Promise<void> {
    await this.advance(0);
    await nextTurn();
  }

  /** Takes turns until `done`, or fails at the deadline with the name of what was awaited. */
  async waitFor(done: () => boolean, awaited: string): Promise<void> {
    const giveUpAt = performance.now() + this.#deadlineMs;
    while (!done()) {
      if (performance.now() > giveUpAt) throw new Error(`Gave up waiting for ${awaited}.`);
      await this.turn();
    }
  }
}
