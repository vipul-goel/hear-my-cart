/** The first reconnect after a lost socket waits this long. */
export const FIRST_RECONNECT_DELAY_MS = 1_000;

/** No reconnect waits longer than this. */
export const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * How long to wait before the next reconnect, given how many reconnects were already scheduled
 * since the last snapshot: 1 s, then twice as long each time, never more than 30 s.
 */
export function reconnectDelayMs(retriesSinceSnapshot: number): number {
  const doublings = Math.max(0, Math.floor(retriesSinceSnapshot));
  return Math.min(MAX_RECONNECT_DELAY_MS, FIRST_RECONNECT_DELAY_MS * 2 ** doublings);
}
