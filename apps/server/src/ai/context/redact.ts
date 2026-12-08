import type { RedactedText } from '../types.js';

/*
 * Redaction of text before it can reach the language model. Phone numbers, codes, session keys
 * and long digit runs are never sent, except as listed under "Out of reach" below.
 * The rules, applied in this order:
 *
 *   1. bound the raw input to RAW_INPUT_FACTOR times the limit; when that cuts it, the word or
 *      number at the end is dropped whole, as at any cut;
 *   2. normalise: compatibility forms (full-width digits become plain digits), invisible format
 *      characters removed, every run of whitespace or control characters made one space;
 *   3. cut to the length limit; a word cut in half at the end is dropped whole, and so are any
 *      numbers, separators and filler words left before it;
 *   4. anything shaped like an email address is replaced;
 *   5. a key-like token is replaced (see `isKeyLike`): every identifier shape the service
 *      generates (opaque IDs of KEY_LIKE_LENGTH or more characters, call handles, relay tokens,
 *      UUIDs) and long base64 or signed values. Ordinary words, hyphenated or not ("sugar-free",
 *      "ready-to-eat", "COF-I"), stay. A token of digits and symbols with no letter and more than
 *      four digits is left to rule 6, which removes it whole, so that its digits count towards
 *      a split code under rule 7;
 *   6. a run of numbers holding four or more digits in total is replaced. A number is a group of
 *      digits in any script or a spoken number word ("four", "naught", "twenty", "double"). The
 *      single letter "o", as said for zero, is a number word too: next to another number it joins
 *      the run ("four o eight o one o" is one run of six digits); on its own it is a one-digit
 *      number like any other ("o dear, remove the bread" stays). Two numbers belong to one run
 *      when nothing but characters that are neither letters nor digits (any punctuation, of any
 *      length) and filler words said aloud ("um", "and", "dash", "dot", "hash", ...) stand
 *      between them. A leading plus or parenthesis goes with the run. A size, a group of at most
 *      three digits followed by a unit ("200 g", "500ml", "1 kilo"), is kept and ends a run on
 *      both sides, unless it and the count before it hold more than SIZE_CONTEXT_DIGITS digits
 *      together ("448 811 g" is removed). One- and two-digit numbers on their own stay, so a
 *      quantity from 0 to 99 survives ("make it 2", "twenty two", "make it one 200 g packet");
 *   7. when all the runs of the text hold SPLIT_CODE_DIGITS (six, the length of a pairing code)
 *      or more digits together, whatever words stand between them, every run is replaced, the
 *      short ones too. Kept sizes do not count and stay. So a code split by an ordinary word is
 *      removed whole: "482 sorry 915", "4 x 8 x 2 x 9 x 1 x 5", "415 area 555 0123". One
 *      exception keeps a quantity said beside a whole code: when every run but one holds six or
 *      more digits (a complete code or longer, removed whole by rule 6), and that one run holds
 *      at most QUANTITY_BESIDE_CODE_DIGITS (two) digits, that one run stays ("my code is 448811,
 *      make it 2" keeps "2"). It does not apply when the runs shorter than six digits hold three
 *      or more digits together, when there are two or more of them ("448811 sorry 1 sorry 2"
 *      loses both), or when the only longer run holds four or five digits ("48 sorry 2915").
 *
 * Over-redaction that follows from rule 7: several small quantities in one text are all removed
 * once they reach six digits together ("make it 12 not 15 or maybe 20" loses all three), and so
 * are two or more small quantities said in the same text as a removed code or phone number.
 * Number words count as digits whatever they mean: "one" as a pronoun, "oh", a size said in
 * words (only a size written in digits is kept). So an ordinary sentence that holds six digits'
 * worth of them loses every number but a kept size, a real quantity included, unless the
 * exception of rule 7 applies: "oh, one more, not that one, the big one, the instant one, make
 * it two" becomes "[removed] more, not that [removed], the big [removed], the instant [removed],
 * make it [removed]", and "change the five hundred gram pack to the two hundred gram pack"
 * becomes "change the [removed] gram pack to the [removed] gram pack". Over-redaction is the
 * safe direction, and the model is told never to guess what a marker stood for.
 *
 * Out of reach: up to two digits that stand alone beside a removed run of six or more digits
 * stay, so the first or last one or two digits of a longer number split there by an ordinary
 * word can reach the model ("98888444 sorry 44" keeps "44"); a code said only in part, fewer than
 * six digits in all ("four eight two sorry nine one"); a code split so that one half reads as a
 * size, which keeps both halves ("448 sorry 811 g" stays whole: "811 g" is a size and starts no
 * run, and "448" alone holds three digits, so all six digits reach the model); digits said as
 * homophones or slang ("for", "to", "won", "ate"); number words in other languages; digits
 * spelled letter by letter; and a number word joined to letters without a break ("fourfour").
 * The digits are counted within one text: two texts in one request, or two requests, are counted
 * apart, so a code split between them is judged in parts.
 */

