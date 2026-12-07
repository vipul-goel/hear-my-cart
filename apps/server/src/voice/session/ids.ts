/*
 * Short identifiers for what one call creates: utterances and confirmations. Each is a prefix
 * of lower-case letters followed by a count written in letters (a, b, ..., z, aa, ab, ...). An id
 * holds no digit and nothing the caller said or pressed, so it is safe to log.
 */

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const PREFIX = /^[a-z]{1,4}$/;

/** The letters that spell `count` in bijective base 26: one is `a`, 26 is `z`, 27 is `aa`. */
export function lettersFor(count: number): string {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError('A count must be a whole number of one or more.');
  }
  let rest = count;
  let out = '';
  while (rest > 0) {
    rest -= 1;
    out = LETTERS.charAt(rest % LETTERS.length) + out;
    rest = Math.floor(rest / LETTERS.length);
  }
  return out;
}

/** A source of ids for one call: `prefix` followed by the letters of one, two, three and so on. */
export function createIdSequence(prefix: string): () => string {
  if (!PREFIX.test(prefix)) {
    throw new RangeError('An id prefix is one to four lower-case letters.');
  }
  let count = 0;
  return () => {
    count += 1;
    return prefix + lettersFor(count);
  };
}
