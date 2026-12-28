import { describe, expect, it } from 'vitest';

import { spokenDigits, welcomeChoice } from '../../../../src/voice/dialog/spoken/index.js';
import type { SpokenDigits } from '../../../../src/voice/dialog/spoken/types.js';
import {
  DIGIT_WORDS,
  TEEN_WORDS,
  TENS_WORDS,
  firstFew,
  joinGroups,
  randomCode,
  seeded,
  spellGroups,
} from './spoken-support.js';

/*
 * Reading a pairing code from a caller's words. The platform may write a number as words, as
 * numerals or in groups. A code is read only when there is one way to read it: a wrong code would
 * use up an attempt, or could belong to another lane. The codes here are made up.
 */

const digits = (value: string): SpokenDigits => ({ kind: 'digits', digits: value });

/** What was read, in a form that fits in a failure message. */
function read(said: string): string {
  const result = spokenDigits(said);
  return result.kind === 'digits' ? result.digits : result.kind;
}

/** Each sentence whose reading is not the one expected. */
function misread(cases: Iterable<readonly [said: string, expected: string]>): readonly string[] {
  const failures: string[] = [];
  for (const [said, expected] of cases) {
    const got = read(said);
    if (got !== expected) failures.push(`"${said}" is ${expected}, read as ${got}`);
  }
  return failures;
}

/** Each sentence that digits were read from. */
function readAsDigits(sentences: Iterable<string>): readonly string[] {
  const failures: string[] = [];
  for (const said of sentences) {
    const result = spokenDigits(said);
    if (result.kind === 'digits') failures.push(`"${said}" read as ${result.digits}`);
  }
  return failures;
}

