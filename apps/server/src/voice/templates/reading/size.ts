/*
 * The size of an item as it is said when the item is scanned: "two hundred grams" for "200 g".
 */
import type { SpokenItem } from '../../../services/facade.js';
import { countInWords, sumInWords } from '../query/words.js';

/** The units of a size label that have words of their own: for one, and for any other number. */
const MEASURES: ReadonlyMap<string, readonly [one: string, other: string]> = new Map([
  ['kg', ['kilo', 'kilos']],
  ['g', ['gram', 'grams']],
  ['l', ['litre', 'litres']],
  ['ml', ['millilitre', 'millilitres']],
]);

const MEASURED = /^(\d{1,5})(?:\.(\d{1,3}))?\s?(kg|g|ml|l)$/i;

/**
 * "five kilos" for the label "5 kg", and "one point five litres" for "1.5 l"; null for a label that is
 * not a number with one of these units.
 */
export function measureInWords({ size }: Pick<SpokenItem, 'size'>): string | null {
  const [, whole, part, unit] = MEASURED.exec(size.trim()) ?? [];
  const measure = MEASURES.get(unit?.toLowerCase() ?? '');
  const number = whole === undefined ? null : sumInWords(Number(whole));
  if (measure === undefined || number === null) return null;
  const [one, other] = measure;
  if (part === undefined) return `${number} ${Number(whole) === 1 ? one : other}`;
  const digits = [...part].map((digit) => countInWords(Number(digit)) ?? '');
  return `${number} point ${digits.join(' ')} ${other}`;
}
