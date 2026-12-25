import type { ActionId, CommandResult } from '@hear-my-cart/contracts';

/**
 * How many settled results one session keeps by action ID, across all of its sockets.
 *
 * Every command the session sends takes a place, heartbeats and receipts included. A client that
 * repeats an action ID within the session's last 1024 settled actions gets the first result, and
 * the action is not run again. Past that, the ID's result has been dropped and the repeat runs as
 * a new action. An action still in flight is never dropped, so a repeat of one always waits for its
 * first result.
 */
export const REMEMBERED_RESULTS_PER_SESSION = 1024;

/** The first result of one action ID, and whether it has arrived. */
interface Entry {
  readonly result: Promise<CommandResult>;
  settled: boolean;
}

/**
 * The results of one session's actions, by action ID, across all of its sockets and reconnects.
 * Settled results beyond the bound are dropped oldest first.
 */
export interface ActionLedger {
  /**
   * The first result of an action ID in this session. For an ID it does not hold, `run` is called
   * at once, before this returns, and the promise it returns is recorded as the ID's result; that
   * promise must never reject. For an ID it holds, in flight or settled, `run` is not called.
   */
  resultOf(actionId: ActionId, run: () => Promise<CommandResult>): Promise<CommandResult>;
  /** The first result of an action ID it holds, in flight or settled, or null. Runs nothing. */
  known(actionId: ActionId): Promise<CommandResult> | null;
  /** How many results it holds, in flight and settled. */
  size(): number;
}

/** A ledger that keeps at most `limit` settled results (REMEMBERED_RESULTS_PER_SESSION). */
export function createActionLedger(limit: number = REMEMBERED_RESULTS_PER_SESSION): ActionLedger {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('A ledger keeps at least one result.');
  }
  // A Map iterates in insertion order, so the first settled entry found is the oldest.
  const entries = new Map<ActionId, Entry>();
  let settled = 0;

  function dropOldestSettled(): void {
    for (const [actionId, entry] of entries) {
      if (settled <= limit) return;
      if (!entry.settled) continue;
      entries.delete(actionId);
      settled -= 1;
    }
  }

  return Object.freeze({
    resultOf(actionId: ActionId, run: () => Promise<CommandResult>): Promise<CommandResult> {
      const known = entries.get(actionId);
      if (known !== undefined) return known.result;
      const entry: Entry = { result: run(), settled: false };
      entries.set(actionId, entry);
      void entry.result.then(() => {
        entry.settled = true;
        settled += 1;
        dropOldestSettled();
      });
      return entry.result;
    },
    known: (actionId: ActionId) => entries.get(actionId)?.result ?? null,
    size: () => entries.size,
  });
}