describe('[T01][F01] digits a caller says', () => {
  it.each([
    ['four eight two', '482'],
    ['Four eight two, one five six.', '482156'],
    ['Four eight two. One five six.', '482156'],
    ['FOUR EIGHT TWO ONE FIVE SIX', '482156'],
    ['  four   eight  two ', '482'],
    ['482', '482'],
    ['482156', '482156'],
    ['482156.', '482156'],
    ['482 156', '482156'],
    ['482, 156', '482156'],
    ['482,156', '482156'],
    ['48 21 56', '482156'],
    ['48, 21, 56.', '482156'],
    ['4 8 2 1 5 6', '482156'],
    ['4, 8, 2, 1, 5, 6', '482156'],
    ['4-8-2', '482'],
    ['4-8-2-1-5-6', '482156'],
    ['four-eight-two', '482'],
    ['4 eight 2 one 5 six', '482156'],
    ['four eight two 156', '482156'],
    ['048215', '048215'],
    ['00 48 21', '004821'],
    ['zero', '0'],
    ['zero four eight', '048'],
    ['four oh two', '402'],
    ['4 oh 2', '402'],
    ['one oh one', '101'],
    ['7', '7'],
    ['seven', '7'],
    ['Nine.', '9'],
    ['one two three four five six seven', '1234567'],
  ])('[T01][F01] "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });

  it.each([
    ['double two', '22'],
    ['Double two.', '22'],
    ['double 2', '22'],
    ['triple five', '555'],
    ['triple 5', '555'],
    ['double zero', '00'],
    ['double oh seven', '007'],
    ['four double eight two', '4882'],
    ['double two double two', '2222'],
    ['double four eight', '448'],
    ['double two two', '222'],
    ['triple one triple nine', '111999'],
    ['double four, eight two, one five', '448215'],
    ['one five triple six two', '156662'],
  ])('[T01][F01] doubles and triples: "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });

  it.each([
    ['forty eight', '48'],
    ['Forty-eight.', '48'],
    ['forty eight twenty one fifty six', '482156'],
    ['Forty-eight, twenty-one, fifty-six.', '482156'],
    ['forty eight two', '482'],
    ['four eighty two', '482'],
    ['forty eight 21 five six', '482156'],
    ['twenty', '20'],
    ['twelve', '12'],
    ['twelve fifteen nineteen', '121519'],
    ['twenty twenty one', '2021'],
  ])('[T01][F01] groups of two: "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });

  it.each([
    ['my code is 482156', '482156'],
    ['My code is four eight two, one five six.', '482156'],
    ['my code is 48 21 56', '482156'],
    ['the code is 482156', '482156'],
    ["it's 482156", '482156'],
    ['code 482156', '482156'],
    ['My code is, 4, 8, 2.', '482'],
    ['um 482156', '482156'],
    ['Um, four eight two, uh, one five six.', '482156'],
    ['well, my code is 482156', '482156'],
    ['please 482156', '482156'],
  ])('[T01][F01] after a phrase or a filler word: "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });

  it('[T01][F01] every pair of a tens word and a digit word, in both orders', () => {
    const cases = TENS_WORDS.flatMap(([tens, first]) =>
      DIGIT_WORDS.slice(1).flatMap((word, at): (readonly [string, string])[] => {
        const second = at + 1;
        return [
          [`${tens} ${word}`, `${String(first)}${String(second)}`],
          [`${tens}-${word}`, `${String(first)}${String(second)}`],
          [`${word} ${tens}`, `${String(second)}${String(first)}0`],
        ];
      }),
    );
    expect(cases).toHaveLength(8 * 9 * 3);
    expect(firstFew(misread(cases))).toEqual([]);
  });

  it('[T01][F01] three pairs in words make a six-digit code, for every pair in every place', () => {
    const pairs = TENS_WORDS.flatMap(([tens, first]) =>
      DIGIT_WORDS.slice(1).map((word, at): readonly [string, string] => [
        `${tens} ${word}`,
        `${String(first)}${String(at + 1)}`,
      ]),
    );
    const cases = pairs.flatMap(([a, x], at): (readonly [string, string])[] => {
      const [b, y] = pairs[(at + 23) % pairs.length] ?? ['', ''];
      const [c, z] = pairs[(at + 50) % pairs.length] ?? ['', ''];
      return [
        [`${a} ${b} ${c}`, `${x}${y}${z}`],
        [`${a}, ${b}, ${c}.`, `${x}${y}${z}`],
      ];
    });
    expect(firstFew(misread(cases))).toEqual([]);
  });

  it('[T01][F01] every teen, alone and between single digits', () => {
    const cases = TEEN_WORDS.flatMap((word, at): (readonly [string, string])[] => [
      [word, `1${String(at)}`],
      [`four ${word} six`, `41${String(at)}6`],
    ]);
    expect(firstFew(misread(cases))).toEqual([]);
  });

  it('[T01][F01] a double and a triple of every digit, in words and in numerals', () => {
    const cases = DIGIT_WORDS.flatMap((word, digit): (readonly [string, string])[] => [
      [`double ${word}`, String(digit).repeat(2)],
      [`double ${String(digit)}`, String(digit).repeat(2)],
      [`triple ${word}`, String(digit).repeat(3)],
      [`triple ${String(digit)}`, String(digit).repeat(3)],
    ]);
    expect(firstFew(misread(cases))).toEqual([]);
  });

  it('[T01][F01] 6000 random codes, each spelled in a random way, are read as exactly that code', () => {
    const choices = seeded(48_215);
    const cases = Array.from({ length: 6000 }, (): readonly [string, string] => {
      const code = randomCode(choices);
      const said = joinGroups(spellGroups(code, choices), choices);
      const cased = choices.pick([said, `${said.charAt(0).toUpperCase()}${said.slice(1)}`]);
      const before = choices.pick(['', '', '', 'my code is ', 'My code is ', 'um ', 'Uh, ']);
      return [`${before}${cased}${choices.pick(['', '.'])}`, code];
    });
    expect(firstFew(misread(cases))).toEqual([]);
  });
});

/*
 * "Oh" is how many people say zero, and also a sigh. A sigh read as a zero would make a code out of
 * five digits, so an "oh" counts only where it is plainly one of the digits.
 */
describe('[T01][F01] "oh" as a zero and as a sigh', () => {
  it.each([
    // After words that announce a code, a first "oh" is a digit.
    ['my code is oh four eight two one five', '048215'],
    ['My code is oh four eight, two one five.', '048215'],
    ['my code is o four eight', '048'],
    // Between other digits, or with a pause on one side only.
    ['one five oh', '150'],
    ['One five oh.', '150'],
    ['four eight two one five oh', '482150'],
    ['four eight two. Oh one five', '482015'],
    ['four eight oh, one five six', '480156'],
    ['4 o 2', '402'],
    // Every digit set apart in the same way.
    ['4, 8, 2, oh, 5, 6', '482056'],
    ['Four, eight, two, oh, five, six.', '482056'],
    ['four, oh, two', '402'],
  ])('[T01][F01] a digit: "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });

  it.each([
    'oh, four eight two one five',
    'Oh! Four eight two one five.',
    'oh four eight two one five',
    'o four eight two one five',
    'Oh, 48215',
    'oh 48215',
    'Oh, four eight two one five six.',
    'oh four',
    'Four eight two one five. Oh.',
    '48215. Oh.',
    '48215, oh',
    'Four eight two, oh, one five.',
    '1515, oh, 5',
    'Five. Oh.',
    'five, oh',
    'Four, eight, two, one, five. Oh.',
    '4, 8, 2. Oh. 1, 5',
    'my code is 48215. Oh.',
  ])('[T01][F01] perhaps a sigh: "%s" is unclear', (said) => {
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
  });

  it('[T01][F01] 4000 random five-digit codes with a sigh set apart never become six digits', () => {
    const choices = seeded(61_507);
    const failures: string[] = [];
    for (let run = 0; run < 4000; run += 1) {
      const code = randomCode(choices).slice(0, 5);
      const groups = spellGroups(code, choices);
      // The mark beside the sigh is never one that stands between the digits.
      const [line, marks] = choices.pick([
        [groups.join(' '), [', ', '. ', '... ', '! ', ' - ']],
        [joinGroups(groups, choices), ['. ', '... ', '! ', ' - ']],
      ] as const);
      const mark = choices.pick<string>(marks);
      const sigh = choices.pick(['oh', 'Oh', 'OH', 'o', 'O']);
      const phrase = choices.pick(['', '', 'my code is ']);
      const said = choices.pick([
        `${sigh}${mark}${line}`,
        `${sigh}${mark}${line}.`,
        `${phrase}${line}${mark}${sigh}`,
        `${phrase}${line}${mark}${sigh}.`,
        `${phrase}${line}${mark}${sigh}!`,
      ]);
      const got = read(said);
      if (got !== 'unclear') failures.push(`"${said}" read as ${got}`);
      const choice = welcomeChoice(said);
      if (choice.kind !== 'unclear') failures.push(`"${said}" at the welcome is ${choice.kind}`);
    }
    expect(firstFew(failures)).toEqual([]);
  });
});

describe('[T01][F01] groups with a second reading', () => {
  it.each([
    '400 82',
    '40 8',
    '4 80 2 156 20 1',
    '1500 26',
    'forty, eight',
    'Forty. Eight.',
    'forty 8',
    'forty, 8',
    'four, eighty, two, one five',
    'double, two',
    'Double. Two.',
    'triple, five',
    'four eight double, two one five',
  ])('[T01][F01] "%s" is unclear', (said) => {
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
  });

  it.each([
    ['100 03', '10003'],
    ['40 08 21', '400821'],
    ['4 0 8', '408'],
    ['408 215', '408215'],
    ['8 40', '840'],
    ['48 20', '4820'],
    ['forty-eight, two', '482'],
    ['four, double two', '422'],
    // The second numeral has more digits than the first has ending zeros.
    ['40 21 56', '402156'],
    ['400 821', '400821'],
  ])('[T01][F01] one reading only: "%s" is %s', (said, expected) => {
    expect(spokenDigits(said)).toEqual(digits(expected));
  });
});

describe('[T01][F01] polite words around a code', () => {
  it.each([
    'okay 482156',
    'Okay, 482156.',
    'ok 48 21 56',
    'OK, four eight two, one five six.',
    'So, 482156',
    'so forty eight twenty one fifty six',
    '482156 please',
    '482156, please.',
    '482156 thanks',
    'Four eight two, one five six, thanks.',
    '48 21 56 thank you',
    '482156. Thank you.',
    'Okay, 482156, thank you.',
  ])('[T01][F01] "%s" is the six-digit code', (said) => {
    expect(spokenDigits(said)).toEqual(digits('482156'));
  });

  it.each([
    'one please',
    'two please',
    'Two, please.',
    'okay, 482',
    'ok two',
    'so four',
    '482 thanks',
    'two, thank you',
    '48215 please',
    'okay 48215',
    '4821567 thanks',
    'okay, 4821567',
    '482156 okay',
    '482156 so',
    'thanks 482156',
    'thank you, 482156',
    'sure 482156',
    'okay 482156 coffees',
    'okay not 482156',
  ])('[T01][F01] "%s" is unclear', (said) => {
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
  });
});

describe('[T01][F01] words that give no code', () => {
  it.each([
    'oh',
    'Oh.',
    'hello',
    'yes please',
    'I have a code',
    "I don't know the code",
    'nobody gave me a code',
    'My code is',
    'wait',
    'my phone is dead',
    'often',
    'what is the weight of the freight',
    'someone said hello',
  ])('[T01][F01] "%s" holds no digit', (said) => {
    expect(spokenDigits(said)).toEqual({ kind: 'none' });
  });

  it.each([
    // Numbers that can be read in more than one way.
    'four hundred',
    'four hundred eighty two',
    'four hundred and eighty two',
    '4 hundred',
    'four thousand eight hundred',
    'a hundred',
    'four and eight',
    '48 and 21',
    // Multipliers without one single digit after them.
    'double',
    'triple',
    'double check',
    'two double',
    'double forty',
    'double twelve',
    'double double two',
    'double 22',
    'triple 555',
    // Words that sound like digits.
    'for eight two',
    'four eight to',
    'four eight to one five six',
    'four ate two one five six',
    'four eight too one five six',
    // Corrections and doubts.
    'four eight sorry four nine',
    'sorry, 482156',
    '482156, sorry, 482157',
    '482 no 483',
    'four or five',
    '482156 or 482157',
    'not 482156',
    'my code is not 482156',
    'is my code 482156',
    '482156 is my code',
    // Ordinals, decimals, times and money.
    'the first one',
    'fourth',
    '4th',
    '21st',
    'twenty first',
    'four point eight',
    '4.8',
    '482.156',
    '12:30',
    '7:30 pm',
    'half past seven',
    "seven o'clock",
    '10 am',
    '₹482',
    '$482',
    'Rs 482',
    '482 rupees',
    'forty eight rupees',
    'five rupees fifty paise',
    // Items, quantities, lanes and time.
    'two coffees',
    'two packets of coffee',
    '3 bags please',
    '200 gram packet',
    '2 kg',
    '2kg',
    '500g',
    'two kilos of rice',
    'two dozen eggs',
    'make it three',
    'lane four',
    'lane 4821',
    'press one',
    'press 1',
    'one moment',
    'one second please',
    'just one',
    'that one',
    'I have two children',
    'we are two',
    'he is six years old',
    'I am eighty two',
    'the cashier gave me one',
    'no one gave me a code',
    'yes 482156',
    '482156 coffees',
    'four eight two coffee one five six',
  ])('[T01][F01] "%s" is unclear', (said) => {
    expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
  });

  it.each([
    '',
    ' ',
    '.',
    '-',
    'for',
    'to',
    'ate',
    'oh no',
    'oh dear',
    'hold on a second',
    "what's the point",
    'fortyeight',
    'fourr eight',
    '482abc',
    'A48215',
    'hundreds of people',
    'twice',
  ])('[T01][F01] "%s" gives no digits', (said) => {
    expect(spokenDigits(said).kind).not.toBe('digits');
  });

  it.each([
    ['4/8/2', '482'],
    ['forty double two', '4022'],
  ])('[T01][F01] "%s" is read as %s or is unclear, never as another code', (said, only) => {
    expect([only, 'unclear']).toContain(read(said));
  });

  it('[T01][F01] a random code with a foreign word inside it or after it gives no digits', () => {
    const foreign = [
      'hundred',
      'thousand',
      'and',
      'point',
      'for',
      'to',
      'ate',
      'or',
      'not',
      'sorry',
      'coffee',
      'packets',
      'rupees',
      'first',
      'double',
      'is my code',
      'the rice',
      'half',
    ];
    const choices = seeded(77_003);
    const sentences = Array.from({ length: 4000 }, () => {
      const groups = [...spellGroups(randomCode(choices), choices)];
      const word = choices.pick(foreign);
      // "Double" before a digit is part of a code, so it is only ever put last.
      const at = word === 'double' ? groups.length : 1 + choices.below(groups.length);
      groups.splice(at, 0, word);
      return joinGroups(groups, choices);
    });
    expect(firstFew(readAsDigits(sentences))).toEqual([]);
  });

  it('[T01][F01] a digit word or a numeral beside an item, a unit or a verb gives no digits', () => {
    const numbers = [...DIGIT_WORDS, ...TEEN_WORDS, ...TENS_WORDS.map(([word]) => word), '2', '48'];
    const frames: readonly ((n: string) => string)[] = [
      (n) => `${n} coffees`,
      (n) => `${n} packets of rice`,
      (n) => `${n} rupees`,
      (n) => `${n} minutes`,
      (n) => `${n} hundred`,
      (n) => `make it ${n}`,
      (n) => `change it to ${n}`,
      (n) => `I want ${n}`,
      (n) => `lane ${n}`,
      (n) => `are there ${n}`,
      (n) => `the ${n} items`,
      (n) => `a pack of ${n}`,
    ];
    const sentences = numbers.flatMap((n) => frames.map((frame) => frame(n)));
    expect(firstFew(readAsDigits(sentences))).toEqual([]);
  });
});

describe('[T01][F01] the length of what was said', () => {
  it('[T01][F01] 199 characters are read, 200 are not', () => {
    expect(spokenDigits('4'.repeat(199))).toEqual(digits('4'.repeat(199)));
    expect(spokenDigits('4'.repeat(200))).toEqual({ kind: 'unclear' });

    const words = 'four '.repeat(39);
    expect(`${words}nine`).toHaveLength(199);
    expect(spokenDigits(`${words}nine`)).toEqual(digits(`${'4'.repeat(39)}9`));
    expect(`${words}three`).toHaveLength(200);
    expect(spokenDigits(`${words}three`)).toEqual({ kind: 'unclear' });
  });
});
