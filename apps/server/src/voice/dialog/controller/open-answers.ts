import type { Request } from '@hear-my-cart/contracts';

import type {
  BasketView,
  ItemKey,
  OpenQuestion,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { statedByOpen, statedByStatus } from '../../session/facts/index.js';
import { openAnswer } from '../../templates/query/index.js';
import type { Beside, LeftRequest } from '../types.js';

/*
 * The words for the open questions of one sentence, and for what a sentence held beside its request.
 * The answers themselves are the templates' (`openAnswer`); here they are put into one line, with
 * what the call says about them: that it answers three at a time, that a list has more to give, and
 * which requests it left. Every function is pure over the view and the request it is given, which
 * the conversation reads as the line is sent, so a line said again is worded anew.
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

/** The answer to one question from this place on, and what it states. */
function answerFrom(
  view: BasketView,
  request: Request | null,
  question: OpenQuestion,
  from = 0,
): { readonly text: string; readonly next: number | null; readonly states: readonly Question[] } {
  const { text, next } = openAnswer(view, question, request, from);
  const states =
    question.ask === 'status' ? statedByStatus(request, view) : statedByOpen(view, question, from);
  return { text, next, states };
}

/** Each fact once, in the order it is first said. */
function once(stated: readonly Question[]): readonly Question[] {
  return stated.filter(
    ({ field, lineId }, at) =>
      stated.findIndex((other) => other.field === field && other.lineId === lineId) === at,
  );
}

const joined = (sentences: readonly string[]): string => sentences.filter(Boolean).join(' ');

/**
 * The answers to the questions of one sentence, in the order asked. With `more` the line also says
 * that the call answers three at a time. `asks` says whether it may ask to go on with a list.
 */
export function openAnswers(
  view: BasketView,
  request: Request | null,
  { questions, more }: Pick<Beside, 'questions' | 'more'>,
  asks: boolean,
): OpenAnswerLine {
  const answers = questions.map((question) => ({
    question,
    ...answerFrom(view, request, question),
  }));
  const last = asks ? answers.findLast(({ next }) => next !== null) : undefined;
  const sentences = answers.flatMap((answer) =>
    answer.next === null || answer === last ? [answer.text] : [answer.text, MORE_ON_THE_LIST],
  );
  if (more) sentences.push(THREE_AT_A_TIME);
  if (last !== undefined) sentences.push(SHALL_I_GO_ON);
  return {
    words: joined(sentences),
    states: once(answers.flatMap(({ states }) => states)),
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
): OpenAnswerLine {
  const now = billVersion(view);
  const changed = view.available && now !== bill;
  const { text, next, states } = answerFrom(view, request, question, changed ? 0 : from);
  const goesOn = next === null ? '' : asks ? SHALL_I_GO_ON : MORE_ON_THE_LIST;
  return {
    words: joined([changed ? BILL_HAS_CHANGED : '', text, goesOn]),
    states,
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

/** What one request that was left is about, without the item when the view does not give its name. */
function partOf(view: BasketView, { what, item }: LeftRequest): string {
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
 * price of rice." Two that would be said in the same words are said once. No words when none was
 * left.
 */
export function leftRequests(view: BasketView, left: readonly LeftRequest[]): string {
  if (left.length === 0) return '';
  const parts = [...new Set(left.map((request) => partOf(view, request)))];
  return `I take one request at a time. Please ask again afterwards about ${listed(parts)}.`;
}

/**
 * What a sentence held beside its request, said before what the request itself leads to: the answers
 * to its questions, and then the requests that were left. It never asks whether to go on with a list,
 * since the request follows at once and may ask something itself. No words when it held neither.
 */
export function besideWords(
  view: BasketView,
  request: Request | null,
  beside: Beside,
): Omit<OpenAnswerLine, 'place'> {
  const { words, states } = openAnswers(view, request, beside, false);
  return { words: joined([words, leftRequests(view, beside.left)]), states };
}
