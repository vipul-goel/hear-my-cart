/**
 * A source of uniformly distributed integers. Tests and simulations use the seeded source below;
 * production code supplies a cryptographic source behind the same interface.
 */
export interface RandomSource {
  /** A uniformly distributed integer from 0 to 2^32 - 1. */
  nextUint32(): number;
  /**
   * A uniformly distributed integer from 0 to `maxExclusive - 1`, with no modulo bias.
   *
   * @throws RangeError unless `maxExclusive` is an integer from 1 to 2^32.
   */
  nextInt(maxExclusive: number): number;
}

const UINT32_RANGE = 2 ** 32;

/** The largest bound `nextInt` accepts. */
export const MAX_RANDOM_BOUND = UINT32_RANGE;

/**
 * Draws an unbiased integer below `maxExclusive` from a source of uniform 32-bit values. Draws at
 * or above the largest multiple of `maxExclusive` that fits in 2^32 are rejected and redrawn, so
 * every result is equally likely. Shared by every `RandomSource` implementation.
 *
 * @throws RangeError unless `maxExclusive` is an integer from 1 to 2^32.
 */
export function uniformIntBelow(nextUint32: () => number, maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > UINT32_RANGE) {
    throw new RangeError(
      `A random bound must be an integer from 1 to 2^32; got ${String(maxExclusive)}.`,
    );
  }
  // Values are exact: every operand is an integer no larger than 2^32.
  const limit = UINT32_RANGE - (UINT32_RANGE % maxExclusive);
  for (;;) {
    const draw = nextUint32();
    if (draw < limit) return draw % maxExclusive;
  }
}

/**
 * A deterministic source using the mulberry32 generator: a 32-bit state advanced by the constant
 * 0x6D2B79F5 and mixed with `Math.imul`, shifts and `>>> 0`. Integer arithmetic only. The same seed
 * always gives the same sequence. Not suitable for anything a guesser must not predict.
 *
 * @param seed an integer from 0 to 2^32 - 1.
 * @throws RangeError for any other seed.
 */
export function createSeededRandom(seed: number): RandomSource {
  if (!Number.isInteger(seed) || seed < 0 || seed >= UINT32_RANGE) {
    throw new RangeError(
      `A random seed must be an integer from 0 to 2^32 - 1; got ${String(seed)}.`,
    );
  }
  let state = seed >>> 0;

  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };

  return {
    nextUint32,
    nextInt: (maxExclusive) => uniformIntBelow(nextUint32, maxExclusive),
  };
}
