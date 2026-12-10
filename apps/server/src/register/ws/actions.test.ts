import { ActionIdSchema, type ActionId, type CommandResult } from '@hear-my-cart/contracts';
import { describe, expect, it, vi } from 'vitest';

import { REMEMBERED_RESULTS_PER_SESSION, createActionLedger } from './actions.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const UNKNOWN: CommandResult = { outcome: 'unknown' };

const id = (text: string): ActionId => ActionIdSchema.parse(text);

/** A result the test settles when it chooses. */
function deferred(): { promise: Promise<CommandResult>; settle(result: CommandResult): void } {
  let settle: (result: CommandResult) => void = () => undefined;
  const promise = new Promise<CommandResult>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

describe('[T09] the results a session keeps by action ID', () => {
  it('[T09] an action ID runs once; a repeat, in flight or settled, gets the first result without running', async () => {
    const ledger = createActionLedger();
    const first = deferred();
    const run = vi.fn(() => first.promise);

    const answer = ledger.resultOf(id('a1'), run);
    expect(run).toHaveBeenCalledTimes(1);
    const again = vi.fn(() => Promise.resolve(UNKNOWN));
    expect(ledger.resultOf(id('a1'), again)).toBe(answer);

    first.settle(APPLIED);
    expect(await answer).toEqual(APPLIED);
    expect(await ledger.resultOf(id('a1'), again)).toEqual(APPLIED);
    expect(again).not.toHaveBeenCalled();
    expect(ledger.size()).toBe(1);
  });

  it('[T09] past the bound the oldest settled result goes first, and a result in flight is never dropped', async () => {
    const ledger = createActionLedger(2);
    const waiting = deferred();
    const inFlight = ledger.resultOf(id('oldest'), () => waiting.promise);
    for (const name of ['b', 'c', 'd']) {
      await ledger.resultOf(id(name), () => Promise.resolve(APPLIED));
    }
    // Three settled, bound two: `b` went; `oldest` is in flight and stays.
    expect(ledger.size()).toBe(3);
    const rerun = vi.fn(() => Promise.resolve(UNKNOWN));
    expect(ledger.resultOf(id('oldest'), rerun)).toBe(inFlight);
    expect(await ledger.resultOf(id('c'), rerun)).toEqual(APPLIED);
    expect(await ledger.resultOf(id('d'), rerun)).toEqual(APPLIED);
    expect(rerun).not.toHaveBeenCalled();
    expect(await ledger.resultOf(id('b'), rerun)).toEqual(UNKNOWN);
    expect(rerun).toHaveBeenCalledTimes(1);

    // Once it settles, the oldest is the oldest settled result, and goes first.
    waiting.settle(APPLIED);
    expect(await inFlight).toEqual(APPLIED);
    expect(ledger.size()).toBe(2);
    expect(await ledger.resultOf(id('oldest'), rerun)).toEqual(UNKNOWN);
    expect(rerun).toHaveBeenCalledTimes(2);
  });

  it('[T09] by default a session keeps REMEMBERED_RESULTS_PER_SESSION settled results', async () => {
    expect(REMEMBERED_RESULTS_PER_SESSION).toBe(1024);
    const ledger = createActionLedger();
    for (let index = 0; index <= REMEMBERED_RESULTS_PER_SESSION; index += 1) {
      await ledger.resultOf(id(`r${String(index)}`), () => Promise.resolve(APPLIED));
    }
    expect(ledger.size()).toBe(REMEMBERED_RESULTS_PER_SESSION);
    const rerun = vi.fn(() => Promise.resolve(UNKNOWN));
    expect(await ledger.resultOf(id('r1'), rerun)).toEqual(APPLIED);
    expect(await ledger.resultOf(id('r0'), rerun)).toEqual(UNKNOWN);
  });

  it('[T09] a bound below one is refused', () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => createActionLedger(limit)).toThrow(RangeError);
    }
  });
});
