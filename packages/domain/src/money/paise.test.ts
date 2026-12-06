import { describe, expect, it } from 'vitest';

import type { Result } from '../kernel/index.js';
import {
  MAX_QUANTITY,
  MIN_QUANTITY,
  ZERO_PAISE,
  addPaise,
  isPaise,
  multiplyPaise,
  subtractPaise,
  sumPaise,
  toPaise,
  toQuantity,
  type MoneyError,
  type MoneyErrorCode,
  type Paise,
} from './index.js';

function unwrap<T>(result: Result<T, MoneyError>): T {
  if (!result.ok) throw new Error(`unexpected money error: ${result.error.code}`);
  return result.value;
}

function codeOf<T>(result: Result<T, MoneyError>): MoneyErrorCode | undefined {
  return result.ok ? undefined : result.error.code;
}

const p = (value: number): Paise => unwrap(toPaise(value));

/** Bypasses validation, to prove that the operations re-check their operands. */
const unchecked = (value: number): Paise => value as Paise;

describe('paise validation', () => {
  it('[T03] accepts whole paise from zero to the largest safe integer', () => {
    for (const value of [0, 1, 4000, 114_000, Number.MAX_SAFE_INTEGER]) {
      expect(toPaise(value)).toEqual({ ok: true, value });
      expect(isPaise(value)).toBe(true);
    }
  });

  it('[T03] treats negative zero as zero', () => {
    const result = toPaise(-0);
    expect(result.ok).toBe(true);
    expect(Object.is(unwrap(result), 0)).toBe(true);
    expect(isPaise(-0)).toBe(true);
  });

  it('[T03] rejects fractions, negatives, NaN, infinities, unsafe values and non-numbers', () => {
    const cases: [unknown, MoneyErrorCode][] = [
      [0.5, 'not-integer'],
      [1.25, 'not-integer'],
      [-1, 'negative'],
      [-1.5, 'not-integer'],
      [Number.NaN, 'not-finite'],
      [Number.POSITIVE_INFINITY, 'not-finite'],
      [Number.NEGATIVE_INFINITY, 'not-finite'],
      [Number.MAX_SAFE_INTEGER + 1, 'unsafe'],
      [1e300, 'unsafe'],
      ['100', 'not-a-number'],
      ['abc', 'not-a-number'],
      [100n, 'not-a-number'],
      [null, 'not-a-number'],
      [undefined, 'not-a-number'],
      [{ valueOf: () => 100 }, 'not-a-number'],
    ];
    for (const [value, code] of cases) {
      expect(toPaise(value)).toEqual({ ok: false, error: { code } });
      expect(isPaise(value)).toBe(false);
    }
  });
});

describe('quantity validation', () => {
  it('[T03] exports the quantity bounds 0 and 99', () => {
    expect(MIN_QUANTITY).toBe(0);
    expect(MAX_QUANTITY).toBe(99);
  });

  it('[T03] accepts integers from 0 to 99 and rejects everything else', () => {
    for (const value of [0, 1, 50, 99]) expect(toQuantity(value)).toEqual({ ok: true, value });
    expect(codeOf(toQuantity(-1))).toBe('quantity-out-of-range');
    expect(codeOf(toQuantity(100))).toBe('quantity-out-of-range');
    expect(codeOf(toQuantity(1.5))).toBe('quantity-not-integer');
    expect(codeOf(toQuantity(Number.NaN))).toBe('quantity-not-integer');
    expect(codeOf(toQuantity(Number.POSITIVE_INFINITY))).toBe('quantity-not-integer');
    expect(codeOf(toQuantity('2'))).toBe('quantity-not-integer');
  });
});

