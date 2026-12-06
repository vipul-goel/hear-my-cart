import { isPaise, type Paise } from '@hear-my-cart/domain/money';

const ONES = [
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

const TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
] as const;

const CRORE = 10_000_000;
const LAKH = 100_000;
const THOUSAND = 1000;

/** Words for 1 to 99. */
function underHundred(n: number): string {
  if (n < 20) return ONES[n] as string;
  const tens = TENS[Math.floor(n / 10)] as string;
  const ones = n % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] as string}`;
}

/** Words for 1 to 999. */
function underThousand(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (hundreds > 0) parts.push(`${ONES[hundreds] as string} hundred`);
  if (rest > 0) parts.push(underHundred(rest));
  return parts.join(' ');
}

/** Words for a whole number from 1 up, in the Indian system. Crores are counted by the same rules. */
function indianWords(n: number): string {
  const parts: string[] = [];
  let rest = n;
  if (rest >= CRORE) {
    const crores = Math.floor(rest / CRORE);
    parts.push(`${indianWords(crores)} crore`);
    rest -= crores * CRORE;
  }
  if (rest >= LAKH) {
    const lakhs = Math.floor(rest / LAKH);
    parts.push(`${underHundred(lakhs)} lakh`);
    rest -= lakhs * LAKH;
  }
  if (rest >= THOUSAND) {
    const thousands = Math.floor(rest / THOUSAND);
    parts.push(`${underHundred(thousands)} thousand`);
    rest -= thousands * THOUSAND;
  }
  if (rest > 0) parts.push(underThousand(rest));
  return parts.join(' ');
}

/**
 * An amount of money spoken in words, with Indian numbering: "one lakh fourteen thousand rupees".
 * Lower case, no digits, no currency sign, no hyphens. A value that is not valid paise throws a
 * `RangeError`; nothing is rounded or guessed.
 */
export function amountInWords(amount: Paise): string {
  if (!isPaise(amount)) throw new RangeError('amount is not a valid number of paise');
  const rupees = Math.floor(amount / 100);
  const paise = amount % 100;
  if (rupees === 0 && paise === 0) return 'zero rupees';
  const parts: string[] = [];
  if (rupees > 0) parts.push(`${indianWords(rupees)} ${rupees === 1 ? 'rupee' : 'rupees'}`);
  if (paise > 0) parts.push(`${underHundred(paise)} ${paise === 1 ? 'paisa' : 'paise'}`);
  return parts.join(' and ');
}
