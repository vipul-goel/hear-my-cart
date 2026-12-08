/**
 * The serial queue: one task at a time per basket generation. The rules are in `api.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - Each scope keeps the tail of its chain: a promise that settles, and never rejects, once the
 *   last task queued so far has settled. A new task is chained after that tail, so it starts only
 *   when every earlier task of the scope has settled, and a failure reaches only its own `run`.
 * - A task never starts inside `run`: even on an idle scope it starts on a later microtask.
 * - A scope is its basket ID and generation together. Its entry is dropped once its last task has
 *   settled, so an idle scope holds nothing.
 * - Promises are the only asynchrony: there is no timer, so nothing is ever timed out.
 */
import type { CreateSerialQueue, QueueScope, SerialQueue } from './api.js';

function scopeKey(scope: QueueScope): string {
  return JSON.stringify([scope.basketId, scope.generation]);
}

export const createSerialQueue: CreateSerialQueue = () => {
  const tails = new Map<string, Promise<void>>();

  const release = (key: string, tail: Promise<void>): void => {
    if (tails.get(key) === tail) tails.delete(key);
  };

  const queue: SerialQueue = {
    run: <T>(scope: QueueScope, task: () => T | Promise<T>): Promise<T> => {
      const key = scopeKey(scope);
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(() => task());
      const tail: Promise<void> = result.then(
        () => release(key, tail),
        () => release(key, tail),
      );
      tails.set(key, tail);
      return result;
    },
  };
  return Object.freeze(queue);
};
