import { describe, expect, it } from 'vitest';

import type { SessionPrompts } from '../session/types.js';
import { readbackStoppedTryAgain, sessionPrompts } from './session-prompts.js';

describe('sessionPrompts', () => {
  it('[F05] satisfies the session prompt interface with all three lines', () => {
    const prompts: SessionPrompts = sessionPrompts;
    for (const line of [
      prompts.consentUncertain(),
      prompts.readbackStopped(),
      prompts.feedLoss(),
    ]) {
      expect(line.length).toBeGreaterThan(0);
    }
  });

  it('[F05] the uncertain-consent line says nothing was sent and that it will be read again', () => {
    const text = sessionPrompts.consentUncertain();
    expect(text).toContain('nothing was sent');
    expect(text).toContain('read it again');
  });

  it('[F05] the stopped-readback line says nothing was sent and names 7 and 2', () => {
    const text = sessionPrompts.readbackStopped();
    expect(text).toContain('nothing was sent');
    expect(text).toContain('Press 7 to hear the request again');
    expect(text).toContain('2 to cancel it');
    expect(text).toContain('hash key');
  });

  it('[F05] the feed-loss line gives no bill details', () => {
    const text = sessionPrompts.feedLoss();
    expect(text).toContain('cannot give current bill details');
    expect(text).not.toMatch(/rupee|paise|paisa/i);
  });

  it('[F05] each line is the same text every time', () => {
    expect(sessionPrompts.consentUncertain()).toBe(sessionPrompts.consentUncertain());
    expect(sessionPrompts.readbackStopped()).toBe(sessionPrompts.readbackStopped());
    expect(sessionPrompts.feedLoss()).toBe(sessionPrompts.feedLoss());
  });
});

describe('readbackStoppedTryAgain', () => {
  it('[F05] the stopped-readback line for while the bill cannot be checked says nothing was sent and names 7 to try again, 2 to cancel it and the hash key, word for word', () => {
    expect(readbackStoppedTryAgain()).toBe(
      'The message was interrupted three times, so nothing was sent. Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.',
    );
  });

  it('[F05] it differs from the stopped-readback line only in what 7 does', () => {
    expect(readbackStoppedTryAgain().replace('7 to try again', '7 to hear the request again')).toBe(
      sessionPrompts.readbackStopped(),
    );
  });

  it('[F05] it is the same text every time', () => {
    expect(readbackStoppedTryAgain()).toBe(readbackStoppedTryAgain());
  });
});
