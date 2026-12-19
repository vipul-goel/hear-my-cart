import { describe, expect, it } from 'vitest';

import { DTMF_KEYS, type DtmfKey } from '../../voice/twilio/types.js';
import {
  MAX_TYPED_KEYS,
  MAX_TYPED_SENTENCE_LENGTH,
  TYPED_CALL_CLOSES,
  TYPED_CALL_PATH,
  frameOf,
  readServerMessage,
  readTerminalMessage,
  type ServerMessage,
  type TerminalMessage,
} from './protocol.js';

/*
 * The contract between the terminal and the development server: what each side may say is read as
 * it was sent, and every other frame is unreadable as a whole.
 */

const manyKeys = (count: number): DtmfKey[] => Array.from({ length: count }, () => '1');

const FROM_TERMINAL: readonly (readonly [string, TerminalMessage])[] = [
  ['a sentence', { type: 'speech', text: 'what is the total' }],
  ['the shortest sentence', { type: 'speech', text: 'a' }],
  ['the longest sentence', { type: 'speech', text: 'a'.repeat(MAX_TYPED_SENTENCE_LENGTH) }],
  ['one key', { type: 'keys', keys: ['1'] }],
  ['every key of the keypad', { type: 'keys', keys: [...DTMF_KEYS] }],
  ['as many keys as a line may press', { type: 'keys', keys: manyKeys(MAX_TYPED_KEYS) }],
  ['the first line as shown', { type: 'shown', line: 1 }],
  ['the last line there can be', { type: 'shown', line: Number.MAX_SAFE_INTEGER }],
];

const FROM_SERVER: readonly (readonly [string, ServerMessage])[] = [
  ['a line', { type: 'line', line: 1, text: 'Welcome.' }],
  ['a line of many words', { type: 'line', line: 40, text: 'word '.repeat(2_000) }],
  ['a setting with a word', { type: 'setting', name: 'interruptible', value: 'any' }],
  ['a setting that is on or off', { type: 'setting', name: 'dtmfDetection', value: false }],
  ['another message by its type', { type: 'note', sent: 'hints' }],
  ['the end of the call', { type: 'end' }],
];

describe('[T15] what each side of a typed call may say', () => {
  it.each(FROM_TERMINAL)('[T15] the terminal: %s', (_, message) => {
    expect(readTerminalMessage(frameOf(message))).toEqual(message);
    expect(readServerMessage(frameOf(message))).toBeNull();
  });

  it.each(FROM_SERVER)('[T15] the server: %s', (_, message) => {
    expect(readServerMessage(frameOf(message))).toEqual(message);
    expect(readTerminalMessage(frameOf(message))).toBeNull();
  });
});

describe('[T15] frames that are unreadable', () => {
  const ofTerminal: readonly (readonly [string, unknown])[] = [
    ['an unknown type', { type: 'setup' }],
    ['an event of the platform', { type: 'info', name: 'tokensPlayed', value: 'all' }],
    ['a key press in the platform’s own shape', { type: 'dtmf', digit: '1' }],
    ['no type', { text: 'hello' }],
    ['a type that is no word', { type: 1, text: 'hello' }],
    ['a sentence with an extra field', { type: 'speech', text: 'hello', last: true }],
    ['a sentence without its text', { type: 'speech' }],
    ['a sentence with no text in it', { type: 'speech', text: '' }],
    ['a sentence that is a number', { type: 'speech', text: 5 }],
    ['a sentence too long', { type: 'speech', text: 'a'.repeat(MAX_TYPED_SENTENCE_LENGTH + 1) }],
    ['keys with an extra field', { type: 'keys', keys: ['1'], line: 1 }],
    ['keys without the keys', { type: 'keys' }],
    ['keys with none pressed', { type: 'keys', keys: [] }],
    ['keys as one text', { type: 'keys', keys: '12' }],
    ['a key the keypad does not have', { type: 'keys', keys: ['1', 'A'] }],
    ['two keys in one', { type: 'keys', keys: ['12'] }],
    ['a key that is a number', { type: 'keys', keys: [1] }],
    ['too many keys', { type: 'keys', keys: manyKeys(MAX_TYPED_KEYS + 1) }],
    ['a shown line with an extra field', { type: 'shown', line: 1, text: 'Welcome.' }],
    ['a shown line without its number', { type: 'shown' }],
    ['a shown line numbered 0', { type: 'shown', line: 0 }],
    ['a shown line below 0', { type: 'shown', line: -1 }],
    ['a shown line that is no whole number', { type: 'shown', line: 1.5 }],
    ['a shown line past the last number', { type: 'shown', line: Number.MAX_SAFE_INTEGER + 1 }],
    ['a shown line whose number is text', { type: 'shown', line: '1' }],
    ['a list', [{ type: 'shown', line: 1 }]],
    ['null', null],
  ];

  it.each(ofTerminal)('[T15] from the terminal: %s', (_, message) => {
    expect(readTerminalMessage(JSON.stringify(message))).toBeNull();
  });

  const ofServer: readonly (readonly [string, unknown])[] = [
    ['an unknown type', { type: 'text', token: 'hello', last: true }],
    ['a line with an extra field', { type: 'line', line: 1, text: 'Welcome.', last: true }],
    ['a line without its number', { type: 'line', text: 'Welcome.' }],
    ['a line without its text', { type: 'line', line: 1 }],
    ['a line with no text in it', { type: 'line', line: 1, text: '' }],
    ['a line numbered 0', { type: 'line', line: 0, text: 'Welcome.' }],
    ['a setting without its value', { type: 'setting', name: 'interruptible' }],
    ['a setting that is a number', { type: 'setting', name: 'interruptible', value: 1 }],
    ['a setting with no name', { type: 'setting', name: '', value: 'any' }],
    ['a setting too long', { type: 'setting', name: 'hints', value: 'a'.repeat(65) }],
    ['a note with no type', { type: 'note', sent: '' }],
    ['a note with an extra field', { type: 'note', sent: 'hints', hints: 'rice' }],
    ['an end with an extra field', { type: 'end', reason: 'done' }],
  ];

  it.each(ofServer)('[T15] from the server: %s', (_, message) => {
    expect(readServerMessage(JSON.stringify(message))).toBeNull();
  });

  it.each([
    ['nothing', ''],
    ['a word', 'hello'],
    ['a message cut short', '{"type":"shown","line":1'],
    ['two messages in one frame', '{"type":"shown","line":1}{"type":"shown","line":2}'],
  ])('[T15] text that is not JSON: %s', (_, frame) => {
    expect(readTerminalMessage(frame)).toBeNull();
    expect(readServerMessage(frame)).toBeNull();
  });
});

describe('[T15] the path and the closes', () => {
  it('[T15] the socket has one path, and each reason to close it a code and fixed words of its own', () => {
    expect(TYPED_CALL_PATH).toBe('/dev/caller');
    expect(TYPED_CALL_CLOSES).toEqual({
      ended: { code: 1000, reason: 'call ended' },
      goingAway: { code: 1001, reason: 'server closing' },
      unreadable: { code: 1008, reason: 'unreadable message' },
      failed: { code: 1011, reason: 'call failed' },
      busy: { code: 1013, reason: 'too many calls' },
    });
  });
});
