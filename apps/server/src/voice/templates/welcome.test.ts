import { describe, expect, it } from 'vitest';

import { WELCOME_CHOICE_KEYS, welcome, welcomeChoices } from './welcome.js';

describe('welcome', () => {
  it('[F01] says it is an automated AI assistant and that the store is a simulation', () => {
    const text = welcome();
    expect(text).toContain('automated AI assistant');
    expect(text).toContain('simulation');
  });

  it('[F01] asks the caller not to say personal or payment details', () => {
    expect(welcome()).toContain('do not say personal or payment details');
  });

  it('[F01] the first three sentences are the disclosure, word for word, with the choices or without', () => {
    const disclosure =
      'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call.';
    expect(welcome(false)).toBe(disclosure);
    expect(welcome()).toBe(`${disclosure} ${welcomeChoices()}`);
  });

  it('[F01] offers the two words to say, and no key', () => {
    const text = welcome();
    expect(text).toContain('To try the demo, say demo.');
    expect(text).toContain('If you have a code from the cashier, say code.');
    expect(text).not.toMatch(/\bpress\b|\bkeypad\b|\bstar\b/i);
  });

  it('[F01] names no item or amount', () => {
    const text = welcome();
    expect(text).not.toMatch(/rupee|paise|paisa|₹/i);
    expect(text).not.toMatch(/[0-9]/);
  });

  it('[F01] the choices repeat the same offer and end the welcome', () => {
    expect(welcomeChoices()).toBe(
      'To try the demo, say demo. If you have a code from the cashier, say code.',
    );
    expect(welcome().endsWith(welcomeChoices())).toBe(true);
  });

  it('[F01] the choices with the keys are the same choices, then 1 and 2', () => {
    expect(welcomeChoices(true)).toBe(
      'To try the demo, say demo. If you have a code from the cashier, say code. You can also press 1 for the demo, or 2 if you have a code.',
    );
    expect(welcomeChoices(true)).toBe(`${welcomeChoices()} ${WELCOME_CHOICE_KEYS}`);
  });

  it('[F01] returns the same text each time', () => {
    expect(welcome()).toBe(welcome());
    expect(welcomeChoices()).toBe(welcomeChoices());
  });
});
