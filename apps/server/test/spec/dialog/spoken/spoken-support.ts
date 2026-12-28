import type { YesNoQuestion } from '../../../../src/voice/dialog/spoken/types.js';

/*
 * Shared by the tests of the spoken-word matchers: the questions, a seeded source of choices, and a
 * way to spell a code as a caller may say it and as the platform may write it.
 */

export const QUESTIONS: readonly YesNoQuestion[] = ['draft', 'withdrawal', 'lane'];

/** A repeatable source of choices: the same seed gives the same choices on every run. */
export interface Choices {
  /** A whole number from 0 up to, but not including, `limit`. */
  below(limit: number): number;
  pick<T>(from: readonly T[]): T;
}

export function seeded(seed: number): Choices {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number): number => Math.floor(next() * limit);
  return {
    below,
    pick: <T>(from: readonly T[]): T => {
      const chosen = from[below(from.length)];
      if (chosen === undefined) throw new Error('Nothing to choose from.');
      return chosen;
    },
  };
}

/** The first few entries of a list of failures, for a message that can be read. */
export function firstFew(failures: readonly string[]): readonly string[] {
  return failures.slice(0, 8);
}

export const DIGIT_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
] as const;

export const TEEN_WORDS = [
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

/** Each tens word with the digit it starts with. */
export const TENS_WORDS: readonly (readonly [string, number])[] = [
  ['twenty', 2],
  ['thirty', 3],
  ['forty', 4],
  ['fifty', 5],
  ['sixty', 6],
  ['seventy', 7],
  ['eighty', 8],
  ['ninety', 9],
];

export function digitWord(digit: string): string {
  const word = DIGIT_WORDS[Number(digit)];
  if (word === undefined) throw new Error(`Not a digit: ${digit}`);
  return word;
}

/** The ways to say or write one group of a code that have only one reading by themselves. */
function groupForms(group: string, first: boolean): readonly string[] {
  const forms = [group];
  const [a = '', b = ''] = group;
  if (group.length === 1) {
    forms.push(digitWord(group), digitWord(group));
    // A code that starts with "oh" may be a sigh before the code, so "oh" is used later on only.
    if (group === '0' && !first) forms.push('oh');
    return forms;
  }
  if (new Set(group).size === 1) {
    if (group.length === 2) forms.push(`double ${digitWord(a)}`, `double ${a}`);
    if (group.length === 3) forms.push(`triple ${digitWord(a)}`, `triple ${a}`);
  }
  if (group.length === 2) {
    const tens = TENS_WORDS.find(([, digit]) => String(digit) === a)?.[0];
    if (tens !== undefined) {
      if (b === '0') forms.push(tens);
      else forms.push(`${tens} ${digitWord(b)}`, `${tens}-${digitWord(b)}`);
    }
    const teen = TEEN_WORDS[Number(b)];
    if (a === '1' && teen !== undefined) forms.push(teen);
  }
  return forms;
}

/**
 * Two groups that together have a second reading: "forty" and "eight" are 40 8 or 48, and "400" and
 * "82" may be how "four hundred eighty two" was written down.
 */
function readsTwoWays(group: string, next: string): boolean {
  return group.length > 1 && group.endsWith('0') && !next.startsWith('0');
}

function split(code: string, choices: Choices): readonly string[] {
  const groups: string[] = [];
  let rest = code;
  while (rest !== '') {
    const size = Math.min(rest.length, choices.pick([1, 1, 1, 2, 2, 2, 3, 3, 4, 6]));
    groups.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  return groups;
}

export function randomCode(choices: Choices): string {
  // Few different digits in some codes, so that doubles and triples come up often.
  const digits = choices.below(2) === 0 ? '0123456789' : `0${String(choices.below(10))}1`;
  return Array.from({ length: 6 }, () => choices.pick([...digits])).join('');
}

/** The groups of a code, each spelled in one of its forms. No two of them have a second reading. */
export function spellGroups(code: string, choices: Choices): readonly string[] {
  for (;;) {
    const groups = split(code, choices);
    const twoWays = groups.some((group, at) => {
      const next = groups[at + 1];
      return next !== undefined && readsTwoWays(group, next);
    });
    if (!twoWays) return groups.map((group, at) => choices.pick(groupForms(group, at === 0)));
  }
}

/** Whether a group is one digit, said or written, and not a double, a pair or a longer numeral. */
function isOneDigit(group: string): boolean {
  return group === 'oh' || /^\d$/.test(group) || DIGIT_WORDS.some((word) => word === group);
}

/**
 * Groups in one line, with a space or a comma between them. An "oh" with a pause on both sides may
 * be a sigh, so it is set apart by commas only where every digit of the line is set apart so.
 */
export function joinGroups(groups: readonly string[], choices: Choices): string {
  if (groups.length >= 3 && groups.every(isOneDigit) && choices.below(3) === 0) {
    return groups.join(', ');
  }
  const marks = groups.map((_, at) => (at === 0 ? '' : choices.pick([' ', ' ', ', '])));
  const everyOne = groups.every(isOneDigit) && !marks.includes(' ');
  return groups.reduce((line, group, at) => {
    const pauseAfter = marks[at + 1] !== ' ';
    const mark = group === 'oh' && pauseAfter && !everyOne ? ' ' : (marks[at] ?? ' ');
    return `${line}${mark}${group}`;
  });
}
