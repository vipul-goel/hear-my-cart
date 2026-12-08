import { PairingCodeSchema, type PairingCode } from '@hear-my-cart/contracts';
import type { RandomSource } from '../kernel/index.js';
import { PAIRING_CODE_DIGITS } from './api.js';

/** How many codes there are: every string of `PAIRING_CODE_DIGITS` digits, 000000 included. */
export const CODE_SPACE = 10 ** PAIRING_CODE_DIGITS;

/**
 * How many random draws issuing makes before it stops drawing. A fair source almost never needs a
 * second draw; only a source that keeps returning codes already open gets past this many.
 */
export const MAX_CODE_DRAWS = 8;

/** A whole number below `CODE_SPACE` written as a code, padded with leading zeros. */
export function formatCode(value: number): PairingCode {
  return String(value).padStart(PAIRING_CODE_DIGITS, '0');
}

/** True when an entry has the form of a code: exactly six ASCII digits and nothing else. */
export function hasCodeForm(entry: string): boolean {
  return PairingCodeSchema.safeParse(entry).success;
}

function drawValue(random: RandomSource): number {
  const value = random.nextInt(CODE_SPACE);
  if (!Number.isSafeInteger(value) || value < 0 || value >= CODE_SPACE) {
    throw new RangeError(
      `The random source must return a whole number below ${String(CODE_SPACE)}; got ${String(value)}.`,
    );
  }
  return value;
}

/**
 * Draws a code equal to no open code. It draws from `random` up to `MAX_CODE_DRAWS` times; if every
 * draw was already open, it steps forward from the last draw, wrapping from 999999 to 000000, to
 * the first free code. While fewer than `CODE_SPACE` codes are open one is always free, so this
 * returns after at most `MAX_CODE_DRAWS` draws and `CODE_SPACE` steps.
 *
 * @throws RangeError when the source returns a value outside 0 to 999999, or when every code is
 *   open, which no number of lanes reaches in practice.
 */
export function drawFreeCode(random: RandomSource, open: ReadonlySet<PairingCode>): PairingCode {
  let value = drawValue(random);
  for (let draw = 1; draw < MAX_CODE_DRAWS && open.has(formatCode(value)); draw += 1) {
    value = drawValue(random);
  }
  for (let step = 0; step < CODE_SPACE; step += 1) {
    const code = formatCode((value + step) % CODE_SPACE);
    if (!open.has(code)) return code;
  }
  throw new RangeError('Every pairing code is open, so no code can be issued.');
}