/** What replaces removed text. It holds no digit and no number word. */
export const REDACTION_MARKER = '[removed]';

/** A run of numbers with at least this many digits is removed. */
export const MIN_REDACTED_DIGITS = 4;

/** When all runs of a text hold at least this many digits together, every run is removed. */
export const SPLIT_CODE_DIGITS = 6;

/** The most digits a lone quantity beside complete codes may hold and still stay. */
export const QUANTITY_BESIDE_CODE_DIGITS = 2;

/** A token that is not an ordinary word, with at least this many characters, is removed. */
export const KEY_LIKE_LENGTH = 10;

/** A single word of at least this many letters is removed: a call handle is 20 letters. */
export const LONG_WORD_LENGTH = 20;

/** The most digits a count and the size after it may hold together for the size to be kept. */
export const SIZE_CONTEXT_DIGITS = 4;

/** The most digits a size may hold. */
const MAX_SIZE_DIGITS = 3;

/** How much raw input is looked at, as a multiple of the length limit. Bounds the work. */
const RAW_INPUT_FACTOR = 4;

/** Number words and how many digits each stands for. */
const NUMBER_WORDS: ReadonlyMap<string, number> = new Map([
  ['zero', 1],
  ['oh', 1],
  // The letter said for zero: "four o eight".
  ['o', 1],
  ['nought', 1],
  ['naught', 1],
  ['aught', 1],
  ['ought', 1],
  ['nil', 1],
  ['one', 1],
  ['two', 1],
  ['three', 1],
  ['four', 1],
  ['five', 1],
  ['six', 1],
  ['seven', 1],
  ['eight', 1],
  ['nine', 1],
  ['ten', 2],
  ['eleven', 2],
  ['twelve', 2],
  ['thirteen', 2],
  ['fourteen', 2],
  ['fifteen', 2],
  ['sixteen', 2],
  ['seventeen', 2],
  ['eighteen', 2],
  ['nineteen', 2],
  ['twenty', 2],
  ['thirty', 2],
  ['forty', 2],
  ['fifty', 2],
  ['sixty', 2],
  ['seventy', 2],
  ['eighty', 2],
  ['ninety', 2],
  ['hundred', 2],
  ['thousand', 3],
  ['lakh', 5],
  ['lakhs', 5],
  ['million', 6],
  ['crore', 7],
  ['crores', 7],
  ['billion', 9],
  // "double five" is two digits, "triple seven" three.
  ['double', 1],
  ['triple', 2],
]);

/** Tens words: a unit word right after one adds no digit ("twenty two" is two digits). */
const TENS_WORDS: ReadonlySet<string> = new Set([
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
]);

const UNIT_WORDS: ReadonlySet<string> = new Set([
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
]);

/** Words said between the digits of one number; they do not end a run. */
export const FILLER_WORDS: ReadonlySet<string> = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'er',
  'erm',
  'hmm',
  'and',
  'then',
  'dash',
  'hyphen',
  'dot',
  'point',
  'space',
  'comma',
  'slash',
  'star',
  'hash',
  'pound',
  'plus',
]);

