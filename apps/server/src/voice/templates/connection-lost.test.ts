import { describe, expect, it } from 'vitest';

import { connectionLost } from './connection-lost.js';

describe('[F08] the line said when the relay session failed during a call', () => {
  it('[F08] is exactly these words', () => {
    expect(connectionLost()).toBe(
      'This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.',
    );
  });

  it('[F08] names no amount, item, digit or key, and returns the same text each time', () => {
    const text = connectionLost();
    expect(text).not.toMatch(/rupee|paise|paisa|₹/i);
    expect(text).not.toMatch(/[0-9*#]/);
    expect(connectionLost()).toBe(text);
  });
});
