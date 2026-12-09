import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createAttemptLimiter } from './attempt-limit.js';
import { START_MS, createManualClock } from './test-support.js';

/** The default window: ten minutes. */
const WINDOW_MS = 600_000;

function limiterOn(limit: number, windowMs = WINDOW_MS) {
  const scheduler = createFakeScheduler(START_MS);
  const attempts = createAttemptLimiter<string>({ clock: scheduler, scheduler, limit, windowMs });
  return { scheduler, attempts };
}

describe('[T01] the attempt limiter behind the per-caller limit (EC-PAIR-26)', () => {
  it('[T01] a key makes up to the limit of attempts in the window, and every attempt after that is refused', () => {
    const { attempts } = limiterOn(5);
    for (let attempt = 1; attempt <= 5; attempt += 1) expect(attempts.take('caller')).toBe(true);
    expect(attempts.take('caller')).toBe(false);
    expect(attempts.take('caller')).toBe(false);
  });

  it('[T01] each key is counted on its own', () => {
    const { attempts } = limiterOn(2);
    expect(attempts.take('first')).toBe(true);
    expect(attempts.take('first')).toBe(true);
    expect(attempts.take('first')).toBe(false);
    expect(attempts.take('second')).toBe(true);
    expect(attempts.take('second')).toBe(true);
    expect(attempts.take('second')).toBe(false);
  });

  it('[T01] the window slides: an attempt counts until the window has passed since it was made', () => {
    const { scheduler, attempts } = limiterOn(3);
    expect(attempts.take('caller')).toBe(true);
    scheduler.advanceTo(START_MS + 100_000);
    expect(attempts.take('caller')).toBe(true);
    scheduler.advanceTo(START_MS + 200_000);
    expect(attempts.take('caller')).toBe(true);

    scheduler.advanceTo(START_MS + WINDOW_MS - 1);
    expect(attempts.take('caller')).toBe(false);
    scheduler.advanceTo(START_MS + WINDOW_MS);
    expect(attempts.take('caller')).toBe(true);
    expect(attempts.take('caller')).toBe(false);

    scheduler.advanceTo(START_MS + 100_000 + WINDOW_MS - 1);
    expect(attempts.take('caller')).toBe(false);
    scheduler.advanceTo(START_MS + 100_000 + WINDOW_MS);
    expect(attempts.take('caller')).toBe(true);
  });

  it('[T01] a refused attempt counts nothing and does not hold the key any longer', () => {
    const { scheduler, attempts } = limiterOn(2);
    expect(attempts.take('caller')).toBe(true);
    scheduler.advanceTo(START_MS + 1_000);
    expect(attempts.take('caller')).toBe(true);
    scheduler.advanceTo(START_MS + 300_000);
    expect(attempts.take('caller')).toBe(false);
    expect(attempts.take('caller')).toBe(false);

    // Held until the window has passed since the last counted attempt, at 1 000, and no longer.
    scheduler.advanceTo(START_MS + 1_000 + WINDOW_MS - 1);
    expect(attempts.size()).toBe(1);
    scheduler.advanceTo(START_MS + 1_000 + WINDOW_MS);
    expect(attempts.size()).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[T01] a key is forgotten on the scheduler once its last counted attempt leaves the window', () => {
    const { scheduler, attempts } = limiterOn(5);
    expect(attempts.take('first')).toBe(true);
    scheduler.advanceTo(START_MS + 60_000);
    expect(attempts.take('second')).toBe(true);
    expect(attempts.take('first')).toBe(true);
    expect(attempts.size()).toBe(2);
    expect(scheduler.pendingCount()).toBe(2);

    scheduler.advanceTo(START_MS + 60_000 + WINDOW_MS - 1);
    expect(attempts.size()).toBe(2);
    scheduler.advanceTo(START_MS + 60_000 + WINDOW_MS);
    expect(attempts.size()).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);

    // A forgotten key starts again with the whole limit.
    for (let attempt = 1; attempt <= 5; attempt += 1) expect(attempts.take('first')).toBe(true);
    expect(attempts.take('first')).toBe(false);
  });

  it('[T01] a key whose window has passed is forgotten at its next attempt, even when its timer is late', () => {
    const clock = createManualClock(START_MS);
    // A scheduler that is never advanced: its timers are as late as they can be.
    const scheduler = createFakeScheduler(START_MS);
    const attempts = createAttemptLimiter<string>({
      clock,
      scheduler,
      limit: 1,
      windowMs: WINDOW_MS,
    });
    expect(attempts.take('caller')).toBe(true);
    expect(attempts.take('caller')).toBe(false);

    clock.set(START_MS + WINDOW_MS - 1);
    expect(attempts.take('caller')).toBe(false);
    clock.set(START_MS + WINDOW_MS);
    expect(attempts.take('caller')).toBe(true);
    expect(attempts.take('caller')).toBe(false);
    expect(attempts.size()).toBe(1);
    // The old timer was cancelled; one timer runs for the key's new attempt.
    expect(scheduler.pendingCount()).toBe(1);
  });

  it('[T01] memory holds only the keys of the last window, however many keys came before', () => {
    const { scheduler, attempts } = limiterOn(5);
    for (let window = 0; window < 6; window += 1) {
      for (let caller = 0; caller < 100; caller += 1) {
        expect(attempts.take(`window ${String(window)} caller ${String(caller)}`)).toBe(true);
      }
      expect(attempts.size()).toBe(100);
      expect(scheduler.pendingCount()).toBe(100);
      scheduler.advanceBy(WINDOW_MS);
      expect(attempts.size()).toBe(0);
      expect(scheduler.pendingCount()).toBe(0);
    }
  });

  it('[F01] a limit or a window that is not a whole number above zero is refused', () => {
    const scheduler = createFakeScheduler(START_MS);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createAttemptLimiter({ clock: scheduler, scheduler, limit: bad, windowMs: WINDOW_MS }),
      ).toThrow(RangeError);
      expect(() =>
        createAttemptLimiter({ clock: scheduler, scheduler, limit: 5, windowMs: bad }),
      ).toThrow(RangeError);
    }
    expect(scheduler.pendingCount()).toBe(0);
  });
});
