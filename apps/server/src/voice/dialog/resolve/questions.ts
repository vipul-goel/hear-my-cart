import { BILL_ASKS, MAX_QUESTIONS, type OpenAsk } from '@hear-my-cart/contracts';

import type { ItemKey, OpenQuestion, Question } from '../../../services/facade.js';
import type { Bill, ItemId } from './items.js';
import type { Reference } from './refs.js';
import { set } from './sentence-words.js';
import type { Part } from './sentence.js';
import { namesUnknown, pointsBack, type Sentence } from './tasks.js';
import { stem, type Mentions } from './words.js';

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
  /** The words do not bear out the item of the reply: no other one is looked for among them. */
  readonly unclear?: true;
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
  if (!parts.some(asksOfThem) && (ids.length === 0 || namesUnknown(parts))) return items(ids);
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
 * What a question about a bill speaks of, beside the words that name no item in a request: "what's
 * the size of the tea", "is there a deal on the rice", "how much is the shopping".
 */
const SPOKEN_OF = set(
  // The bill, and what is paid.
  ...['damage', 'shopping', 'groceries', 'grocery', 'purchase', 'purchases', 'trolley', 'invoice'],
  ...['payment', 'sum', 'balance', 'receipt', 'subtotal', 'calculation', 'cash', 'tax', 'taxes'],
  ...['gst', 'fee', 'fees', 'charge', 'charges', 'value', 'rate', 'rates', 'mrp', 'tag', 'label'],
  // What an item has.
  ...['size', 'sizes', 'weight', 'weights', 'volume', 'gram', 'grams', 'kilo', 'kilos', 'litre'],
  ...['litres', 'unit', 'units', 'pack', 'packs', 'packet', 'packets', 'piece', 'pieces', 'box'],
  ...['boxes', 'bags', 'loaf', 'loaves', 'bottle', 'bottles', 'name', 'names', 'brand', 'brands'],
  ...['expiry', 'date', 'dates', 'ingredients', 'contents', 'colour', 'color', 'flavour', 'kind'],
  ...['type', 'quality', 'detail', 'details', 'information', 'info', 'description', 'difference'],
  // Offers.
  ...['deal', 'deals', 'sale', 'promotion', 'promotions', 'promo', 'scheme', 'schemes', 'coupon'],
  ...['coupons', 'voucher', 'vouchers', 'saving', 'savings', 'reduction', 'reductions', 'rebate'],
  ...['concession', 'bargain', 'cashback', 'benefit', 'specials'],
  // What came of it, and who and when.
  ...['requests', 'status', 'answer', 'changes', 'update', 'updates', 'question', 'questions'],
  ...['result', 'summary', 'breakdown', 'story', 'situation', 'matter', 'problem', 'reason'],
  ...['point', 'idea', 'help', 'time', 'today', 'tomorrow', 'end', 'customer', 'people', 'family'],
);
/** Words that rank the items of a bill: what they mean is an item, and no name for it. */
const RANKING = set(
  ...['cheapest', 'dearest', 'costliest', 'priciest', 'most', 'least', 'highest', 'lowest'],
  ...['biggest', 'largest', 'smallest', 'heaviest', 'lightest', 'best', 'worst'],
);
/** Words that say how or which, and name nothing: a name can come after them, "the new saffron". */
const BESIDE_A_NAME = set(
  ...RANKING,
  ...['cheap', 'cheaper', 'expensive', 'costly', 'costlier', 'dear', 'dearer', 'pricey', 'pricier'],
  ...['higher', 'lower', 'bigger', 'larger', 'smaller', 'maximum', 'minimum', 'average', 'free'],
  ...['final', 'grand', 'full', 'current', 'exact', 'overall', 'complete', 'entire', 'latest'],
  ...['same', 'usual', 'normal', 'regular', 'actual', 'original', 'real', 'new', 'old', 'single'],
  ...['individual', 'particular', 'previous', 'recent', 'special', 'separate', 'different'],
  ...['there', 'here', 'still', 'also', 'actually', 'really', 'currently', 'already', 'even'],
  ...['just', 'only', 'exactly', 'roughly', 'around', 'altogether', 'then', 'now', 'far', 'please'],
  ...['very', 'quite', 'pretty', 'what', 'how', 'who', 'when', 'where', 'which', 'why', 'whether'],
  ...['not', 'never', 'and', 'but', 'with', 'from', 'per', 'each', 'every', 'than', 'among'],
  ...['between', 'because', 'while', 'like', 'after', 'before', 'worth', 'left', 'you', 'she'],
  ...['her', 'his', 'their', 'everyone', 'everybody', 'someone', 'available', 'possible'],
  ...['correct', 'true', 'okay', 'fine', 'good', 'bad', 'nice', 'sure', 'valid', 'active'],
  ...['applicable', 'supposed', 'going', 'due', 'payable', 'retail', 'net', 'gross', 'longer'],
  // The verbs of a question: "how much was the tea", "what deals have you got".
  ...['was', 'were', 'did', 'has', 'had', 'been', 'will', 'would', 'can', 'could', 'shall'],
  ...['should', 'may', 'might', 'must', 'got', 'get', 'come', 'comes', 'came', 'spent', 'paid'],
  ...['they', 'mine', 'ours', 'yours', 'others', 'top', 'course'],
);
/** Words that point back in a question, beside "it" and "that one": "and are they on offer?". */
const THEY = set('they', 'their', 'theirs');
const asksOfThem = (part: Part): boolean =>
  pointsBack([part]) || part.words.some((word) => THEY.has(word));

