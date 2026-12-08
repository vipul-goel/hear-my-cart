import { describe, expect, it } from 'vitest';

import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import { CODE_SPACE, MAX_CODE_DRAWS, drawFreeCode, formatCode, hasCodeForm } from './codes.js';
import { PAIRING_CODE_DIGITS } from './index.js';
import { scriptedRandom } from './test-support.js';

/** A source that always returns `value` and counts how often it was asked. */
function countingSource(value: number): RandomSource & { draws: () => number } {
  let draws = 0;
  const next = (): number => {
    draws += 1;
    return value;
  };
  return { nextUint32: next, nextInt: () => next(), draws: () => draws };
}

describe('pairing codes', () => {
  it('[T01] a code is six digits drawn below 1 000 000 from the random source, so it may start with 0', () => {
    expect(CODE_SPACE).toBe(1_000_000);
    expect(PAIRING_CODE_DIGITS).toBe(6);
    expect(drawFreeCode(scriptedRandom([42]), new Set())).toBe('000042');
    expect(drawFreeCode(scriptedRandom([0]), new Set())).toBe('000000');
    expect(drawFreeCode(scriptedRandom([999_999]), new Set())).toBe('999999');
    const code = drawFreeCode(createSeededRandom(7), new Set());
    expect(code).toMatch(/^[0-9]{6}$/);
    expect(code).toBe(formatCode(createSeededRandom(7).nextInt(1_000_000)));
  });

  it('[T01] a draw equal to an open code is drawn again', () => {
    expect(drawFreeCode(scriptedRandom([5, 5, 77]), new Set(['000005']))).toBe('000077');
  });

  it('[T01] a source that keeps returning an open code still gives a unique code and returns', () => {
    const open = new Set<string>();
    const random = scriptedRandom([123_456]);
    for (let lane = 0; lane < 50; lane += 1) {
      const code = drawFreeCode(random, open);
      expect(open.has(code)).toBe(false);
      expect(code).toMatch(/^[0-9]{6}$/);
      open.add(code);
    }
    expect(open.size).toBe(50);
    expect([...open].sort().slice(0, 3)).toEqual(['123456', '123457', '123458']);
  });

  it('[T01] a repeating source is drawn from at most a fixed number of times', () => {
    const source = countingSource(5);
    expect(drawFreeCode(source, new Set(['000005']))).toBe('000006');
    expect(source.draws()).toBe(MAX_CODE_DRAWS);
  });

  it('[T01] stepping past 999999 wraps to 000000', () => {
    expect(drawFreeCode(scriptedRandom([999_999]), new Set(['999999']))).toBe('000000');
  });

  it('[T01] when every code is open, drawing stops with an error instead of looping', () => {
    const everyCode = new Set<string>();
    for (let value = 0; value < CODE_SPACE; value += 1) everyCode.add(formatCode(value));
    expect(() => drawFreeCode(scriptedRandom([31_415]), everyCode)).toThrow(RangeError);
  });

  it('[T01] a value outside 0 to 999999 from the source is refused, never padded into a code', () => {
    const broken = (value: number): RandomSource => ({
      nextUint32: () => value,
      nextInt: () => value,
    });
    for (const value of [-1, 1_000_000, 4_294_967_295, 1.5, Number.NaN]) {
      expect(() => drawFreeCode(broken(value), new Set())).toThrow(RangeError);
    }
  });

  it('[T01] an entry has the form of a code only when it is exactly six ASCII digits', () => {
    for (const entry of ['000000', '123456', '999999']) expect(hasCodeForm(entry)).toBe(true);
    for (const entry of [
      '',
      '12345',
      '1234567',
      '12345a',
      ' 123456',
      '123456 ',
      '123456\n',
      '12 456',
      '+12345',
      '-12345',
      '1e5000',
      '12345#',
      '*23456',
      '١٢٣٤٥٦',
      '１２３４５６',
    ]) {
      expect(hasCodeForm(entry)).toBe(false);
    }
  });
});
