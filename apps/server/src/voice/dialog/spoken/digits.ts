import { PLEASE, isFiller, isSound, phraseOf, readTranscript, type Heard } from './heard.js';
import { SPOKEN_CODE_LENGTH, type ReadSpokenDigits, type SpokenDigits } from './types.js';

/*
 * The digits of a code said aloud, or written by the platform as numerals. A number that can be
 * read in two ways, and any word that is no part of a code, make the whole transcript unclear: a
 * digit is never guessed.
 */

const UNITS: ReadonlyMap<string, string> = new Map([
  ['zero', '0'],
  ['one', '1'],
  ['two', '2'],
  ['three', '3'],
  ['four', '4'],
  ['five', '5'],
  ['six', '6'],
  ['seven', '7'],
  ['eight', '8'],
  ['nine', '9'],
]);
const TEENS: ReadonlyMap<string, string> = new Map([
  ['ten', '10'],
  ['eleven', '11'],
  ['twelve', '12'],
  ['thirteen', '13'],
  ['fourteen', '14'],
  ['fifteen', '15'],
  ['sixteen', '16'],
  ['seventeen', '17'],
  ['eighteen', '18'],
  ['nineteen', '19'],
]);
/** The first digit of each: "forty" is 40, and "forty eight" 48. */
const TENS: ReadonlyMap<string, string> = new Map([
  ['twenty', '2'],
  ['thirty', '3'],
  ['forty', '4'],
  ['fifty', '5'],
  ['sixty', '6'],
  ['seventy', '7'],
  ['eighty', '8'],
  ['ninety', '9'],
]);
/** Said before exactly one single digit: "double two". */
const MULTIPLIERS: ReadonlyMap<string, number> = new Map([
  ['double', 2],
  ['triple', 3],
]);
/** Zero, but only among digits: "oh" alone is an exclamation. */
const LETTER_ZERO: ReadonlySet<string> = new Set(['oh', 'o']);

/** Words of a number that give no certain digits. */
const UNREADABLE_NUMBERS: ReadonlySet<string> = new Set(
  [
    'hundred hundreds thousand thousands lakh lakhs lac crore crores million billion dozen',
    'half quarter point plus minus times percent twice treble quadruple nil nought naught',
    'zeros zeroes ones twos threes fours fives sixes sevens eights nines',
    'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth',
    'thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth',
    'thirtieth fortieth fiftieth sixtieth seventieth eightieth ninetieth hundredth',
  ].flatMap((line) => line.split(' ')),
);
/** Words that may be a digit misheard. Said with other words and no number they are just words. */
const MAYBE_NUMBERS: ReadonlySet<string> = new Set([
  'to',
  'too',
  'for',
  'fore',
  'ate',
  'won',
  'and',
]);

/** Phrases that announce the digits. */
export const CODE_LEADS: readonly string[] = [
  'my code is',
  'the code is',
  'code is',
  'my code',
  'the code',
  'code',
  'my number is',
  'the number is',
  "it's",
  'it is',
];
const LEADS: ReadonlySet<string> = new Set(CODE_LEADS);

/** What may open a whole code, before a lead phrase too: "okay, my code is ...". */
const CODE_OPENER = /^(?:okay so|ok so|okay|ok|so)(?: |$)/u;
/** What may follow a whole code, and the words any of it starts with. */
const CODE_CLOSERS: ReadonlySet<string> = new Set([
  PLEASE,
  'thanks',
  'thank you',
  `${PLEASE} thanks`,
  `${PLEASE} thank you`,
]);
const CLOSING_WORDS: ReadonlySet<string> = new Set([PLEASE, 'thanks', 'thank']);

const NUMERAL = /^\d+$/u;
const ONE_NUMERAL = /^\d$/u;
const ENDING_ZEROS = /[1-9](0+)$/u;
/** Anything between two words but spaces, or a hyphen that joins them. */
const PAUSE = /[^\s-]|-\s|\s-/u;
/**
 * What makes digits something else than a code: a decimal point, a time, a dash with a space before
 * it, which may be a minus sign ("4-8-2" has none), and "uh-oh", which holds no zero.
 */
const NOT_A_CODE = /(?:^|[^.])\.\d|\d\s*:|(?:^|\s)[-–—]\s*[\da-z]|\buh[\s-]+oh\b/u;

function isNumber(word: string): boolean {
  return (
    /\d/u.test(word) ||
    UNITS.has(word) ||
    TEENS.has(word) ||
    TENS.has(word) ||
    MULTIPLIERS.has(word) ||
    UNREADABLE_NUMBERS.has(word)
  );
}

/** The one digit a word says, or undefined. */
function singleDigit(word: string): string | undefined {
  if (ONE_NUMERAL.test(word)) return word;
  return LETTER_ZERO.has(word) ? '0' : UNITS.get(word);
}

/**
 * How many digits a number has; 0 for a word that is no number by itself, and for zero and a
 * numeral that starts with it, which end no larger number: "100 03" is only 1 0 0 0 3.
 */
function lengthOfNumber(word: string): number {
  if (NUMERAL.test(word)) return word.startsWith('0') ? 0 : word.length;
  if (TEENS.has(word) || TENS.has(word)) return 2;
  return UNITS.has(word) && UNITS.get(word) !== '0' ? 1 : 0;
}

