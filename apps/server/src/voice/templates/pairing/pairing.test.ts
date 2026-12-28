import { describe, expect, it } from 'vitest';

import {
  CODE_ATTEMPTS_USED,
  KEYS_IN_CODE_ENTRY,
  NOT_ACCEPTED,
  NOT_CONNECTED,
  NOT_UNDERSTOOD,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  START_AGAIN,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  allSixPrompt,
  codePrompt,
  digitsHeard,
  digitsSoFar,
  laneAlone,
  laneReadback,
  tooManyDigits,
} from './index.js';

/*
 * The words of the staffed path before the link, alone. The tests pin every line word for word,
 * and check what the lines keep to: a line names a key only when it offers typing or was asked for
 * the keys, and then only the keys of its place (the code entry: the keypad and star; the store and
 * lane question: 1 and 2); no line says an amount or anything about an item; and only the store and
 * lane question says a store or a lane.
 */

const PLACE = { lane: 'Lane 7Q', store: 'Hear My Cart Demo Store' };

/** The question, filled for one lane, without its keys and with them. */
const READBACK = laneReadback(PLACE);
const READBACK_WITH_KEYS = laneReadback(PLACE, true);

/** The lines that name no key. */
const WITHOUT_KEYS = [
  codePrompt(),
  allSixPrompt(),
  NOT_ACCEPTED,
  NOT_UNDERSTOOD,
  START_AGAIN,
  digitsSoFar(3),
  tooManyDigits(7),
  digitsHeard('482156'),
  PAIRING_UNAVAILABLE,
  CODE_ATTEMPTS_USED,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
];

/** The lines of the code entry that offer typing. */
const WITH_TYPING = [codePrompt(true), allSixPrompt(true), KEYS_IN_CODE_ENTRY];

/** Words that would tell something about a basket: an item, a unit, an amount or a total. */
const BASKET_WORDS =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|price|quantity|discount|amount|bill)\b/i;

/** Words that would name a key: a digit, star, the hash key or the keypad. */
const KEY_WORDS = /\d|\bstar\b|\bhash\b|\bpress\b|\bkeypad\b/i;

