import { err, ok, type Result } from '../kernel/index.js';

declare const paiseBrand: unique symbol;

/**
 * An amount of money as a whole number of paise: an integer from zero to
 * `Number.MAX_SAFE_INTEGER`. Obtain one from `toPaise`; arithmetic below keeps the brand.
 * Conversion to rupees or words happens only in the speech templates and on the screen.
 */
export type Paise = number & { readonly [paiseBrand]: true };

/** Why a money operation was refused. */
export type MoneyErrorCode =
  /** The value is not of type number. */
  | 'not-a-number'
  /** The value is NaN or an infinity. */
  | 'not-finite'
  /** The value has a fractional part. */
  | 'not-integer'
  /** The value, or the result of a subtraction, is below zero. */
  | 'negative'
  /** The value or the result is above `Number.MAX_SAFE_INTEGER`. */
  | 'unsafe'
  /** A quantity is not a whole number (including NaN, infinities and non-numbers). */
  | 'quantity-not-integer'
  /** A quantity is a whole number outside `MIN_QUANTITY` to `MAX_QUANTITY`. */
  | 'quantity-out-of-range';

export interface MoneyError {
  readonly code: MoneyErrorCode;
}

/** The smallest quantity a line may hold. Zero marks a removed line. */
export const MIN_QUANTITY = 0;
/** The largest quantity a line may hold. */
export const MAX_QUANTITY = 99;

/** Zero paise. */
export const ZERO_PAISE = 0 as Paise;

const fail = (code: MoneyErrorCode): Result<never, MoneyError> => err({ code });

/**
 * Checks that `value` is an amount of money and returns it as `Paise`. Nothing is rounded or
 * coerced: strings, NaN, infinities, fractions, negatives and values above
 * `Number.MAX_SAFE_INTEGER` are refused. Negative zero is accepted as zero and returned as
 * positive zero, since it is the same amount.
 */
export function toPaise(value: unknown): Result<Paise, MoneyError> {
  if (typeof value !== 'number') return fail('not-a-number');
  if (!Number.isFinite(value)) return fail('not-finite');
  if (!Number.isInteger(value)) return fail('not-integer');
  if (value < 0) return fail('negative');
  if (!Number.isSafeInteger(value)) return fail('unsafe');
  return ok((value === 0 ? 0 : value) as Paise);
}

/** True when `value` is a valid amount of paise. Negative zero counts as zero. */
export function isPaise(value: unknown): value is Paise {
  return toPaise(value).ok;
}

/**
 * Checks that `value` is a line quantity: an integer from `MIN_QUANTITY` to `MAX_QUANTITY`.
 * Negative zero is accepted as zero.
 */
export function toQuantity(value: unknown): Result<number, MoneyError> {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fail('quantity-not-integer');
  if (value < MIN_QUANTITY || value > MAX_QUANTITY) return fail('quantity-out-of-range');
  return ok(value === 0 ? 0 : value);
}

/** Adds two amounts. Refuses an invalid operand or a sum above `Number.MAX_SAFE_INTEGER`. */
export function addPaise(a: Paise, b: Paise): Result<Paise, MoneyError> {
  const left = toPaise(a);
  if (!left.ok) return left;
  const right = toPaise(b);
  if (!right.ok) return right;
  // Both operands are safe, so a true sum above the safe range is never rounded back into it.
  const sum = left.value + right.value;
  if (!Number.isSafeInteger(sum)) return fail('unsafe');
  return ok(sum as Paise);
}

/** Adds a list of amounts; an empty list totals zero. Refuses as `addPaise` does. */
export function sumPaise(amounts: readonly Paise[]): Result<Paise, MoneyError> {
  let total: Paise = ZERO_PAISE;
  for (const amount of amounts) {
    const next = addPaise(total, amount);
    if (!next.ok) return next;
    total = next.value;
  }
  return ok(total);
}

/**
 * The extended price of a line: `unitPrice × quantity`. The quantity must be an integer from
 * `MIN_QUANTITY` to `MAX_QUANTITY`. Refuses an invalid operand or a product above
 * `Number.MAX_SAFE_INTEGER`.
 */
export function multiplyPaise(unitPrice: Paise, quantity: number): Result<Paise, MoneyError> {
  const price = toPaise(unitPrice);
  if (!price.ok) return price;
  const count = toQuantity(quantity);
  if (!count.ok) return count;
  // A true product above the safe range is never rounded back into it.
  const product = price.value * count.value;
  if (!Number.isSafeInteger(product)) return fail('unsafe');
  return ok(product as Paise);
}

/**
 * Takes `b` from `a`, as when a line discount is applied. A line's net amount is never negative,
 * so a result below zero is refused with `negative`.
 */
export function subtractPaise(a: Paise, b: Paise): Result<Paise, MoneyError> {
  const left = toPaise(a);
  if (!left.ok) return left;
  const right = toPaise(b);
  if (!right.ok) return right;
  const difference = left.value - right.value;
  if (difference < 0) return fail('negative');
  return ok(difference as Paise);
}
