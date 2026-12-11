import { describe, expect, it } from 'vitest';

import dtmfSample from '../../../../../fixtures/relay/dtmf.json' with { type: 'json' };
import promptSample from '../../../../../fixtures/relay/prompt-final.json' with { type: 'json' };
import { relayMessages } from '../../voice/twilio/messages/index.js';
import type { DtmfKey } from '../../voice/twilio/types.js';
import {
  HANG_UP_COMMAND,
  HELP_COMMAND,
  INPUT_SCHEME,
  KEY_MARKER,
  readTypedLine,
  relayMessagesFor,
  type TypedLine,
} from './input.js';

const speech = (text: string): TypedLine => ({ kind: 'speech', text });
const keys = (...pressed: DtmfKey[]): TypedLine => ({ kind: 'keys', keys: pressed });

/** The recorded sample of a final prompt, carrying this sentence, as the codec reads it. */
const samplePrompt = (text: string) =>
  relayMessages.parseInbound(JSON.stringify({ ...promptSample, voicePrompt: text }));

/** The recorded sample of a key, carrying this digit, as the codec reads it. */
const sampleKey = (digit: string) =>
  relayMessages.parseInbound(JSON.stringify({ ...dtmfSample, digit }));

describe('typed lines', () => {
  it('[F10] a sentence is speech, without the spaces around it', () => {
    expect(readTypedLine('what is the total')).toEqual(speech('what is the total'));
    expect(readTypedLine('  how many coffees  ')).toEqual(speech('how many coffees'));
  });

  it('[F10] keypad characters without the key marker are speech, not keys', () => {
    expect(readTypedLine('1')).toEqual(speech('1'));
    expect(readTypedLine('#')).toEqual(speech('#'));
    expect(readTypedLine('12#')).toEqual(speech('12#'));
  });

  it('[F10] the key marker and keypad keys press each key, in the order typed', () => {
    expect(readTypedLine(`${KEY_MARKER}1`)).toEqual(keys('1'));
    expect(readTypedLine(`${KEY_MARKER}*`)).toEqual(keys('*'));
    expect(readTypedLine(`${KEY_MARKER}12#`)).toEqual(keys('1', '2', '#'));
    expect(readTypedLine(`  ${KEY_MARKER} 0 9 * #  `)).toEqual(keys('0', '9', '*', '#'));
  });

  it('[F10] a marker line that is neither keys nor a command is not a command', () => {
    for (const line of ['/', '/  ', '/12a', '/x', '/+1', '/hang up', '/hangup now', '/helpme']) {
      expect(readTypedLine(line)).toEqual({ kind: 'notCommand' });
    }
  });

  it('[F10] the hang-up command hangs up and the help command asks for the scheme', () => {
    expect(readTypedLine(HANG_UP_COMMAND)).toEqual({ kind: 'hangUp' });
    expect(readTypedLine(' /HangUp ')).toEqual({ kind: 'hangUp' });
    expect(readTypedLine(HELP_COMMAND)).toEqual({ kind: 'help' });
    expect(readTypedLine('/HELP')).toEqual({ kind: 'help' });
  });

  it('[F10] a blank line is nothing', () => {
    expect(readTypedLine('')).toEqual({ kind: 'nothing' });
    expect(readTypedLine(' \t ')).toEqual({ kind: 'nothing' });
  });
});

describe('platform messages of a typed line', () => {
  it("[F10] a sentence is one final prompt in the platform's own shape", () => {
    const messages = relayMessagesFor(readTypedLine('how many coffees'), relayMessages);
    expect(messages).toEqual([samplePrompt('how many coffees')]);
    expect(messages).toEqual([
      { type: 'prompt', text: 'how many coffees', final: true, language: 'en-US' },
    ]);
  });

  it("[F10] keys are one dtmf message per key, in order, in the platform's own shape", () => {
    const messages = relayMessagesFor(readTypedLine('/1*#'), relayMessages);
    expect(messages).toEqual([sampleKey('1'), sampleKey('*'), sampleKey('#')]);
    expect(messages).toEqual([
      { type: 'dtmf', digit: '1' },
      { type: 'dtmf', digit: '*' },
      { type: 'dtmf', digit: '#' },
    ]);
  });

  it('[F10] a hang-up, a help request, a blank line and a non-command stand for no message', () => {
    for (const line of [HANG_UP_COMMAND, HELP_COMMAND, '', '/x']) {
      expect(relayMessagesFor(readTypedLine(line), relayMessages)).toEqual([]);
    }
  });

  it('[F10] every message is a wire frame read by the codec it is given', () => {
    const frames: unknown[] = [];
    const codec = {
      parseInbound(frame: string) {
        frames.push(JSON.parse(frame));
        return relayMessages.parseInbound(frame);
      },
    };
    relayMessagesFor(readTypedLine('/12'), codec);
    relayMessagesFor(readTypedLine('what is the total'), codec);
    expect(frames).toEqual([
      { type: 'dtmf', digit: '1' },
      { type: 'dtmf', digit: '2' },
      { type: 'prompt', voicePrompt: 'what is the total', lang: 'en-US', last: true },
    ]);
  });
});

describe('the input scheme', () => {
  it('[F10] says how to speak, how to press keys and how to hang up', () => {
    const scheme = INPUT_SCHEME.join('\n');
    expect(scheme).toContain('A sentence on its own line is speech');
    expect(scheme).toContain(`${KEY_MARKER}1 presses 1`);
    expect(scheme).toContain('0 to 9, * and #');
    expect(scheme).toContain(`${HANG_UP_COMMAND} hangs up`);
    expect(scheme).toContain('The end of the input');
    expect(scheme).toContain(HELP_COMMAND);
  });
});
