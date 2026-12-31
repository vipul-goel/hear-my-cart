/*
 * The small words of the answers: counts, amounts, names, units and sizes, and why a fact cannot be
 * given. The rules at the head of `index.ts` hold for them.
 */
import { isPaise } from '@hear-my-cart/domain/money';

import type { FactsUnavailableReason, SpokenItem } from '../../../services/facade.js';
import { amountInWords } from '../amount.js';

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

const LAKH = 100_000;
const CRORE = 10_000_000;

/** A line quantity, 0 to 99, in words; null for anything else. */
export function countInWords(count: number): string | null {
  if (!Number.isInteger(count) || count < 0 || count > 99) return null;
  if (count < 20) return ONES[count] ?? null;
  const tens = TENS[Math.floor(count / 10)] ?? '';
  const ones = count % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] ?? ''}`;
}

/** A count over several lines, up to 99,999, in words; null for anything else. */
export function sumInWords(count: number): string | null {
  if (!Number.isInteger(count) || count < 0) return null;
  if (count < 100) return countInWords(count);
  const thousands = Math.floor(count / 1000);
  const above = countInWords(thousands);
  if (above === null) return null;
  const hundreds = Math.floor((count % 1000) / 100);
  const rest = count % 100;
  return [
    thousands === 0 ? null : `${above} thousand`,
    hundreds === 0 ? null : `${countInWords(hundreds) ?? ''} hundred`,
    rest === 0 ? null : countInWords(rest),
  ]
    .filter((part) => part !== null)
    .join(' ');
}

/** An amount of paise in words; null when the value is not an amount, so it is never guessed. */
export function moneyInWords(paise: number): string | null {
  return isPaise(paise) ? amountInWords(paise) : null;
}

export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The item's spoken name, as it stands inside a sentence. */
export function nameOf(item: SpokenItem): string {
  const spoken = item.spokenName.trim();
  return spoken === '' ? 'this item' : spoken;
}

/** The item's spoken name, as it stands at the start of a sentence. */
export function startOf(item: SpokenItem): string {
  return capitalized(nameOf(item));
}

/** "two packets", "one bag"; null when the count is not a line quantity. */
export function unitsOf(item: SpokenItem, count: number): string | null {
  const words = countInWords(count);
  if (words === null) return null;
  return `${words} ${count === 1 ? item.unit : item.unitPlural}`;
}

/** "Two packets are on the register." Null when the count is not a line quantity. */
export function onRegister(item: SpokenItem, count: number): string | null {
  const units = unitsOf(item, count);
  if (units === null) return null;
  return `${capitalized(units)} ${count === 1 ? 'is' : 'are'} on the register.`;
}

/** True when the leading word of a whole number, said in words, starts with a vowel sound. */
function numberTakesAn(value: number): boolean {
  const underHundred = (part: number): boolean =>
    part === 8 || part === 11 || part === 18 || (part >= 80 && part <= 89);
  if (value >= CRORE) return numberTakesAn(Math.floor(value / CRORE));
  if (value >= LAKH) return underHundred(Math.floor(value / LAKH));
  if (value >= 1000) return underHundred(Math.floor(value / 1000));
  if (value >= 100) return Math.floor(value / 100) === 8;
  return underHundred(value);
}

/** "a" or "an" before a size label: "a 5 kg bag", "an 8 kg bag". */
function articleFor(phrase: string): 'a' | 'an' {
  const digits = /^\d+/.exec(phrase);
  if (digits !== null) return numberTakesAn(Number(digits[0])) ? 'an' : 'a';
  if (/^(?:one\b|uni|use|usu|eu)/i.test(phrase)) return 'a';
  return /^[aeiou]/i.test(phrase) ? 'an' : 'a';
}

/** The item's size from the catalog, with its unit: "a 5 kg bag". */
export function sizeOf(item: SpokenItem): string {
  const size = item.size.trim();
  return size === '' ? `a ${item.unit}` : `${articleFor(size)} ${size} ${item.unit}`;
}

/** "a", "a and b", "a, b and c". */
export function listed(parts: readonly string[]): string {
  const last = parts.at(-1) ?? '';
  return parts.length < 2 ? last : `${parts.slice(0, -1).join(', ')} and ${last}`;
}

/** How many entries of a list are said at once. */
export const LISTED_AT_ONCE = 6;

/** These parts in one sentence; after six, how many more there are. */
export function cappedList(parts: readonly string[]): string {
  if (parts.length <= LISTED_AT_ONCE) return listed(parts);
  const more = sumInWords(parts.length - LISTED_AT_ONCE);
  return listed([...parts.slice(0, LISTED_AT_ONCE), more === null ? 'others' : `${more} more`]);
}

/** The names of these items in one sentence. */
export function namesOf(items: readonly SpokenItem[]): string {
  return cappedList(items.map(nameOf));
}

export const PRICES_INCOMPLETE = 'the price information is incomplete';
export const DISCOUNTS_INCOMPLETE = 'the discount information is incomplete';
export const QUERY_FALLBACK = 'I cannot answer that right now.';

/** Why no fact of the bill can be given now. */
export function becauseOf(reason: FactsUnavailableReason): string {
  switch (reason) {
    case 'notLinked':
      return 'this call is not connected to a bill';
    case 'stale':
      return 'the register has stopped sending updates';
    case 'gap':
      return 'some updates from the register were missed';
    default:
      return 'the bill cannot be checked';
  }
}
