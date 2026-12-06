import { toPaise, type Paise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import { amountInWords } from './amount.js';

function p(value: number): Paise {
  const result = toPaise(value);
  if (!result.ok) throw new Error(`not paise: ${value}`);
  return result.value;
}

const CASES: readonly (readonly [number, string])[] = [
  [0, 'zero rupees'],
  [1, 'one paisa'],
  [50, 'fifty paise'],
  [99, 'ninety nine paise'],
  [100, 'one rupee'],
  [101, 'one rupee and one paisa'],
  [1900, 'nineteen rupees'],
  [2100, 'twenty one rupees'],
  [12345, 'one hundred twenty three rupees and forty five paise'],
  [86000, 'eight hundred sixty rupees'],
  [90000, 'nine hundred rupees'],
  [114000, 'one thousand one hundred forty rupees'],
  [9999900, 'ninety nine thousand nine hundred ninety nine rupees'],
  [10000000, 'one lakh rupees'],
  [11484000, 'one lakh fourteen thousand eight hundred forty rupees'],
  [999999900, 'ninety nine lakh ninety nine thousand nine hundred ninety nine rupees'],
  [1000000000, 'one crore rupees'],
];

describe('amountInWords', () => {
  it.each(CASES)('[T03] %i paise is spoken as "%s"', (value, words) => {
    expect(amountInWords(p(value))).toBe(words);
  });

  it('[T03] counts crores with the same rules above ninety nine lakh crore', () => {
    expect(amountInWords(p(100_000_000_000_000))).toBe('one lakh crore rupees');
    expect(amountInWords(p(1_000_000_000_000))).toBe('one thousand crore rupees');
  });

  it('[T03] speaks the largest valid amount with no digit', () => {
    const words = amountInWords(p(Number.MAX_SAFE_INTEGER));
    expect(words).toMatch(/^[a-z ]+$/);
    expect(words).toContain('crore');
    expect(words.endsWith('rupees and ninety one paise')).toBe(true);
  });

  it('[T03] never produces a digit, a currency sign, a hyphen or a double space', () => {
    const values = [
      ...CASES.map(([value]) => value),
      ...[2, 7, 10, 11, 19, 20, 21, 55, 100, 199, 1001, 10100, 100100, 100001, 9999999, 10000001],
      ...[123456789, 987654321, 1_234_567_890, 99_999_999_999, 5_000_000_000_001],
      Number.MAX_SAFE_INTEGER,
    ];
    for (const value of values) {
      const words = amountInWords(p(value));
      expect(words).not.toMatch(/[0-9₹-]/);
      expect(words).toBe(words.toLowerCase());
      expect(words).not.toContain('  ');
      expect(words).not.toMatch(/\band\b.*\band\b/);
      expect(words.trim()).toBe(words);
    }
  });

  it('[T03] says "and" only between rupees and paise', () => {
    expect(amountInWords(p(12345))).toBe('one hundred twenty three rupees and forty five paise');
    expect(amountInWords(p(101_000_01))).not.toMatch(/hundred and/);
  });

  it.each([
    ['NaN', Number.NaN],
    ['a negative', -1],
    ['a fraction', 1.5],
    ['an unsafe number', Number.MAX_SAFE_INTEGER + 1],
    ['an infinity', Number.POSITIVE_INFINITY],
  ])('[T03] throws a RangeError for %s', (_name, value) => {
    expect(() => amountInWords(value as Paise)).toThrow(RangeError);
  });

  it('[T03] returns the same text for the same input', () => {
    expect(amountInWords(p(12345))).toBe(amountInWords(p(12345)));
  });
});
