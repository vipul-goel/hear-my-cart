import { describe, expect, it } from 'vitest';

import {
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  SPEECH_AT_READBACK,
  SPEECH_IN_CODE_ENTRY,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  laneReadback,
  laneWithoutKeys,
} from './index.js';

/*
 * The words of the staffed path before the link, alone. The tests pin every line word for word,
 * and check what the lines keep to: the reasons the path leads back to the welcome name no key; a
 * line that names keys names only the keys of its place (the code entry: star; the readback: 1 and
 * 2); no line says an amount or anything about an item; and only the readback says a store or a
 * lane.
 */

/** Every fixed line, with the readback filled for one lane. */
const READBACK = laneReadback({ lane: 'Lane 7Q', store: 'Hear My Cart Demo Store' });

/** Words that would tell something about a basket: an item, a unit, an amount or a total. */
const BASKET_WORDS =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|price|quantity|discount|amount|bill)\b/i;

/** Words that would name a key: a digit, star or the hash key. */
const KEY_WORDS = /\d|\bstar\b|\bhash\b|\bpress\b/i;

describe('[F01] the words of the staffed path before the link', () => {
  it('[F01] each line is pinned word for word', () => {
    expect(CODE_PROMPT).toBe(
      'Enter the six-digit code from the cashier. Press star to start again.',
    );
    expect(CODE_NOT_ACCEPTED).toBe(
      'That code was not accepted. Enter the six-digit code from the cashier. Press star to start again.',
    );
    expect(PAIRING_UNAVAILABLE).toBe('Pairing is not available on this call.');
    expect(CODE_ATTEMPTS_USED).toBe(
      'That code was not accepted. Pairing is not available on this call.',
    );
    expect(TOO_MANY_CODES).toBe('Too many codes have been tried. Please try again later.');
    expect(READBACK).toBe(
      'The code is for Lane 7Q at Hear My Cart Demo Store. Press 1 to connect, or 2 to cancel.',
    );
    expect(WAITING_FOR_CASHIER).toBe('Waiting for the cashier to accept.');
    expect(NOT_CONNECTED).toBe('Not connected. Ask the cashier for a new code to try again.');
    expect(PAIRING_NOT_COMPLETED).toBe(
      'Pairing did not complete. Ask the cashier for a new code to try again.',
    );
    expect(SPEECH_IN_CODE_ENTRY).toBe('Please use the keypad to enter the code.');
    expect(SPEECH_AT_READBACK).toBe('Please use the keypad. Press 1 to connect, or 2 to cancel.');
  });

  it('[F01] the readback names the lane, then the store, with the spaces around each trimmed', () => {
    expect(laneReadback({ lane: ' Lane 3K ', store: '  Corner Store ' })).toBe(
      'The code is for Lane 3K at Corner Store. Press 1 to connect, or 2 to cancel.',
    );
  });

  it('[F01] the readback without its keys is the first sentence of the readback, word for word, and names no key', () => {
    for (const place of [
      { lane: 'Lane A', store: 'Hear My Cart Demo Store' },
      { lane: ' Lane K ', store: '  Corner Store ' },
    ]) {
      const words = laneWithoutKeys(place);
      expect(laneReadback(place)).toBe(`${words} Press 1 to connect, or 2 to cancel.`);
      expect(words).not.toMatch(KEY_WORDS);
      expect(words).not.toMatch(BASKET_WORDS);
    }
    expect(laneWithoutKeys({ lane: 'Lane A', store: 'Hear My Cart Demo Store' })).toBe(
      'The code is for Lane A at Hear My Cart Demo Store.',
    );
  });

  it('[F01] the reasons the path leads back to the welcome name no key, and the waiting line names none either', () => {
    for (const reason of [
      PAIRING_UNAVAILABLE,
      CODE_ATTEMPTS_USED,
      TOO_MANY_CODES,
      NOT_CONNECTED,
      PAIRING_NOT_COMPLETED,
      WAITING_FOR_CASHIER,
      SPEECH_IN_CODE_ENTRY,
    ]) {
      expect(reason, reason).not.toMatch(KEY_WORDS);
    }
  });

  it('[F01] the lines of the code entry name star and no digit; the lines of the readback name 1 and 2 and no other key', () => {
    for (const line of [CODE_PROMPT, CODE_NOT_ACCEPTED]) {
      expect(line).toMatch(/\bPress star\b/);
      expect(line).not.toMatch(/\d|\bhash\b/i);
    }
    for (const line of [READBACK, SPEECH_AT_READBACK]) {
      const keys = line.endsWith('Press 1 to connect, or 2 to cancel.');
      expect(keys, line).toBe(true);
      expect(line.replace('Lane 7Q', '').match(/\d/g)).toEqual(['1', '2']);
      expect(line).not.toMatch(/\bstar\b|\bhash\b/i);
    }
  });

  it('[F01] no line says anything about a basket, and only the readback says a store or a lane', () => {
    const lines = [
      CODE_PROMPT,
      CODE_NOT_ACCEPTED,
      PAIRING_UNAVAILABLE,
      CODE_ATTEMPTS_USED,
      TOO_MANY_CODES,
      READBACK,
      WAITING_FOR_CASHIER,
      NOT_CONNECTED,
      PAIRING_NOT_COMPLETED,
      SPEECH_IN_CODE_ENTRY,
      SPEECH_AT_READBACK,
    ];
    for (const line of lines) {
      expect(line, line).not.toMatch(BASKET_WORDS);
      expect(line, line).not.toMatch(/₹/);
    }
    for (const line of lines.filter((candidate) => candidate !== READBACK)) {
      expect(line, line).not.toMatch(/\blane\b|\bstore\b/i);
    }
  });

  it('[F01] a refused code says nothing of why: not that the code expired, was used, is held or belongs to a lane', () => {
    for (const line of [CODE_NOT_ACCEPTED, CODE_ATTEMPTS_USED]) {
      expect(line.startsWith('That code was not accepted. ')).toBe(true);
      expect(line).not.toMatch(
        /\b(?:expired|used|held|reserved|another|busy|exists?|wrong|invalid|lane|store)\b/i,
      );
    }
  });
});