/** Words a name stands behind, whatever it begins with: "the washing powder", "of red lentils". */
const BEFORE_A_NAME = set(
  ...['the', 'a', 'an', 'my', 'our', 'your', 'some', 'any', 'no', 'of', 'for', 'on', 'another'],
);

/**
 * True when a part that points back to nothing names something that is no item the application
 * knows: "how much is the saffron". The words that name an item it knows are left out of that, and
 * so is a first word that only looks like a verb: in "the washing powder" the name is "powder".
 */
function namesNobodyKnows(part: Part): boolean {
  if (asksOfThem(part)) return false;
  const words = part.words
    .filter((word) => !BESIDE_A_NAME.has(word))
    .map((word) => (part.naming.has(stem(word)) || SPOKEN_OF.has(word) ? 'item' : word))
    .filter((word, index, all) => {
      if (!/(?:ing|ed)$/u.test(word)) return true;
      const before = all[index - 1] ?? '';
      const amount = (before === 'is' || before === 'are') && all[index - 2] === 'much';
      return !BEFORE_A_NAME.has(before) && !amount;
    });
  return namesUnknown([{ ...part, words }]);
}

/**
 * The items of one question among several tasks; null when the words leave open which item it is
 * about. The reply split the sentence, so its references stand. Without one, the question is about
 * the first items named that no other question lists, and about each of them when the words fit
 * several. What is named in the sentence comes before what the call remembers: in "How much is the
 * tea, and is there a deal on it?" the second is about the tea, whatever was spoken of before. The
 * same goes for a name that no item fits, as in "How much is the saffron, and is there a deal on it?":
 * then it is no item, and not an open one. Only a sentence that names and ranks nothing is about what
 * the call remembers, when it points back.
 */
function itemsAmong(
  ids: readonly ItemId[],
  claimed: ReadonlySet<ItemId>,
  { sentence: { tasks, parts }, remembered }: QuestionWords,
): readonly ItemId[] | null {
  if (ids.length > 0) return ids;
  const named = tasks.map((task) => task.items).filter((items) => items.length > 0);
  const free = named.find((items) => !items.some((id) => claimed.has(id)));
  if (free !== undefined) return free;
  const points = parts.some(asksOfThem);
  const unknown = parts.some(namesNobodyKnows);
  const [first] = named;
  if (first !== undefined) {
    if (unknown && !points) return [];
    // With something else named beside it, "it" may be either.
    const alone = named.every((items) => items.join() === first.join());
    return alone && !unknown ? first : null;
  }
  if (unknown) return [];
  // "What is the cheapest item, and is there a deal on it?": "it" is that one, whichever it is.
  const ranks = parts.some(({ words }) => words.some((word) => RANKING.has(word)));
  if (!points || ranks) return null;
  if (remembered.kind === 'item') return [remembered.id];
  return remembered.kind === 'notOnBill' ? remembered.ids : null;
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

/** A question as the answer reads it. `ids` is null when the words leave open which item is meant. */
export const openQuestion = (
  question: AskedQuestion,
  ids: readonly ItemId[] | null,
  bill: Bill,
): OpenQuestion => ({
  ask: question.ask,
  of: question.of,
  items: needsItems(question) ? keysOf(bill, ids ?? []) : [],
  number: question.number,
  ...(ids === null ? { unclear: true } : {}),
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
    const found = (): readonly ItemId[] | null =>
      question.unclear === true ? null : itemsAmong(question.ids, claimed, words);
    const ids = needsItems(question) ? found() : [];
    for (const id of ids ?? []) {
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