/** Units of size: a group of at most three digits right before one is a size. */
export const SIZE_UNITS: ReadonlySet<string> = new Set([
  'g',
  'gm',
  'gms',
  'gram',
  'grams',
  'kg',
  'kgs',
  'kilo',
  'kilos',
  'kilogram',
  'kilograms',
  'ml',
  'l',
  'litre',
  'litres',
  'liter',
  'liters',
]);

/** Characters right before a run that open the number and are removed with it. */
const LEADING_CHARACTERS: ReadonlySet<string> = new Set(['+', '(']);

const DIGIT = /^\p{Nd}$/u;
const LETTER = /^\p{L}$/u;
const FORMAT_CHARACTERS = /\p{Cf}/gu;
const SPACE_OR_CONTROL = /[\s\p{Cc}\p{Zl}\p{Zp}]+/gu;
const EMAIL_LIKE = /[^\s@]+@[^\s@]+/gu;
/** A candidate key: letters, digits and the characters of base64, URL-safe base64 and IDs. */
const TOKEN = /[\p{L}\p{Nd}_+/=-]+/gu;
const ANY_LETTER = /\p{L}/u;
const ANY_DIGIT = /\p{Nd}/gu;
/** One part of an ordinary word: capitalised or lower-case letters, or an all-capital acronym. */
const WORD_PART = /^(?:\p{Lu}?\p{Ll}+|\p{Lu}+)$/u;
const MARKER_RUN = /\[removed\](?:[^\p{L}\p{Nd}]*\[removed\])+/gu;

type TokenKind = 'number' | 'filler' | 'gap' | 'word';

interface Token {
  readonly start: number;
  readonly end: number;
  readonly kind: TokenKind;
  /** For a number: how many digits it stands for. */
  readonly digits: number;
  readonly tens: boolean;
  readonly unit: boolean;
  /** A group of at most three digits followed by a unit of size. */
  readonly size: boolean;
  /** The lower-case text of a word. */
  readonly word: string;
}

function token(start: number, end: number, kind: TokenKind, fields: Partial<Token> = {}): Token {
  return {
    start,
    end,
    kind,
    digits: 0,
    tens: false,
    unit: false,
    size: false,
    word: '',
    ...fields,
  };
}

/** Splits text into digit groups, words and single other characters, and marks sizes. Linear. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const characters = Array.from(text);
  let offset = 0;
  let index = 0;
  while (index < characters.length) {
    const first = characters[index] ?? '';
    const start = offset;
    if (first === '[' && text.startsWith(REDACTION_MARKER, offset)) {
      // A marker is one word: it ends a run and is never cut in half.
      offset += REDACTION_MARKER.length;
      index += REDACTION_MARKER.length;
      tokens.push(token(start, offset, 'word', { word: REDACTION_MARKER }));
    } else if (DIGIT.test(first)) {
      let digits = 0;
      while (index < characters.length && DIGIT.test(characters[index] ?? '')) {
        offset += (characters[index] ?? '').length;
        digits += 1;
        index += 1;
      }
      tokens.push(token(start, offset, 'number', { digits }));
    } else if (LETTER.test(first)) {
      let word = '';
      while (index < characters.length && LETTER.test(characters[index] ?? '')) {
        word += characters[index] ?? '';
        offset += (characters[index] ?? '').length;
        index += 1;
      }
      const lower = word.toLowerCase();
      const digits = NUMBER_WORDS.get(lower);
      if (digits !== undefined) {
        tokens.push(
          token(start, offset, 'number', {
            digits,
            tens: TENS_WORDS.has(lower),
            unit: UNIT_WORDS.has(lower),
            word: lower,
          }),
        );
      } else {
        tokens.push(
          token(start, offset, FILLER_WORDS.has(lower) ? 'filler' : 'word', { word: lower }),
        );
      }
    } else {
      offset += first.length;
      index += 1;
      tokens.push(token(start, offset, 'gap', { word: first }));
    }
  }
  return markSizes(tokens);
}

/** Marks each digit group of at most three digits that a unit of size follows. */
function markSizes(tokens: readonly Token[]): Token[] {
  return tokens.map((current, index) => {
    if (current.kind !== 'number' || current.word !== '' || current.digits > MAX_SIZE_DIGITS) {
      return current;
    }
    let next = index + 1;
    while (tokens[next]?.kind === 'gap' && tokens[next]?.word === ' ') next += 1;
    const after = tokens[next];
    return after?.kind === 'word' && SIZE_UNITS.has(after.word)
      ? { ...current, size: true }
      : current;
  });
}

