import { describe, expect, it } from 'vitest';

import {
  callCommand,
  spokenDigits,
  welcomeChoice,
  yesNo,
} from '../../../../src/voice/dialog/spoken/index.js';
import type { YesNoQuestion } from '../../../../src/voice/dialog/spoken/types.js';
import { QUESTIONS, firstFew, seeded } from './spoken-support.js';

/*
 * Input that no caller would say: values that are no text, very long text, control characters and
 * letters that only look like the ones on the lists. No matcher may throw, find a yes or read a
 * code. Unusual characters are written as escapes, so that they can be seen here.
 */

const TEXT_ALIKE: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['null', null],
  ['a number', 482_156],
  ['not a number', Number.NaN],
  ['a big integer', 482_156n],
  ['true', true],
  ['a symbol', Symbol('yes')],
  ['an empty object', {}],
  ['a list with a yes', ['yes']],
  ['a list of digits', ['4', '8', '2', '1', '5', '6']],
  ['a text object', Object('yes')],
  ['a function', () => 'yes'],
  ['an object that turns into a yes', { toString: () => 'yes', length: 3 }],
  [
    'an object that throws when it is read',
    {
      get length(): number {
        throw new Error('read');
      },
      toString: () => {
        throw new Error('read');
      },
    },
  ],
  ['an object without a prototype', Object.create(null)],
];

describe('[T06][F05][T01][F01] a transcript that is not text', () => {
  it.each(TEXT_ALIKE)('[T06][F05][T01][F01] %s is unclear and nothing throws', (_name, value) => {
    const said = value as string;
    for (const question of QUESTIONS) expect(yesNo(said, question)).toBe('unclear');
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
    expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
    expect(callCommand(said)).toBeNull();
  });

  it('[T06][F05] an unknown question gives one of the three answers and does not throw', () => {
    for (const question of [undefined, null, '', 'other', '__proto__', 'constructor', {}, 1]) {
      for (const said of ['yes', 'send it', 'withdraw it', 'no', 'cancel', 'hello']) {
        expect(['yes', 'no', 'unclear']).toContain(yesNo(said, question as YesNoQuestion));
      }
    }
  });
});

/** Fails unless no matcher finds a yes, a code, a choice or a command in the words. */
function expectNothingFound(said: string): void {
  const where = JSON.stringify(said.slice(0, 60));
  for (const question of QUESTIONS) expect(yesNo(said, question), where).toBe('unclear');
  expect(spokenDigits(said).kind, where).not.toBe('digits');
  expect(welcomeChoice(said), where).toEqual({ kind: 'unclear' });
  expect(callCommand(said), where).toBeNull();
}

describe('[T06][F05][T01][F01] text that holds no words', () => {
  it.each(
    ['', ' ', '   \t\n', '.', '...', '?', '-', '\u0000', '\u200b', '\u{1f44d}', '\u{1f44e}'].map(
      (said) => [JSON.stringify(said), said] as const,
    ),
  )('[T06][F05][T01][F01] %s holds no answer, no code, no choice and no command', (_name, said) => {
    expectNothingFound(said);
  });

  it('[T06][F05][T01][F01] names that every object has are no words on a list', () => {
    const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'length'];
    for (const said of names) {
      expectNothingFound(said);
      expect(yesNo(`yes ${said}`, 'draft'), said).toBe('unclear');
      expect(spokenDigits(`four ${said}`), said).toEqual({ kind: 'unclear' });
      expect(spokenDigits(`double ${said}`), said).toEqual({ kind: 'unclear' });
    }
  });
});

describe('[T06][F05] letters that only look like a yes', () => {
  it.each([
    ['a Cyrillic first letter', '\u0443es'],
    ['a Cyrillic second letter', 'y\u0435s'],
    ['a Cyrillic last letter', 'ye\u0455'],
    ['a Greek first letter', '\u03a5es'],
    ['a long s', 'ye\u017f'],
    ['a letter with an accent', 'y\u00e9s'],
    ['a combining accent', 'yes\u0301'],
    ['a stroke through the word', 'y\u0336e\u0336s\u0336'],
    ['wide letters', '\uff59\uff45\uff53'],
    ['mathematical letters', '\u{1d432}\u{1d41e}\u{1d42c}'],
    ['an invisible space inside', 'y\u200bes'],
    ['a soft hyphen inside', 'ye\u00ads'],
    ['a control character inside', 'y\u0000es'],
    ['a control character before', '\u0007yes'],
    ['a control character after', 'yes\u0000'],
    ['a change of direction', '\u202eyes'],
    ['half a character', '\ud800yes'],
    ['a thumb down', 'yes \u{1f44e}'],
    ['a cross', 'yes \u274c'],
    ['a Cyrillic letter in "go ahead"', 'g\u043e ahead'],
    ['a long s in "send it"', '\u017fend it'],
    ['a dotless i in "send it"', 'send \u0131t'],
    ['a second word in another script', 'yes \u043d\u0435\u0442'],
  ])('[T06][F05] %s gives no yes', (_name, said) => {
    for (const question of QUESTIONS) expect(yesNo(said, question), question).not.toBe('yes');
  });
});

