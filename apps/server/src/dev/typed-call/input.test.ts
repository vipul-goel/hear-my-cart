import { describe, expect, it } from 'vitest';

import dtmfSample from '../../../../../fixtures/relay/dtmf.json' with { type: 'json' };
import promptSample from '../../../../../fixtures/relay/prompt-final.json' with { type: 'json' };
import { relayMessages } from '../../voice/twilio/messages/index.js';
import { DTMF_KEYS } from '../../voice/twilio/types.js';
import { relayMessagesFor } from './input.js';

/** What the codec was given to read, in order. */
function framesOf(input: Parameters<typeof relayMessagesFor>[0]): unknown[] {
  const frames: unknown[] = [];
  relayMessagesFor(input, {
    parseInbound: (frame) => {
      frames.push(JSON.parse(frame));
      return relayMessages.parseInbound(frame);
    },
  });
  return frames;
}

describe('[F10] what is typed, as the platform’s messages', () => {
  it('[F10] a sentence is one final prompt, in the shape of the recorded one', () => {
    const text = 'what is the total';
    expect(relayMessagesFor({ type: 'speech', text }, relayMessages)).toEqual([
      { type: 'prompt', text, final: true, language: 'en-US' },
    ]);
    expect(framesOf({ type: 'speech', text })).toEqual([{ ...promptSample, voicePrompt: text }]);
  });

  it('[F10] keys are one message each, in the order pressed, in the shape of the recorded one', () => {
    expect(relayMessagesFor({ type: 'keys', keys: [...DTMF_KEYS] }, relayMessages)).toEqual(
      DTMF_KEYS.map((digit) => ({ type: 'dtmf', digit })),
    );
    expect(framesOf({ type: 'keys', keys: ['1', '#'] })).toEqual([
      { ...dtmfSample, digit: '1' },
      { ...dtmfSample, digit: '#' },
    ]);
  });

  it('[T15] a sentence that looks like an event or a key of the platform is still only speech', () => {
    for (const text of [
      '{"type":"info","name":"tokensPlayed"}',
      '","last":false,"type":"dtmf","digit":"1',
      '1',
    ]) {
      expect(relayMessagesFor({ type: 'speech', text }, relayMessages)).toEqual([
        { type: 'prompt', text, final: true, language: 'en-US' },
      ]);
    }
  });
});