/** The index of the next number after `index` with only gaps and fillers between, if any. */
function nextJoinedNumber(tokens: readonly Token[], index: number): number | undefined {
  let next = index + 1;
  while (tokens[next]?.kind === 'gap' || tokens[next]?.kind === 'filler') next += 1;
  return tokens[next]?.kind === 'number' ? next : undefined;
}

/** A run of numbers: the indexes of its first and last tokens and the digits it holds. */
interface NumberRun {
  readonly first: number;
  readonly last: number;
  readonly digits: number;
}

/** Finds every run of numbers, in order. A kept size belongs to no run. Linear. */
function numberRuns(tokens: readonly Token[]): NumberRun[] {
  const runs: NumberRun[] = [];
  let index = 0;
  while (index < tokens.length) {
    const first = tokens[index];
    // A size with no count before it is kept and starts no run.
    if (first?.kind !== 'number' || first.size) {
      index += 1;
      continue;
    }
    let total = first.digits;
    let previousWasTens = first.tens;
    let last = index;
    for (;;) {
      const next = nextJoinedNumber(tokens, last);
      const number = next === undefined ? undefined : tokens[next];
      if (next === undefined || number === undefined) break;
      // A size after a small count ends the run; after a longer number it is part of it.
      if (number.size && total + number.digits <= SIZE_CONTEXT_DIGITS) break;
      total += previousWasTens && number.unit ? 0 : number.digits;
      previousWasTens = number.tens;
      last = next;
    }
    runs.push({ first: index, last, digits: total });
    index = last + 1;
  }
  return runs;
}

/**
 * The one run that stays when every other run holds SPLIT_CODE_DIGITS or more digits and it
 * holds at most QUANTITY_BESIDE_CODE_DIGITS: a quantity said beside a complete code.
 */
function quantityBesideCodes(runs: readonly NumberRun[]): NumberRun | undefined {
  let short: NumberRun | undefined;
  for (const run of runs) {
    if (run.digits >= SPLIT_CODE_DIGITS) continue;
    if (short !== undefined) return undefined;
    short = run;
  }
  return short !== undefined && short.digits <= QUANTITY_BESIDE_CODE_DIGITS ? short : undefined;
}

/**
 * Replaces every run of numbers that holds MIN_REDACTED_DIGITS or more digits, and every run
 * when all of them hold SPLIT_CODE_DIGITS or more together, except a quantity beside complete
 * codes (see `quantityBesideCodes`).
 */
function redactNumberRuns(text: string): string {
  const tokens = tokenize(text);
  const runs = numberRuns(tokens);
  let digits = 0;
  for (const run of runs) digits += run.digits;
  const removeAll = digits >= SPLIT_CODE_DIGITS;
  const kept = removeAll ? quantityBesideCodes(runs) : undefined;
  let out = '';
  let cursor = 0;
  for (const run of runs) {
    if (run === kept) continue;
    if (!removeAll && run.digits < MIN_REDACTED_DIGITS) continue;
    let start = tokens[run.first]?.start ?? cursor;
    for (let back = run.first - 1; back >= 0; back -= 1) {
      const before = tokens[back];
      if (before?.kind !== 'gap' || !LEADING_CHARACTERS.has(before.word)) break;
      start = before.start;
    }
    start = Math.max(start, cursor);
    out += `${text.slice(cursor, start)}${REDACTION_MARKER}`;
    cursor = tokens[run.last]?.end ?? cursor;
  }
  return out + text.slice(cursor);
}

