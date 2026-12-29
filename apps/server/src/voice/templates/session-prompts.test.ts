import { describe, expect, it } from 'vitest';

import type { SessionPrompts } from '../session/types.js';
import { readbackStoppedTryAgain, sessionPrompts } from './session-prompts.js';

describe('sessionPrompts', () => {
  it('[F05] satisfies the session prompt interface with every line', () => {
    const prompts: SessionPrompts = sessionPrompts;
    for (const line of [
      prompts.consentUncertain(),
      prompts.answerNotCounted('draft'),
      prompts.answerNotCounted('withdrawal'),
      prompts.yesOrNo?.() ?? '',
      prompts.stillUncertain?.('draft') ?? '',
      prompts.stillUncertain?.('withdrawal') ?? '',
      prompts.readbackStopped(),
      prompts.feedLoss(),
    ]) {
      expect(line.length).toBeGreaterThan(0);
    }
  });

  it('[T06] the lines for a yes that did not count say of a draft that nothing was sent, and of an offer that nothing was withdrawn, word for word', () => {
    expect(sessionPrompts.answerNotCounted('draft')).toBe(
      'Nothing was sent yet. Let me ask again.',
    );
    expect(sessionPrompts.answerNotCounted('withdrawal')).toBe(
      'Your request was not withdrawn yet. Let me ask again.',
    );
  });

  it('[F05] the line after a silence asks for a yes or a no and nothing else, word for word', () => {
    expect(sessionPrompts.yesOrNo()).toBe('Please say yes or no.');
  });

  it('[T06] the lines for when it still cannot be told whether the question was heard say what cannot be done, word for word, and invite no key', () => {
    expect(sessionPrompts.stillUncertain('draft')).toBe(
      'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
    );
    expect(sessionPrompts.stillUncertain('withdrawal')).toBe(
      'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
    );
    for (const subject of ['draft', 'withdrawal'] as const) {
      expect(sessionPrompts.stillUncertain(subject)).not.toMatch(/press|key|\d/iu);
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
    expect(sessionPrompts.yesOrNo()).toBe(sessionPrompts.yesOrNo());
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