describe('paise arithmetic', () => {
  it('[T03] adds amounts exactly', () => {
    expect(addPaise(p(24_000), p(40_000))).toEqual({ ok: true, value: 64_000 });
    expect(addPaise(ZERO_PAISE, ZERO_PAISE)).toEqual({ ok: true, value: 0 });
    expect(addPaise(p(Number.MAX_SAFE_INTEGER - 1), p(1))).toEqual({
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    });
  });

  it('[T03] rejects a sum that overflows the safe range', () => {
    expect(codeOf(addPaise(p(Number.MAX_SAFE_INTEGER), p(1)))).toBe('unsafe');
    expect(codeOf(addPaise(p(Number.MAX_SAFE_INTEGER), p(Number.MAX_SAFE_INTEGER)))).toBe('unsafe');
    expect(codeOf(sumPaise([p(Number.MAX_SAFE_INTEGER - 5), p(3), p(3)]))).toBe('unsafe');
  });

  it('[T03] sums a list, and an empty list totals zero', () => {
    expect(sumPaise([])).toEqual({ ok: true, value: 0 });
    expect(sumPaise([p(1), p(2), p(3)])).toEqual({ ok: true, value: 6 });
  });

  it('[T03] multiplies a unit price by a quantity from 0 to 99', () => {
    expect(multiplyPaise(p(24_000), 2)).toEqual({ ok: true, value: 48_000 });
    expect(multiplyPaise(p(24_000), 0)).toEqual({ ok: true, value: 0 });
    expect(multiplyPaise(p(26_000), 99)).toEqual({ ok: true, value: 2_574_000 });
  });

  it('[T03] rejects quantities -1, 100 and 1.5, and a product that overflows', () => {
    expect(codeOf(multiplyPaise(p(10_000), -1))).toBe('quantity-out-of-range');
    expect(codeOf(multiplyPaise(p(10_000), 100))).toBe('quantity-out-of-range');
    expect(codeOf(multiplyPaise(p(10_000), 1.5))).toBe('quantity-not-integer');
    expect(codeOf(multiplyPaise(p(10_000), Number.NaN))).toBe('quantity-not-integer');
    expect(codeOf(multiplyPaise(p(Number.MAX_SAFE_INTEGER), 2))).toBe('unsafe');
    expect(codeOf(multiplyPaise(p(Math.floor(Number.MAX_SAFE_INTEGER / 99) + 1), 99))).toBe(
      'unsafe',
    );
    expect(multiplyPaise(p(Math.floor(Number.MAX_SAFE_INTEGER / 99)), 99).ok).toBe(true);
  });

  it('[T03] subtracts a discount, and rejects a result below zero', () => {
    expect(subtractPaise(p(40_000), p(4000))).toEqual({ ok: true, value: 36_000 });
    expect(subtractPaise(p(4000), p(4000))).toEqual({ ok: true, value: 0 });
    expect(codeOf(subtractPaise(p(3999), p(4000)))).toBe('negative');
    expect(codeOf(subtractPaise(ZERO_PAISE, p(4000)))).toBe('negative');
  });

  it('[T03] re-checks operands that did not come from validation', () => {
    expect(codeOf(addPaise(unchecked(0.5), p(1)))).toBe('not-integer');
    expect(codeOf(addPaise(p(1), unchecked(-1)))).toBe('negative');
    expect(codeOf(sumPaise([p(1), unchecked(Number.NaN)]))).toBe('not-finite');
    expect(codeOf(multiplyPaise(unchecked(Number.POSITIVE_INFINITY), 1))).toBe('not-finite');
    expect(codeOf(subtractPaise(unchecked(Number.MAX_SAFE_INTEGER + 1), p(1)))).toBe('unsafe');
  });
});

describe('sample basket arithmetic', () => {
  // Unit prices in paise and starting quantities, typed in from the specification. Filter coffee
  // has a price but is not in the starting basket.
  const instantCoffee = p(24_000);
  const rice = p(40_000);
  const bread = p(10_000);
  const tea = p(16_000);
  const filterCoffee = p(26_000);
  const riceDiscount = p(4000);

  const total = (
    lines: readonly { unitPrice: Paise; quantity: number; discount: Paise }[],
  ): Paise =>
    unwrap(
      sumPaise(
        lines.map((line) =>
          unwrap(
            subtractPaise(unwrap(multiplyPaise(line.unitPrice, line.quantity)), line.discount),
          ),
        ),
      ),
    );

  const basket = (coffeeQuantity: number, appliedRiceDiscount: Paise) => [
    { unitPrice: instantCoffee, quantity: coffeeQuantity, discount: ZERO_PAISE },
    { unitPrice: rice, quantity: 1, discount: appliedRiceDiscount },
    { unitPrice: bread, quantity: 1, discount: ZERO_PAISE },
    { unitPrice: tea, quantity: 1, discount: ZERO_PAISE },
  ];

  it('[T03] the sample basket totals exactly 114000 paise', () => {
    expect(total(basket(2, ZERO_PAISE))).toBe(114_000);
  });

  it('[T03] one coffee removed totals 90000, then the rice offer totals 86000', () => {
    expect(total(basket(1, ZERO_PAISE))).toBe(90_000);
    expect(total(basket(1, riceDiscount))).toBe(86_000);
  });

  it('[T03] with the rice offer first, the intermediate total is 110000', () => {
    expect(total(basket(2, riceDiscount))).toBe(110_000);
    expect(total(basket(1, riceDiscount))).toBe(86_000);
  });

  it('[T03] filter coffee at quantity zero adds nothing', () => {
    const withFilter = [
      ...basket(2, ZERO_PAISE),
      { unitPrice: filterCoffee, quantity: 0, discount: ZERO_PAISE },
    ];
    expect(total(withFilter)).toBe(114_000);
  });
});
