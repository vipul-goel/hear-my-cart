import { BILL_ASKS, MAX_QUESTIONS, type OpenAsk } from '@hear-my-cart/contracts';

import type { ItemKey, OpenQuestion, Question } from '../../../services/facade.js';
import type { Bill, ItemId } from './items.js';
import type { Reference } from './refs.js';
import { namesUnknown, pointsBack, type Sentence } from './tasks.js';
import type { Mentions } from './words.js';

/*
 * Questions: which items each is about. The reply gives the kind of the question and references;
 * the caller's words come first when they name one item, and what the call remembers says what "it"
 * is. A question never leads to a change, so a doubt about it costs a wrong answer at most, and the
 * answer names its items. It may be about an item that is not on the bill.
 */

/** A question of the reply, with its references already looked up. */
export interface AskedQuestion {
  readonly ask: OpenAsk;
  readonly of: OpenQuestion['of'];
  readonly ids: readonly ItemId[];
  readonly number: number;
}

/** What the items of a question are found with. */
export interface QuestionWords {
  readonly bill: Bill;
  readonly mentions: Mentions;
  readonly sentence: Sentence;
  /** What the words mean when they name no item. */
  readonly remembered: Reference;
}

/** The items a question is about, or those to ask about when the words leave it open. */
type AskedItems =
  | { readonly kind: 'items'; readonly ids: readonly ItemId[] }
  | { readonly kind: 'which'; readonly items: readonly ItemId[] };

const items = (ids: readonly ItemId[]): AskedItems => ({ kind: 'items', ids });

/**
 * The items of a question that stands alone, in this order:
 *
 *   1. several items the reply lists;
 *   2. the item the words name, also when the reply names another; several on the bill are asked
 *      about;
 *   3. words that name no item the application knows and do not point back: the item of the reply,
 *      or none, which says that the item is neither on the bill nor in the store's list;
 *   4. otherwise what the call remembers, and without it the call asks which item.
 */
export function itemsOfOne(ids: readonly ItemId[], words: QuestionWords): AskedItems {
  if (ids.length > 1) return items(ids);
  const { onBill, offBill } = words.mentions;
  if (onBill.length > 1) return { kind: 'which', items: onBill };
  if (onBill.length === 1) return items(onBill);
  if (offBill.length > 0) return items(offBill);
  // "What would it cost without the bread?": the words name the bread, as something to do without.
  const without = [...new Set(words.sentence.tasks.flatMap((task) => task.items))];
  const on = without.filter((id) => words.bill.lines.has(id));
  if (on.length > 1) return { kind: 'which', items: on };
  if (without.length > 0) return items(on.length > 0 ? on : without);
  const { parts } = words.sentence;
  if (!pointsBack(parts) && (ids.length === 0 || namesUnknown(parts))) return items(ids);
  switch (words.remembered.kind) {
    case 'item':
      return items([words.remembered.id]);
    case 'ask':
      return { kind: 'which', items: words.remembered.items };
    case 'notOnBill':
      return items(words.remembered.ids);
  }
}

/**
 * The items of one question among several tasks. The reply split the sentence, so its references
 * stand. Without one, the question is about the first items named that no other question lists,
 * and about each of them when the words fit several; then about what the call remembers.
 */
function itemsAmong(
  ids: readonly ItemId[],
  claimed: ReadonlySet<ItemId>,
  words: QuestionWords,
): readonly ItemId[] {
  if (ids.length > 0) return ids;
  const named = words.sentence.tasks.filter((task) => task.items.length > 0);
  const free = named.find((task) => !task.items.some((id) => claimed.has(id)));
  if (free !== undefined) return free.items;
  const points = pointsBack(words.sentence.parts);
  if (points && words.remembered.kind === 'item') return [words.remembered.id];
  if (!points && namesUnknown(words.sentence.parts)) return [];
  return named.length === 1 ? (named[0]?.items ?? []) : [];
}

const ofTheBill: readonly OpenAsk[] = BILL_ASKS;

/** True for a question that needs its items found: it is about named ones, and not about the bill. */
export const needsItems = (question: AskedQuestion): boolean =>
  question.of === 'named' && !ofTheBill.includes(question.ask);

/** The catalog keys of items, as a question carries them. */
function keysOf(bill: Bill, ids: readonly ItemId[]): readonly ItemKey[] {
  return ids.flatMap((id) => {
    const item = bill.items.get(id);
    return item === undefined ? [] : [{ sku: item.sku, variant: item.variant }];
  });
}

/** A question as the answer reads it. */
export const openQuestion = (
  question: AskedQuestion,
  ids: readonly ItemId[],
  bill: Bill,
): OpenQuestion => ({
  ask: question.ask,
  of: question.of,
  items: needsItems(question) ? keysOf(bill, ids) : [],
  number: question.number,
});

/** The first questions of a sentence, those that are answered, and whether there were more. */
interface AnsweredQuestions {
  readonly questions: readonly OpenQuestion[];
  readonly more: boolean;
  /** Every item they are about, each once. */
  readonly ids: readonly ItemId[];
}

/** The questions of a sentence that holds several tasks, resolved in the order asked. */
export function questionsAmong(
  asked: readonly AskedQuestion[],
  requested: readonly ItemId[],
  words: QuestionWords,
): AnsweredQuestions {
  const claimed = new Set<ItemId>([...asked.flatMap(({ ids }) => ids), ...requested]);
  const about: ItemId[] = [];
  const questions = asked.slice(0, MAX_QUESTIONS).map((question) => {
    const ids = needsItems(question) ? itemsAmong(question.ids, claimed, words) : [];
    for (const id of ids) {
      claimed.add(id);
      if (!about.includes(id)) about.push(id);
    }
    return openQuestion(question, ids, words.bill);
  });
  return { questions, more: asked.length > MAX_QUESTIONS, ids: about };
}

const LINE_FACTS = ['quantity', 'size', 'unitPrice', 'linePrice', 'discount'] as const;

/** The single fact of one line that a question asks for, or null when it asks for anything else. */
export const lineFactOf = (ask: OpenAsk): Question['field'] | null =>
  LINE_FACTS.find((fact) => fact === ask) ?? null;
