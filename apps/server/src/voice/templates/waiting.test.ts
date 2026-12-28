import { describe, expect, it } from 'vitest';

import { oneMoment } from './waiting.js';

describe('oneMoment', () => {
  it('[F08] the waiting line is "One moment.", word for word, every time', () => {
    expect(oneMoment()).toBe('One moment.');
    expect(oneMoment()).toBe(oneMoment());
  });

  it('[F08] the waiting line holds no digit and names no key', () => {
    expect(oneMoment()).not.toMatch(/\d|press|key/iu);
  });
});