/** True for an ordinary word, hyphenated or not: "sugar-free", "Instant", "COF-I", "UHT". */
function isOrdinaryWord(candidate: string): boolean {
  return candidate
    .split('-')
    .every((part) => part.length < LONG_WORD_LENGTH && WORD_PART.test(part));
}

/**
 * True for a token that may be a key or an identifier: anything of KEY_LIKE_LENGTH or more
 * characters that is not an ordinary word. That covers a mix of letters and digits, an
 * underscore or base64 symbol, letters in mixed case inside one part, and one unbroken word of
 * LONG_WORD_LENGTH or more letters (a call handle).
 */
export function isKeyLike(candidate: string): boolean {
  return candidate.length >= KEY_LIKE_LENGTH && !isOrdinaryWord(candidate);
}

/**
 * Replaces a key-like token. A token of digits and symbols with no letter and more than
 * MIN_REDACTED_DIGITS digits is left to the number rules, which always remove it whole (a size
 * after it cannot split it off, since a count and size holding more than SIZE_CONTEXT_DIGITS
 * together are removed), so that its digits count towards a split code (rule 7).
 */
function redactToken(candidate: string): string {
  if (
    !ANY_LETTER.test(candidate) &&
    (candidate.match(ANY_DIGIT) ?? []).length > MIN_REDACTED_DIGITS
  ) {
    return candidate;
  }
  return isKeyLike(candidate) ? REDACTION_MARKER : candidate;
}

/**
 * Drops what may be part of a longer word or number at the end of text that was cut: the last
 * word when `insideWord`, then any numbers, separators and filler words left at the end.
 */
function dropCutEnd(text: string, insideWord: boolean): string {
  let kept = text;
  if (insideWord) {
    const space = kept.lastIndexOf(' ');
    kept = space === -1 ? '' : kept.slice(0, space);
  }
  const tokens = tokenize(kept);
  let end = tokens.length;
  while (end > 0) {
    const last = tokens[end - 1];
    if (last === undefined || last.kind === 'word') break;
    end -= 1;
  }
  return kept.slice(0, tokens[end - 1]?.end ?? 0).trimEnd();
}

/** Cuts text to `maxLength`, dropping a word or number cut in half (see `dropCutEnd`). */
function cut(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const kept = text.slice(0, maxLength);
  const insideWord = !/\s/.test(text.charAt(maxLength)) && !/\s$/.test(kept);
  return dropCutEnd(kept, insideWord);
}

function normalise(text: string): string {
  return text
    .normalize('NFKC')
    .replace(FORMAT_CHARACTERS, '')
    .replace(SPACE_OR_CONTROL, ' ')
    .trim();
}

/**
 * Redacts one piece of text for the model and cuts it to `maxLength` characters. The only way to
 * make a `RedactedText`.
 */
export function redactForModel(text: string, maxLength: number): RedactedText {
  const rawLimit = Math.max(0, maxLength) * RAW_INPUT_FACTOR;
  let result: string;
  if (text.length > rawLimit) {
    // The raw cut may fall inside a word or number hidden among invisible characters, so the
    // end is always treated as cut inside a word.
    result = dropCutEnd(normalise(text.slice(0, rawLimit)), true);
  } else {
    result = normalise(text);
  }
  result = cut(result, maxLength);
  result = result.replace(EMAIL_LIKE, REDACTION_MARKER);
  result = result.replace(TOKEN, redactToken);
  result = redactNumberRuns(result);
  result = result.replace(MARKER_RUN, REDACTION_MARKER);
  // A marker is longer than four digits, so the result can grow past the limit; cut it again.
  result = cut(result, maxLength);
  return result as RedactedText;
}
