import { ActionIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createActionIdSource } from './action-ids.js';

describe('[F09] action IDs', () => {
  it('[F09] every ID is new, URL-safe and passes the protocol schema', () => {
    let draw = 0;
    const next = createActionIdSource((length) => {
      draw += 1;
      return Uint8Array.from({ length }, (_, index) => (draw * 31 + index * 7) % 256);
    });
    const ids = Array.from({ length: 300 }, () => next());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(ActionIdSchema.safeParse(id).success).toBe(true);
      expect(id).toMatch(/^[A-Za-z0-9_-]{23,64}$/);
    }
  });

  it('[F09] never gives the same ID twice, even when the random source repeats itself', () => {
    const next = createActionIdSource((length) => new Uint8Array(length));
    const ids = Array.from({ length: 100 }, () => next());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('[F09] draws fresh random bytes for each ID', () => {
    const lengths: number[] = [];
    const next = createActionIdSource((length) => {
      lengths.push(length);
      return new Uint8Array(length);
    });
    next();
    next();
    expect(lengths).toEqual([22, 22]);
  });

  it('[F09] refuses a random source that gives too few bytes', () => {
    const next = createActionIdSource(() => new Uint8Array(4));
    expect(() => next()).toThrow();
  });
});
