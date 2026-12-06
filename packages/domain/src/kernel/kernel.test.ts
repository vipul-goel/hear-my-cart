import { describe, expect, it } from 'vitest';

import {
  MAX_RANDOM_BOUND,
  assertValidDelayMs,
  createSeededRandom,
  err,
  isValidDelayMs,
  ok,
  uniformIntBelow,
  type Result,
} from './index.js';

describe('Result', () => {
  it('[F06] ok and err build the two arms of a discriminated union', () => {
    const good: Result<number, string> = ok(5);
    const bad: Result<number, string> = err('refused');

    expect(good).toEqual({ ok: true, value: 5 });
    expect(bad).toEqual({ ok: false, error: 'refused' });

    const read = (result: Result<number, string>): string =>
      result.ok ? `value ${String(result.value)}` : `error ${result.error}`;
    expect(read(good)).toBe('value 5');
    expect(read(bad)).toBe('error refused');
  });
});

describe('timer delays', () => {
  it('[F06] accepts whole milliseconds from zero to the largest safe integer', () => {
    for (const delay of [0, 1, 45_000, Number.MAX_SAFE_INTEGER]) {
      expect(isValidDelayMs(delay)).toBe(true);
      expect(() => assertValidDelayMs(delay)).not.toThrow();
    }
  });

  it('[F06] rejects negative, fractional, NaN, infinite and unsafe delays with a RangeError', () => {
    for (const delay of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(isValidDelayMs(delay)).toBe(false);
      expect(() => assertValidDelayMs(delay)).toThrow(RangeError);
    }
  });
});

describe('seeded random source', () => {
  it('[F01] the same seed gives the same sequence', () => {
    const first = createSeededRandom(20_240_601);
    const second = createSeededRandom(20_240_601);
    const a = Array.from({ length: 50 }, () => first.nextUint32());
    const b = Array.from({ length: 50 }, () => second.nextUint32());
    expect(a).toEqual(b);

    const third = createSeededRandom(7);
    const fourth = createSeededRandom(7);
    const c = Array.from({ length: 50 }, () => third.nextInt(10));
    const d = Array.from({ length: 50 }, () => fourth.nextInt(10));
    expect(c).toEqual(d);
  });

  it('[F01] different seeds give different sequences', () => {
    const zero = createSeededRandom(0);
    const one = createSeededRandom(1);
    const a = Array.from({ length: 10 }, () => zero.nextUint32());
    const b = Array.from({ length: 10 }, () => one.nextUint32());
    expect(a).not.toEqual(b);
  });

  it('[F01] produces unsigned 32-bit integers', () => {
    const random = createSeededRandom(123);
    for (let i = 0; i < 1000; i += 1) {
      const value = random.nextUint32();
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(2 ** 32);
    }
  });

  it('[F01] nextInt stays inside the bound and reaches every value', () => {
    const random = createSeededRandom(99);
    const counts = new Array<number>(6).fill(0);
    const draws = 6000;
    for (let i = 0; i < draws; i += 1) {
      const value = random.nextInt(6);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(6);
      counts[value] = (counts[value] ?? 0) + 1;
    }
    // Deterministic for this seed; each face is near 1000 of 6000.
    for (const count of counts) {
      expect(count).toBeGreaterThan(850);
      expect(count).toBeLessThan(1150);
    }
  });

  it('[F01] a bound of one always gives zero, and the largest bound is accepted', () => {
    const random = createSeededRandom(5);
    for (let i = 0; i < 20; i += 1) expect(random.nextInt(1)).toBe(0);
    const value = random.nextInt(MAX_RANDOM_BOUND);
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeLessThan(MAX_RANDOM_BOUND);
  });

  it('[F01] draws in the biased tail are rejected and redrawn', () => {
    // For a bound of 3, 2^32 leaves a remainder of 1, so the single largest draw is rejected.
    const script = [2 ** 32 - 1, 5];
    let calls = 0;
    const next = (): number => {
      const value = script[calls];
      calls += 1;
      if (value === undefined) throw new Error('script exhausted');
      return value;
    };
    expect(uniformIntBelow(next, 3)).toBe(2);
    expect(calls).toBe(2);

    // For a bound of 6, the largest accepted draw is the last one below 2^32 - (2^32 mod 6).
    const limit = 2 ** 32 - (2 ** 32 % 6);
    const tail = [limit, limit + 1, limit - 1];
    let tailCalls = 0;
    const nextTail = (): number => {
      const value = tail[tailCalls];
      tailCalls += 1;
      if (value === undefined) throw new Error('script exhausted');
      return value;
    };
    expect(uniformIntBelow(nextTail, 6)).toBe((limit - 1) % 6);
    expect(tailCalls).toBe(3);
  });

  it('[F01] rejects invalid bounds with a RangeError', () => {
    const random = createSeededRandom(1);
    for (const bound of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_RANDOM_BOUND + 1]) {
      expect(() => random.nextInt(bound)).toThrow(RangeError);
    }
  });

  it('[F01] rejects invalid seeds with a RangeError', () => {
    for (const seed of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32]) {
      expect(() => createSeededRandom(seed)).toThrow(RangeError);
    }
    expect(() => createSeededRandom(0)).not.toThrow();
    expect(() => createSeededRandom(2 ** 32 - 1)).not.toThrow();
  });
});
