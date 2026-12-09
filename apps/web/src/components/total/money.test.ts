import { describe, expect, it } from 'vitest';

import { formatRupees } from './money.js';

describe('formatRupees', () => {
  it('[F09] shows whole paise as rupees and paise', () => {
    expect(formatRupees(0)).toBe('₹0.00');
    expect(formatRupees(5)).toBe('₹0.05');
    expect(formatRupees(50)).toBe('₹0.50');
    expect(formatRupees(100)).toBe('₹1.00');
    expect(formatRupees(4000)).toBe('₹40.00');
    expect(formatRupees(24050)).toBe('₹240.50');
  });

  it('[F09] groups the digits the Indian way: thousands, then lakhs and crores', () => {
    expect(formatRupees(99_999)).toBe('₹999.99');
    expect(formatRupees(100_000)).toBe('₹1,000.00');
    expect(formatRupees(114_000)).toBe('₹1,140.00');
    expect(formatRupees(10_000_000)).toBe('₹1,00,000.00');
    expect(formatRupees(12_345_678)).toBe('₹1,23,456.78');
    expect(formatRupees(1_234_567_890)).toBe('₹1,23,45,678.90');
    expect(formatRupees(Number.MAX_SAFE_INTEGER)).toBe('₹9,00,71,99,25,47,409.91');
  });

  it('[F09] shows the checkpoint totals of the sample basket', () => {
    expect(formatRupees(114_000)).toBe('₹1,140.00');
    expect(formatRupees(110_000)).toBe('₹1,100.00');
    expect(formatRupees(90_000)).toBe('₹900.00');
    expect(formatRupees(86_000)).toBe('₹860.00');
  });

  it('[F09] refuses an amount that is not a whole, non-negative number of paise', () => {
    const invalid = [
      -1,
      0.5,
      1140.25,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const amount of invalid) {
      expect(() => formatRupees(amount), String(amount)).toThrow(RangeError);
    }
  });
});
