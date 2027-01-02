import type { LineTopic, RequestTopic } from '@hear-my-cart/contracts';

import {
  isLineDraftFacts,
  type AddItemDraftFacts,
  type DraftFacts,
  type LineFacts,
  type LineTopicDraftFacts,
  type PlainTopicDraftFacts,
  type SpokenItem,
} from '../../../services/facade.js';
import { NO_DATA } from '../query/open.js';
import { moneyInWords } from '../query/words.js';
import { measureInWords } from '../reading/size.js';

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
 * - An addition is one question: how many, the catalog's name and size of the item of the store, and
 *   the list price of one, in words. A topic for the cashier is one question per topic, with the
 *   item's name for the two topics that can be about a line of the bill. Neither says a reason or a
 *   detail: nothing but the draft is in them.
 * - Its question, which a yes or a no answers, is followed by exactly one short sentence on how to
 *   answer: what to say, and what the yes and the no do. That names no key. Asked for with the keys,
 *   for a caller the call has failed to understand or who asked which keys there are, it says in
 *   place of that sentence that yes and no can be said or pressed. While speech is paused nothing
 *   that is said can be an answer, so then the sentence names the keys alone. What the question asks
 *   is the same in every form.
 * - The sentence after the question holds no question mark, so the last one of a readback is the end
 *   of its question. A spoken yes is judged by when the question itself had been played, where that
 *   is known (`ConfirmationRequest.readback` in `../../session/types.ts`).
 * - Counts are said in words. A fact that cannot be said exactly (a count outside 0 to 99, a line
 *   that is not the draft's, an item with no name) gives no readback at all: the empty text is
 *   never sent, so nothing invites a yes or a key 1. The list price of an addition alone may be left
 *   out: the question then asks for the item and the count, which is all that would be sent.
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
 * What follows the question of a readback as a rule: how to answer it in words. As every ending
 * here, it has the space before it.
 */
export const ANSWER_TO_SEND = ' Please say yes to send it, or no to cancel it.';
/** The same for the question of an offer to withdraw. */
export const ANSWER_TO_WITHDRAW = ' Please say yes to withdraw it, or no to keep it.';
/** What follows either question in place of that when it is read with the keys. */
export const ANSWER_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
/** What follows it while speech is paused, when only a key can be an answer. */
export const ANSWER_KEYS_ALONE = ' Press 1 for yes, 2 for no.';

/** The endings that name the keys, which are the same for both questions. */
export type KeysEnding = typeof ANSWER_KEYS | typeof ANSWER_KEYS_ALONE;
/** What the question of a readback can be followed by: always one of these. */
export type ReadbackEnding = typeof ANSWER_TO_SEND | KeysEnding;
/** What the question of an offer to withdraw can be followed by: always one of these. */
export type OfferEnding = typeof ANSWER_TO_WITHDRAW | KeysEnding;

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

/**
 * "Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty
 * rupees?": how many, the catalog's name, its size, and the list price of one. With more than one the
 * price ends in "each". The size is left out when the item has none, and the price when it is not to
 * be said (`priced`) or is no amount: the question is then about the item and the count alone.
 */
function addition({ draft, storeItem }: AddItemDraftFacts, priced: boolean): string {
  const { item } = storeItem;
  const name = item.spokenName.trim();
  const units = unitsOf(item, draft.quantity);
  if (name === '' || units === null || draft.quantity < 1) return '';
  if (item.sku !== draft.sku || item.variant !== draft.variant) return '';
  const label = item.size.trim();
  const size = label === '' ? '' : `, ${measureInWords(item) ?? label}`;
  const amount = priced ? moneyInWords(storeItem.unitPricePaise) : null;
  const price = amount === null ? '' : `, at ${amount}${draft.quantity === 1 ? '' : ' each'}`;
  return `Ask the cashier to add ${units} of ${name}${size}${price}?`;
}

/**
 * The question of each topic about no item. It says what the topic says and no more: no reason, no
 * detail, and nothing of what the caller said.
 */
const TOPIC_QUESTIONS: Readonly<Record<RequestTopic, string>> = Object.freeze({
  itemQuestion: 'Ask the cashier a question about an item?',
  itemReplacement: 'Ask the cashier to replace an item?',
  itemNotInStore: "Ask the cashier for an item that is not in the store's list?",
  bag: 'Ask the cashier for a bag?',
  packingHelp: 'Ask the cashier for help with packing?',
  payment: 'Ask the cashier about paying?',
  receipt: 'Ask the cashier about the receipt?',
  wait: 'Ask the cashier to wait a moment?',
  talk: 'Ask the cashier to talk with you?',
});

/** The same for the two topics that can be about an item of the bill, with its name. */
const LINE_TOPIC_QUESTIONS: Readonly<Record<LineTopic, (name: string) => string>> = Object.freeze({
  itemQuestion: (name: string) => `Ask the cashier about the ${name}?`,
  itemReplacement: (name: string) => `Ask the cashier to replace the ${name}?`,
});

/** The question of a topic: with the item's name when it is about a line of the bill. */
function topic(facts: LineTopicDraftFacts | PlainTopicDraftFacts): string {
  if (!('line' in facts)) return TOPIC_QUESTIONS[facts.draft.topic];
  const { draft, line } = facts;
  if (line.lineId !== draft.lineId || line.version !== draft.lineVersion) return '';
  const name = line.item.spokenName.trim();
  return name === '' ? '' : LINE_TOPIC_QUESTIONS[draft.topic](name);
}

function readbackOf(facts: DraftFacts, priced: boolean): string {
  if (!isLineDraftFacts(facts)) {
    return 'storeItem' in facts ? addition(facts, priced) : topic(facts);
  }
  const { draft, line } = facts;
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
function asked(question: string, ending: ReadbackEnding | OfferEnding): string {
  return question === '' ? '' : `${question}${ending}`;
}

/**
 * A draft's readback, for example "Instant coffee, 200 g packet. Ask the cashier to change two
 * packets to one? Please say yes to send it, or no to cancel it.", with `ending` after the question.
 * Empty when a fact cannot be said exactly. `priced` says whether the readback of an addition may
 * state the list price of its item; it is left out of the words while the store's list cannot be
 * read. It changes nothing for any other draft.
 */
export function draftReadback(
  facts: DraftFacts,
  ending: ReadbackEnding = ANSWER_TO_SEND,
  priced = true,
): string {
  try {
    return asked(readbackOf(facts, priced), ending);
  } catch {
    return '';
  }
}

/**
 * The readback of a topic that the call offers by itself, after a question whose answer it does not
 * have: "I don't have that information. Ask the cashier about the tea bags? Please say yes to send
 * it, or no to cancel it." It is one message, and every reading of it has the short line first, so
 * the question is never heard without what it follows from. The line before the question holds no
 * question mark. Empty when the draft has no readback.
 */
export function offeredReadback(
  facts: LineTopicDraftFacts | PlainTopicDraftFacts,
  ending: ReadbackEnding = ANSWER_TO_SEND,
): string {
  const readback = draftReadback(facts, ending);
  return readback === '' ? '' : `${NO_DATA} ${readback}`;
}

/** What an open request is, for the words of the offer to withdraw it. */
export type WithdrawnKind = 'change' | 'addition' | 'topic';

/**
 * The offer to withdraw an open request, with `ending` after the question:
 * - a change or a review of a line: "Do you want to withdraw your request for instant coffee? Please
 *   say yes to withdraw it, or no to keep it.";
 * - an addition: "Do you want to withdraw your request to add filter coffee?";
 * - a topic: "Do you want to withdraw your request to the cashier about the tea bags?", and without an
 *   item "Do you want to withdraw your request to the cashier?".
 * Without an item a change and an addition speak of "your request".
 */
export function withdrawOffer(
  item: SpokenItem | null,
  ending: OfferEnding = ANSWER_TO_WITHDRAW,
  kind: WithdrawnKind = 'change',
): string {
  let name = '';
  try {
    name = item?.spokenName.trim() ?? '';
  } catch {
    name = '';
  }
  return asked(`Do you want to withdraw ${withdrawn(kind, name)}?`, ending);
}

function withdrawn(kind: WithdrawnKind, name: string): string {
  if (kind === 'topic') {
    return name === ''
      ? 'your request to the cashier'
      : `your request to the cashier about the ${name}`;
  }
  if (name === '') return 'your request';
  return kind === 'addition' ? `your request to add ${name}` : `your request for ${name}`;
}
