import { describe, expect, it } from 'vitest';

import { FIRST_RECONNECT_DELAY_MS, MAX_RECONNECT_DELAY_MS, reconnectDelayMs } from './backoff.js';

describe('[T07] reconnect backoff', () => {
  it('[T07] waits at least 1 s first, then twice as long each time, up to 30 s', () => {
    expect(FIRST_RECONNECT_DELAY_MS).toBeGreaterThanOrEqual(1_000);
    expect(MAX_RECONNECT_DELAY_MS).toBe(30_000);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((retries) => reconnectDelayMs(retries))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });

  it('[T07] stays at 30 s however many retries were made', () => {
    expect(reconnectDelayMs(1_000)).toBe(30_000);
    expect(reconnectDelayMs(Number.MAX_SAFE_INTEGER)).toBe(30_000);
  });
});
