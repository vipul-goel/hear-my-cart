import { describe, expect, it } from 'vitest';

import { welcome, welcomeChoices } from './welcome.js';

describe('welcome', () => {
  it('[F01] says it is an automated AI assistant and that the store is a simulation', () => {
    const text = welcome();
    expect(text).toContain('automated AI assistant');
    expect(text).toContain('simulation');
  });

  it('[F01] asks the caller not to say personal or payment details', () => {
    expect(welcome()).toContain('do not say personal or payment details');
  });

  it('[F01] offers 1, 2 and 0', () => {
    const text = welcome();
    expect(text).toContain('Press 1 for a solo demo');
    expect(text).toContain('2 for a staffed checkout');
    expect(text).toContain('Press 0 to hear these choices again');
  });

  it('[F01] names no item or amount', () => {
    const text = welcome();
    expect(text).not.toMatch(/rupee|paise|paisa|₹/i);
    expect(text.replace(/Press [012]|, or 2|2 for/g, '')).not.toMatch(/[0-9]/);
  });

  it('[F01] the choices repeat the same offer and end the welcome', () => {
    expect(welcomeChoices()).toBe(
      'Press 1 for a solo demo, or 2 for a staffed checkout. Press 0 to hear these choices again.',
    );
    expect(welcome().endsWith(welcomeChoices())).toBe(true);
  });

  it('[F01] returns the same text each time', () => {
    expect(welcome()).toBe(welcome());
    expect(welcomeChoices()).toBe(welcomeChoices());
  });
});
