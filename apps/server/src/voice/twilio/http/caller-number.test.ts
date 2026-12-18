import { describe, expect, it } from 'vitest';

import { CALLER_FIELD, callerNumberOf } from './caller-number.js';

/*
 * Every number here is one of the reserved test numbers, or a value built at run time from one of
 * them, so that no other phone number is written down.
 */

const TEST_NUMBER = '+15005550006';
const OTHER_NUMBER = '+14155550100';

/** The same digits in another script: Arabic-Indic digits, U+0660 to U+0669. */
function inArabicIndicDigits(number: string): string {
  return number.replace(/[0-9]/g, (digit) => String.fromCodePoint(0x0660 + Number(digit)));
}

describe('[F01] the caller’s number from the incoming-call webhook', () => {
  it('[F01] the From field names the caller', () => {
    expect(CALLER_FIELD).toBe('From');
  });

  it('[F01] a phone number in E.164 form is the caller’s number, exactly as given', () => {
    const numbers = [
      TEST_NUMBER,
      OTHER_NUMBER,
      '+14155550199',
      // The shortest and the longest forms: 7 and 15 digits after the plus sign.
      TEST_NUMBER.slice(0, 8),
      `${TEST_NUMBER}0000`,
    ];
    for (const number of numbers) {
      expect(callerNumberOf({ [CALLER_FIELD]: number }), number).toBe(number);
    }
  });

  it('[F01] anything else is none: an empty, withheld or anonymous caller, a client identity, or a value that is not exactly an E.164 number', () => {
    const others = [
      '',
      'anonymous',
      'Anonymous',
      'Restricted',
      'unknown',
      'client:caller',
      'sip:caller@example.com',
      '+',
      // No plus sign, two plus signs, a leading zero, too few and too many digits.
      TEST_NUMBER.slice(1),
      `+${TEST_NUMBER}`,
      `+0${TEST_NUMBER.slice(2)}`,
      TEST_NUMBER.slice(0, 7),
      `${TEST_NUMBER}00000`,
      // Grouped, padded, cut by a line end, or written with other characters.
      '+1 415 555 0100',
      OTHER_NUMBER.replace(/^(\+1)(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3-$4'),
      ` ${TEST_NUMBER}`,
      `${TEST_NUMBER} `,
      `${TEST_NUMBER}\n`,
      `\t${TEST_NUMBER}`,
      `＋${TEST_NUMBER.slice(1)}`,
      inArabicIndicDigits(TEST_NUMBER),
      `${TEST_NUMBER};ext=1`,
    ];
    for (const value of others) {
      expect(callerNumberOf({ [CALLER_FIELD]: value }), JSON.stringify(value)).toBeNull();
    }
  });

  it('[F01] only an own From field is read: no field, a field under another name or an inherited one is none', () => {
    expect(callerNumberOf({})).toBeNull();
    expect(callerNumberOf({ from: TEST_NUMBER })).toBeNull();
    expect(callerNumberOf({ FROM: TEST_NUMBER })).toBeNull();
    expect(callerNumberOf({ To: TEST_NUMBER, Caller: TEST_NUMBER })).toBeNull();
    const inherited = Object.create({ [CALLER_FIELD]: TEST_NUMBER }) as Record<string, string>;
    expect(callerNumberOf(inherited)).toBeNull();
  });
});
