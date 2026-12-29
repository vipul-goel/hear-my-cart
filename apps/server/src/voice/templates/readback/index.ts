import type { DraftFacts, LineFacts, SpokenItem } from '../../../services/facade.js';

/**
 * The words the consent gate reads before a yes or a key 1 can count: a draft's readback, and the
 * offer to withdraw an open request.
 *
 * Rules the templates keep:
 * - A readback is rendered from the draft's facts: the line as it stood at the version the draft
 *   is bound to, and the proposal. It is rendered again for every replay, from the same facts, so
 *   every reading says exactly what a yes or a key 1 would send.
 * - It names the exact item and variant from the catalog (the spoken name, the size and the unit),
 *   never the caller's words. For a quantity change it says the current quantity and the proposed
 *   absolute quantity in the given form "Ask the cashier to change two packets to one?"; for a
 *   removal, that the item is to be removed, with the quantity the bill shows; for a review, the
 *   exact review type. A proposed quantity of zero is read as a removal.
 * - It ends with its question, which a yes or a no answers, and names no key. Asked for with the
 *   keys, for a caller the call has failed to understand or who asked which keys there are, it says
 *   the same and then that yes and no can be said or pressed. While speech is paused nothing that is
 *   said can be an answer, so then it says the same and names the keys alone. What the question asks
 *   is the same in every form.
 * - Counts are said in words. A fact that cannot be said exactly (a count outside 0 to 99, a line
 *   that is not the draft's, an item with no name) gives no readback at all: the empty text is
 *   never sent, so nothing invites a yes or a key 1.
 * - Both templates are total: they return text for any input and never throw.
 */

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

/**
 * What follows the question of a readback or of an offer to withdraw when it is read with the keys,
 * the space before it included.
 */
export const ANSWER_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
/** What follows it while speech is paused, when only a key can be an answer. */
export const ANSWER_KEYS_ALONE = ' Press 1 for yes, 2 for no.';

/** What a question can be followed by: nothing, or one of the two sentences about the keys. */
export type QuestionEnding = '' | typeof ANSWER_KEYS | typeof ANSWER_KEYS_ALONE;

/** A count from 0 to 99 in words, or null for anything else. */
function countInWords(count: number): string | null {
  if (!Number.isSafeInteger(count) || count < 0 || count > 99) return null;
  if (count < 20) return ONES[count] ?? null;
  const tens = TENS[Math.floor(count / 10)] ?? '';
  const ones = count % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] ?? ''}`;
}

function sentenceStart(text: string): string {
  return `${text.charAt(0).toLocaleUpperCase('en')}${text.slice(1)}`;
}

/** "Instant coffee, 200 g packet.": the catalog's name, size and unit. Null without a name. */
function labelOf(item: SpokenItem): string | null {
  const name = item.spokenName.trim();
  if (name === '') return null;
  const variant = [item.size.trim(), item.unit.trim()].filter((part) => part !== '').join(' ');
  return variant === '' ? `${sentenceStart(name)}.` : `${sentenceStart(name)}, ${variant}.`;
}

/** "two packets", "one packet"; null when the count is not a line quantity. */
function unitsOf(item: SpokenItem, count: number): string | null {
  const words = countInWords(count);
  if (words === null) return null;
  const unit = (count === 1 ? item.unit : item.unitPlural).trim();
  return unit === '' ? null : `${words} ${unit}`;
}

function removal(label: string, line: LineFacts): string {
  const shown = unitsOf(line.item, line.quantity);
  if (shown === null || line.quantity === 0) return '';
  return `${label} The bill shows ${shown}. Ask the cashier to remove this item from the bill?`;
}

function readbackOf({ draft, line }: DraftFacts): string {
  if (line.lineId !== draft.lineId || line.version !== draft.lineVersion) return '';
  const label = labelOf(line.item);
  if (label === null) return '';
  switch (draft.kind) {
    case 'setQuantity': {
      const proposed = draft.proposedQuantity;
      if (proposed === null) return '';
      if (proposed === 0) return removal(label, line);
      const from = unitsOf(line.item, line.quantity);
      const to = countInWords(proposed);
      if (from === null || to === null || proposed === line.quantity) return '';
      return `${label} Ask the cashier to change ${from} to ${to}?`;
    }
    case 'remove':
      return removal(label, line);
    case 'priceReview':
      return `${label} Ask the cashier for a price review of this item?`;
    case 'discountReview':
      return `${label} Ask the cashier for a discount review of this item?`;
    default:
      return '';
  }
}

/** A question with what follows it. No question gives no words, whatever would follow. */
function asked(question: string, ending: QuestionEnding): string {
  return question === '' ? '' : `${question}${ending}`;
}

/**
 * A draft's readback, for example "Instant coffee, 200 g packet. Ask the cashier to change two
 * packets to one?", with `ending` after it. Empty when a fact cannot be said exactly.
 */
export function draftReadback(facts: DraftFacts, ending: QuestionEnding = ''): string {
  try {
    return asked(readbackOf(facts), ending);
  } catch {
    return '';
  }
}

/**
 * The offer to withdraw an open request, for example "Do you want to withdraw your request for
 * instant coffee?", with `ending` after it. Without an item it speaks of "your request".
 */
export function withdrawOffer(item: SpokenItem | null, ending: QuestionEnding = ''): string {
  let name = '';
  try {
    name = item?.spokenName.trim() ?? '';
  } catch {
    name = '';
  }
  const request = name === '' ? 'your request' : `your request for ${name}`;
  return asked(`Do you want to withdraw ${request}?`, ending);
}
