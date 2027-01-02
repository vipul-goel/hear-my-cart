import type { Request, RequestTopic } from '@hear-my-cart/contracts';

import type {
  BasketView,
  ItemKey,
  OpenQuestion,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { onceEach, statedByOpen, statedByStatus } from '../../session/facts/index.js';
import { openAnswer, openAnswersInOneLine } from '../../templates/query/index.js';
import type { Beside, LeftRequest } from '../types.js';

/*
 * The words for the open questions of one sentence, and for what a sentence held beside its request.
 * The answers themselves are the templates' (`openAnswer`, `openAnswersInOneLine`); here they are put
 * into one line, with what the call says about them: that it answers three at a time, that a list has
 * more to give, which requests it left, and that it cannot pass on a condition. Every function is pure
 * over the view and the request it is given, which the conversation reads as the line is sent, so a
 * line said again is worded anew. `mayAsk` says whether the answers may tell what the cashier can be
 * asked for: not while a request of the caller is open. Left out, it follows from the latest request.
 *
 * A list gives a part at a time. When the line may ask (`asks`), it ends with "Shall I go on?", which
 * is always its last sentence, and says where the list goes on (`place`). When it may not, or for
 * every such list of the sentence but the last one, the list's own part is followed by the sentence
 * that says that there is more. That sentence asks nothing, so nothing goes on from it.
 *
 * No sentence here names a key, and none but "Shall I go on?" invites a yes.
 */

/** Said when the sentence held more questions than the call answers at a time. */
export const THREE_AT_A_TIME = 'I can answer three questions at a time. Please ask the rest again.';
/** Asked after a part of a list, as the last words of the line. */
export const SHALL_I_GO_ON = 'Shall I go on?';
/** Said after a part of a list where the call does not ask whether to go on. */
export const MORE_ON_THE_LIST = 'There is more on the list. You can ask for it again afterwards.';
/** Said before a list that starts again, as the bill changed after the part before it. */
export const BILL_HAS_CHANGED = 'The bill has changed.';
/** The answer to a caller who wants no more of a list. */
export const ALL_RIGHT = 'All right.';
/**
 * Said right before the readback of a request that the caller tied to a condition ("if it is over a
 * hundred rupees"): what is read back, and sent on a yes, is the request alone.
 */
export const WITHOUT_THE_CONDITION =
  "I can't pass on a condition, so this is the request without it.";

/** Where a list goes on. */
export interface ListPlace {
  readonly question: OpenQuestion;
  /** The first entry that has not been said, for `openAnswer`. */
  readonly from: number;
  /** The bill that the part before was worded from (`billVersion`). */
  readonly bill: string;
}

/** The words of a line with open answers, and what goes with them. */
export interface OpenAnswerLine {
  readonly words: string;
  /** The single facts of the bill that the words state (`Utterance.states`). */
  readonly states: readonly Question[];
  /** Where the list goes on that the line asks about; null when it does not ask. */
  readonly place: ListPlace | null;
}

/**
 * Which bill this is: every line with its version, the removed ones included. Two views with the same
 * one have the same lines with the same quantities, prices and discounts, so a place in a list of
 * the one is the same place in the other. The basket's revision is not taken for it, since that also
 * counts a checkout that is marked ready, which changes nothing on the bill.
 */
export function billVersion(view: BasketView): string {
  if (!view.available) return '';
  return [...view.lines, ...view.removed]
    .map(({ lineId, version }) => `${lineId}:${String(version)}`)
    .join(' ');
}

/** What the answer to one question from this place on states of the bill. */
const statedByAnswer = (
  view: BasketView,
  request: Request | null,
  question: OpenQuestion,
  from: number,
): readonly Question[] =>
  question.ask === 'status' ? statedByStatus(request, view) : statedByOpen(view, question, from);

const joined = (sentences: readonly string[]): string => sentences.filter(Boolean).join(' ');

/**
 * The answers to the questions of one sentence, in the order asked. What two of them would both say is
 * said once (`openAnswersInOneLine`). With `more` the line also says that the call answers three at a
 * time. `asks` says whether it may ask to go on with a list.
 */
export function openAnswers(
  view: BasketView,
  request: Request | null,
  { questions, more }: Pick<Beside, 'questions' | 'more'>,
  asks: boolean,
  mayAsk?: boolean,
): OpenAnswerLine {
  const worded = openAnswersInOneLine(view, questions, request, mayAsk);
  const answers = questions.map((question, at) => ({
    question,
    text: worded[at]?.text ?? '',
    next: worded[at]?.next ?? null,
    states: statedByAnswer(view, request, question, 0),
  }));
  const last = asks ? answers.findLast(({ next }) => next !== null) : undefined;
  const sentences = answers.flatMap((answer) =>
    answer.next === null || answer === last ? [answer.text] : [answer.text, MORE_ON_THE_LIST],
  );
  if (more) sentences.push(THREE_AT_A_TIME);
  if (last !== undefined) sentences.push(SHALL_I_GO_ON);
  return {
    words: joined(sentences),
    states: onceEach(answers.flatMap(({ states }) => states)),
    place:
      last === undefined || last.next === null
        ? null
        : { question: last.question, from: last.next, bill: billVersion(view) },
  };
}

/**
 * The next part of a list. When the bill has changed since the part before, the list is said from its
 * start again, after a sentence that says so: a place in the old list says nothing about the new one.
 */
export function nextPart(
  view: BasketView,
  request: Request | null,
  { question, from, bill }: ListPlace,
  asks: boolean,
  mayAsk?: boolean,
): OpenAnswerLine {
  const now = billVersion(view);
  const changed = view.available && now !== bill;
  const start = changed ? 0 : from;
  const { text, next } = openAnswer(view, question, request, start, mayAsk);
  const goesOn = next === null ? '' : asks ? SHALL_I_GO_ON : MORE_ON_THE_LIST;
  return {
    words: joined([changed ? BILL_HAS_CHANGED : '', text, goesOn]),
    states: statedByAnswer(view, request, question, start),
    place: next !== null && asks ? { question, from: next, bill: now } : null,
  };
}

/** The name of an item while the view gives it: null when it gives no facts, or not this item. */
function nameIn(view: BasketView, item: SpokenItem | null): string | null {
  if (item === null || !view.available) return null;
  const same = (other: ItemKey): boolean =>
    other.sku === item.sku && other.variant === item.variant;
  const given =
    view.catalog.some(same) || [...view.lines, ...view.removed].some((line) => same(line.item));
  const name = item.spokenName.trim();
  return given && name !== '' ? name : null;
}

/**
 * A topic for the cashier in a few fixed words of its own, so that two topics that were left are
 * told apart: "a bag and the receipt". With the name of its item where it has one. No word of the
 * caller's is in it.
 */
function topicPart(topic: RequestTopic, name: string | null): string {
  switch (topic) {
    case 'itemQuestion':
      return name === null ? 'a question about an item' : `a question about the ${name}`;
    case 'itemReplacement':
      return name === null ? 'replacing an item' : `replacing the ${name}`;
    case 'itemNotInStore':
      return "an item that is not in the store's list";
    case 'bag':
      return 'a bag';
    case 'packingHelp':
      return 'help with packing';
    case 'payment':
      return 'paying';
    case 'receipt':
      return 'the receipt';
    case 'wait':
      return 'waiting a moment';
    case 'talk':
      return 'talking with the cashier';
  }
}

/**
 * What one request that was left is about, without the item when the view does not give its name. A
 * request for the cashier is named by its topic (`byTopic`) when several of them were left; one alone
 * is "your request for the cashier", as is one whose topic is not known.
 */
function partOf(view: BasketView, { what, item, topic }: LeftRequest, byTopic: boolean): string {
  const name = nameIn(view, item);
  switch (what) {
    case 'quantity':
      return name === null ? 'another quantity' : `the quantity of ${name}`;
    case 'remove':
      return name === null ? 'removing an item' : `removing ${name}`;
    case 'price':
      return name === null ? 'a price' : `the price of ${name}`;
    case 'discount':
      return name === null ? 'a discount' : `the discount on ${name}`;
    case 'add':
      return name === null ? 'adding an item' : `adding ${name}`;
    case 'cashier':
      if (byTopic && topic !== undefined) return topicPart(topic, name);
      return name === null ? 'your request for the cashier' : `the cashier and the ${name}`;
    case null:
      return 'the other request';
  }
}

/** "a", "a and b", "a, b and c". */
function listed(parts: readonly string[]): string {
  const last = parts.at(-1) ?? '';
  return parts.length < 2 ? last : `${parts.slice(0, -1).join(', ')} and ${last}`;
}

/**
 * The requests of a sentence that the call does not take up now, named so that the caller can ask for
 * them again: "I take one request at a time. Please ask again afterwards about removing tea and the
 * price of rice." Two or more requests for the cashier are each named by their topic: "a bag and the
 * receipt". Two that would be said in the same words are said once. No words when none was left.
 */
export function leftRequests(view: BasketView, left: readonly LeftRequest[]): string {
  if (left.length === 0) return '';
  const byTopic = left.filter(({ what }) => what === 'cashier').length > 1;
  const parts = [...new Set(left.map((request) => partOf(view, request, byTopic)))];
  return `I take one request at a time. Please ask again afterwards about ${listed(parts)}.`;
}

/**
 * What a sentence held beside its request, said before what the request itself leads to: the answers
 * to its questions, and then the requests that were left. It never asks whether to go on with a list,
 * since the request follows at once and may ask something itself. `conditional` says that the readback
 * of a request that was tied to a condition follows: that the condition is not passed on is then the
 * last thing said before it. No words when there is none of these.
 */
export function besideWords(
  view: BasketView,
  request: Request | null,
  beside: Beside,
  mayAsk?: boolean,
  conditional = false,
): Omit<OpenAnswerLine, 'place'> {
  const { words, states } = openAnswers(view, request, beside, false, mayAsk);
  const last = conditional ? WITHOUT_THE_CONDITION : '';
  return { words: joined([words, leftRequests(view, beside.left), last]), states };
}
