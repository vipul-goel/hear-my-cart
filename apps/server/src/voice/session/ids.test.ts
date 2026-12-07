import { describe, expect, it } from 'vitest';

import { createIdSequence, lettersFor } from './ids.js';

describe('[T15] call-scoped ids', () => {
  it('[T15] counts in letters only', () => {
    expect(lettersFor(1)).toBe('a');
    expect(lettersFor(26)).toBe('z');
    expect(lettersFor(27)).toBe('aa');
    expect(lettersFor(28)).toBe('ab');
    expect(lettersFor(26 * 27)).toBe('zz');
    expect(lettersFor(26 * 27 + 1)).toBe('aaa');
  });

  it('[T15] gives unique ids with no digit and a short length', () => {
    const next = createIdSequence('u');
    const seen = new Set<string>();
    for (let index = 0; index < 2000; index += 1) {
      const id = next();
      expect(id).toMatch(/^u[a-z]{1,4}$/);
      seen.add(id);
    }
    expect(seen.size).toBe(2000);
  });

  it('[T15] refuses a prefix that is not a few lower-case letters', () => {
    expect(() => createIdSequence('')).toThrow(RangeError);
    expect(() => createIdSequence('u1')).toThrow(RangeError);
    expect(() => createIdSequence('abcde')).toThrow(RangeError);
    expect(() => lettersFor(0)).toThrow(RangeError);
  });
});