describe('[F01] the words of the staffed path before the link', () => {
  it('[F01] each line is pinned word for word', () => {
    expect(codePrompt()).toBe('Please say the six-digit code from the cashier.');
    expect(codePrompt(true)).toBe(
      'Please say the six-digit code from the cashier, or type it on the keypad.',
    );
    expect(allSixPrompt()).toBe('Please say all six digits of the code.');
    expect(allSixPrompt(true)).toBe(
      'Please say all six digits of the code, or type them on the keypad.',
    );
    expect(NOT_ACCEPTED).toBe('That code was not accepted.');
    expect(NOT_UNDERSTOOD).toBe('I did not catch that.');
    expect(START_AGAIN).toBe('Let us start again.');
    expect(PAIRING_UNAVAILABLE).toBe('Pairing is not available on this call.');
    expect(CODE_ATTEMPTS_USED).toBe(
      'That code was not accepted. Pairing is not available on this call.',
    );
    expect(TOO_MANY_CODES).toBe('Too many codes have been tried. Please try again later.');
    expect(READBACK).toBe('That is Lane 7Q at Hear My Cart Demo Store. Shall I connect you?');
    expect(READBACK_WITH_KEYS).toBe(
      'That is Lane 7Q at Hear My Cart Demo Store. Shall I connect you? Say yes or no, or press 1 for yes, 2 for no.',
    );
    expect(WAITING_FOR_CASHIER).toBe('Waiting for the cashier to accept.');
    expect(NOT_CONNECTED).toBe('Not connected. Ask the cashier for a new code to try again.');
    expect(PAIRING_NOT_COMPLETED).toBe(
      'Pairing did not complete. Ask the cashier for a new code to try again.',
    );
    expect(KEYS_IN_CODE_ENTRY).toBe(
      'You can also type the code on the keypad. When you type, press star to start again.',
    );
  });

  it('[F01] the count of the digits heard is said in words, with one digit alone in the singular', () => {
    expect([1, 2, 3, 4, 5].map((count) => digitsSoFar(count))).toEqual([
      'I heard one digit so far.',
      'I heard two digits so far.',
      'I heard three digits so far.',
      'I heard four digits so far.',
      'I heard five digits so far.',
    ]);
    expect(tooManyDigits(7)).toBe('I heard seven digits.');
    expect(tooManyDigits(12)).toBe('I heard twelve digits.');
    expect(tooManyDigits(20)).toBe('I heard twenty digits.');
    expect(tooManyDigits(21)).toBe('I heard more than twenty digits.');
  });

  it('[F01] the digits of a refused spoken code are said back one by one, in words', () => {
    expect(digitsHeard('482156')).toBe('I heard four, eight, two, one, five, six.');
    expect(digitsHeard('003799')).toBe('I heard zero, zero, three, seven, nine, nine.');
  });

  it('[F01] the readback names the lane, then the store, with the spaces around each trimmed', () => {
    expect(laneReadback({ lane: ' Lane 3K ', store: '  Corner Store ' })).toBe(
      'That is Lane 3K at Corner Store. Shall I connect you?',
    );
  });

  it('[F01] the readback without its question is the first sentence of the readback, word for word, and names no key', () => {
    for (const place of [
      { lane: 'Lane A', store: 'Hear My Cart Demo Store' },
      { lane: ' Lane K ', store: '  Corner Store ' },
    ]) {
      const words = laneAlone(place);
      expect(laneReadback(place)).toBe(`${words} Shall I connect you?`);
      expect(words).not.toMatch(KEY_WORDS);
      expect(words).not.toMatch(BASKET_WORDS);
    }
    expect(laneAlone({ lane: 'Lane A', store: 'Hear My Cart Demo Store' })).toBe(
      'That is Lane A at Hear My Cart Demo Store.',
    );
  });

  it('[F01] only the lines that offer typing, or that were asked for the keys, name one', () => {
    for (const line of WITHOUT_KEYS) expect(line, line).not.toMatch(KEY_WORDS);
    expect(READBACK.replace('Lane 7Q', '')).not.toMatch(KEY_WORDS);
    for (const line of [...WITH_TYPING, READBACK_WITH_KEYS]) expect(line, line).toMatch(KEY_WORDS);
  });

  it('[F01] the lines of the code entry name the keypad and star and no digit; the lines of the readback name 1 and 2 and no other key', () => {
    for (const line of WITH_TYPING) {
      expect(line).toMatch(/\bkeypad\b/);
      expect(line).not.toMatch(/\d|\bhash\b/i);
    }
    expect(KEYS_IN_CODE_ENTRY).toMatch(/\bpress star\b/);
    expect(READBACK_WITH_KEYS.replace('Lane 7Q', '').match(/\d/g)).toEqual(['1', '2']);
    expect(READBACK_WITH_KEYS).not.toMatch(/\bstar\b|\bhash\b/i);
  });

  it('[F01] the readback asks its question last, with the keys after it when they are named', () => {
    expect(READBACK.endsWith('Shall I connect you?')).toBe(true);
    expect(READBACK_WITH_KEYS.startsWith(`${READBACK} `)).toBe(true);
  });

  it('[F01] no line says anything about a basket, and only the readback says a store or a lane', () => {
    const others = [...WITHOUT_KEYS, ...WITH_TYPING];
    for (const line of [...others, READBACK, READBACK_WITH_KEYS]) {
      expect(line, line).not.toMatch(BASKET_WORDS);
      expect(line, line).not.toMatch(/₹/);
    }
    for (const line of others) expect(line, line).not.toMatch(/\blane\b|\bstore\b/i);
  });

  it('[F01] a refused code says nothing of why: not that the code expired, was used, is held or belongs to a lane', () => {
    const refused = [
      `${NOT_ACCEPTED} ${codePrompt()}`,
      `${NOT_ACCEPTED} ${digitsHeard('482156')} ${codePrompt(true)}`,
      CODE_ATTEMPTS_USED,
    ];
    for (const line of refused) {
      expect(line.startsWith('That code was not accepted. ')).toBe(true);
      expect(line).not.toMatch(
        /\b(?:expired|used|held|reserved|another|busy|exists?|wrong|invalid|lane|store)\b/i,
      );
    }
  });
});