/** True when a numeral and the next number may be one number in parts: "400 82", "40 eight". */
function mayBeOneNumber(numeral: string, next: string): boolean {
  const zeros = ENDING_ZEROS.exec(numeral)?.[1]?.length ?? 0;
  const length = lengthOfNumber(next);
  return length > 0 && length <= zeros;
}

/** How many digits it takes to show that the caller sets each one apart. */
const FEWEST_SET_APART = 3;

/** One word of the digits, and the pause before it. */
interface Said {
  readonly word: string;
  /** The marks and the sounds of thinking before the word, without spaces; empty for no pause. */
  readonly pause: string;
}

/** The words from `start`, without the sounds of thinking. */
function saidFrom({ words, gaps }: Heard, start: number): Said[] {
  const said: Said[] = [];
  let between = '';
  for (const [at, word] of words.entries()) {
    between += gaps[at] ?? '';
    if (isSound(word)) {
      between += word;
    } else {
      const pause = PAUSE.test(between) ? between.replaceAll(/\s+/gu, '') : '';
      if (at >= start) said.push({ word, pause });
      between = '';
    }
  }
  return said;
}

/**
 * True when an "oh" may be an exclamation: it stands alone between pauses, or between a pause and
 * the end ("four eight two, oh, one five"). Where every digit is set apart by the same pause, as in
 * "four, eight, two, oh, one, five", it is one of them. Two digits are too few to tell: "five. Oh."
 */
function mayExclaim(said: readonly Said[]): boolean {
  const alone = said.some(
    ({ word, pause }, at) => LETTER_ZERO.has(word) && pause !== '' && said[at + 1]?.pause !== '',
  );
  if (!alone) return false;
  if (said.length < FEWEST_SET_APART) return true;
  const apart = said.slice(1).every(({ pause }) => pause !== '' && pause === said[1]?.pause);
  return !apart || said.some(({ word }) => singleDigit(word) === undefined);
}

/** The digits the words say; null when any word of them is not certain. */
function digitsOf(said: readonly Said[]): string | null {
  if (mayExclaim(said)) return null;
  let digits = '';
  for (let at = 0; at < said.length; at += 1) {
    const word = said[at]?.word ?? '';
    const next = said[at + 1]?.word ?? '';
    const paused = (said[at + 1]?.pause ?? '') !== '';
    const nextDigit = singleDigit(next);
    const times = MULTIPLIERS.get(word);
    const tens = TENS.get(word);
    if (times !== undefined) {
      if (nextDigit === undefined || paused) return null;
      digits += nextDigit.repeat(times);
      at += 1;
    } else if (tens !== undefined && nextDigit !== undefined && nextDigit !== '0') {
      // "Forty, eight" and "forty 8" may be 48 or 40 and 8.
      if (!UNITS.has(next) || paused) return null;
      digits += tens + nextDigit;
      at += 1;
    } else if (tens !== undefined) {
      digits += `${tens}0`;
    } else if (NUMERAL.test(word)) {
      if (mayBeOneNumber(word, next)) return null;
      digits += word;
    } else {
      const one = singleDigit(word) ?? TEENS.get(word);
      if (one === undefined) return null;
      digits += one;
    }
  }
  return digits;
}

const NONE: SpokenDigits = Object.freeze({ kind: 'none' });
const UNCLEAR: SpokenDigits = Object.freeze({ kind: 'unclear' });

/**
 * The digits of a transcript already read. `leads` are the phrases that may announce them. Only
 * after one is a first "oh" a zero: "oh, four eight two" may open with a sigh. `openings` may stand
 * before the digits too, but announce nothing. Words such as "okay" and "thank you" may stand around
 * a whole code, and around nothing else: "two please" orders something.
 */
export function digitsIn(
  heard: Heard,
  leads: ReadonlySet<string>,
  openings: readonly string[] = [],
): SpokenDigits {
  const { words, text } = heard;
  if (!words.some(isNumber)) {
    const others = words.filter((word) => !isFiller(word) && !LETTER_ZERO.has(word));
    return others.length > 0 && others.every((word) => MAYBE_NUMBERS.has(word)) ? UNCLEAR : NONE;
  }
  if (NOT_A_CODE.test(text)) return UNCLEAR;
  const start = words.findIndex((word) => isNumber(word) || LETTER_ZERO.has(word));
  const before = phraseOf(words.slice(0, start));
  const lead = before.replace(CODE_OPENER, '');
  if (!leads.has(lead)) {
    const mayOpen = lead === '' || openings.includes(lead);
    if (!mayOpen || LETTER_ZERO.has(words[start] ?? '')) return UNCLEAR;
  }
  const said = saidFrom(heard, start);
  const close = said.findIndex(({ word }) => CLOSING_WORDS.has(word));
  const end = close < 0 ? said.length : close;
  const after = said.slice(end).map(({ word }) => word);
  if (after.length > 0 && !CODE_CLOSERS.has(after.join(' '))) return UNCLEAR;
  const digits = digitsOf(said.slice(0, end));
  const wholeOnly = lead !== before || after.length > 0;
  if (digits === null || (wholeOnly && digits.length !== SPOKEN_CODE_LENGTH)) return UNCLEAR;
  return { kind: 'digits', digits };
}

export const spokenDigits: ReadSpokenDigits = (transcript) => {
  const heard = readTranscript(transcript);
  return heard === null ? UNCLEAR : digitsIn(heard, LEADS);
};