describe('[T01][F01] characters that only look like a code', () => {
  it.each([
    ['wide digits', '\uff14\uff18\uff12\uff11\uff15\uff16'],
    ['Arabic digits', '\u0664\u0668\u0662\u0661\u0665\u0666'],
    ['Devanagari digits', '\u096a\u096e\u0968\u0967\u096b\u096c'],
    ['one Devanagari digit among others', '48\u0968156'],
    ['raised digits', '\u2074\u2078\u00b2\u00b9\u2075\u2076'],
    ['a raised digit after a code', '482156\u00b2'],
    ['digits in circles', '\u2463\u2467\u2461\u2460\u2464\u2465'],
    ['a fraction', '\u00bd'],
    ['a digit and a fraction', '4\u00bd'],
    ['a Roman numeral', '\u2163'],
    ['Chinese numerals', '\u56db\u516b\u4e8c'],
    ['a Cyrillic letter in a digit word', 'f\u043eur eight two'],
    ['a letter O among digits', '48215O'],
    ['a letter l among digits', '482l56'],
    ['an invisible space inside', '482\u200b156'],
    ['a control character inside', '482\u0000156'],
    ['a change of direction', '\u202e482156'],
    ['half a character', '482156\ud800'],
  ])('[T01][F01] %s give no digits', (_name, said) => {
    expect(spokenDigits(said).kind).not.toBe('digits');
    expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
  });
});

describe('[T06][F05][T01][F01] very long text', () => {
  it.each([
    ['a yes said over and over', 'yes '.repeat(50)],
    ['a yes after many filler words', `${'um '.repeat(66)}yes`],
    ['a no after many filler words', `${'um '.repeat(66)}no`],
    ['a command after many filler words', `${'um '.repeat(66)}cancel`],
    ['a code after many filler words', `${'um '.repeat(66)}482156`],
    ['a choice after many filler words', `${'um '.repeat(66)}the demo`],
    ['a long story that ends in a yes', `${'I went to the shop today and '.repeat(8)}yes`],
    ['exactly 200 digits', '4'.repeat(200)],
    ['one very long word', 'yes'.repeat(50_000)],
  ])('[T06][F05][T01][F01] %s is unclear', (_name, said) => {
    expect(said.length).toBeGreaterThanOrEqual(200);
    for (const question of QUESTIONS) expect(yesNo(said, question)).toBe('unclear');
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
    expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
    expect(callCommand(said)).toBeNull();
  });

  it('[T06][F05][T01][F01] a million characters are answered without a search through them', () => {
    const before = performance.now();
    for (const part of ['yes ', 'four ', ' ', ', ', '4-', 'um ', '\u0000', 'double ']) {
      const said = part.repeat(Math.ceil(1_000_000 / part.length));
      expect(yesNo(said, 'draft')).toBe('unclear');
      expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
      expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
      expect(callCommand(said)).toBeNull();
    }
    // Far more than the matchers need, and far less than a search that grows with the square.
    expect(performance.now() - before).toBeLessThan(1000);
  });
});

describe('[T06][F05][T01][F01] random characters', () => {
  it('[T06][F05][T01][F01] 5000 random texts never throw, and a yes with stray characters is no yes', () => {
    const choices = seeded(31_337);
    const failures: string[] = [];
    // Letters of other scripts, marks and controls: none of them is punctuation or a space.
    const strays = ['\u0000', '\u0008', '\u0301', '\u0435', '\u05d0', '\u0627', '\u4e00', '\ud83d'];
    const parts = ['yes', 'go ahead', 'send it', 'four', '482156', '4', ' ', 'the demo', 'help'];
    for (let run = 0; run < 5000; run += 1) {
      const pieces = Array.from({ length: 1 + choices.below(6) }, () =>
        choices.pick([...parts, ...strays, String.fromCharCode(choices.below(65_536))]),
      );
      // One stray character is always there, so that nothing in the text can be a clear answer.
      pieces.splice(choices.below(pieces.length + 1), 0, choices.pick(strays));
      const said = pieces.join('');
      try {
        for (const question of QUESTIONS) {
          if (yesNo(said, question) === 'yes') failures.push(`${JSON.stringify(said)} is a yes`);
        }
        if (spokenDigits(said).kind === 'digits')
          failures.push(`${JSON.stringify(said)} is a code`);
        welcomeChoice(said);
        callCommand(said);
      } catch (error) {
        failures.push(`${JSON.stringify(said)} throws ${String(error)}`);
      }
    }
    expect(firstFew(failures)).toEqual([]);
  });
});
