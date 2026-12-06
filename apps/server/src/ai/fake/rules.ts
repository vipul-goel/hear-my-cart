import type { Intent, IntentRef, QueryField } from '@hear-my-cart/contracts';

import type { IntentCandidate, IntentContext } from '../types.js';

/*
 * The fake provider's built-in answers: plain keyword rules over the redacted utterance and the
 * candidate labels. They make local mode usable without a model. They are deliberately simple and
 * never guess an item: when the item is unclear the answer is `clarify`, even with one item on
 * the bill. A question never prepares a change.
 */

const COUNT_WORDS: ReadonlyMap<string, number> = new Map([
  ['zero', 0],
  ['one', 1],
  ['two', 2],
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
  ['ten', 10],
  ['eleven', 11],
  ['twelve', 12],
  ['thirteen', 13],
  ['fourteen', 14],
  ['fifteen', 15],
  ['sixteen', 16],
  ['seventeen', 17],
  ['eighteen', 18],
  ['nineteen', 19],
  ['twenty', 20],
]);

/** Label words that say nothing about which item is meant. */
const IGNORED_LABEL_WORDS: ReadonlySet<string> = new Set(['the', 'and', 'with', 'for', 'pack']);

const HELP = /\bhelp\b|\bwhat can i (?:say|do)\b/;
const REPEAT = /\brepeat\b|\bsay (?:that|it) again\b|\bpardon\b/;
const REMOVE = /\b(?:remove|delete|drop)\b|\btake (?:it |that |this )?(?:off|out)\b/;
const RELATIVE = /\b(\d{1,2}|[a-z]+) (?:more|extra|less|fewer)\b/;
const RELATIVE_WITHOUT_COUNT = /\b(?:more|less|fewer|extra)\b/;
const DECREASE = /\b(?:less|fewer)\b/;
const SET_QUANTITY = /\b(?:make|change|set|should be|only|just)\b/;
const DISCOUNT = /\b(?:discounts?|offers?|deals?|savings?)\b/;
const TOTAL = /\b(?:total|altogether|in all|whole bill)\b/;
const PRICE = /\b(?:price|prices|cost|costs|how much)\b/;
const UNIT_PRICE = /\b(?:each|per|unit|one of)\b/;
const QUANTITY = /\b(?:how many|quantity)\b/;

const words = (text: string): string[] => text.toLowerCase().match(/[a-z]+|\d+/g) ?? [];

/** A count from 0 to 99 said as digits or as a word up to twenty. */
function countOf(token: string): number | undefined {
  if (/^\d{1,2}$/.test(token)) return Number(token);
  return COUNT_WORDS.get(token);
}

/** The last count in the utterance, if any. */
function lastCount(utterance: string): number | undefined {
  let found: number | undefined;
  for (const token of words(utterance)) {
    const count = countOf(token);
    if (count !== undefined) found = count;
  }
  return found;
}

/**
 * A question form: it opens with a question word or ends with a question mark. A question asks
 * about the bill; it never prepares a change ("is there only one instant coffee").
 */
const QUESTION_OPENING = /^(?:is|are|do|does|did|how|what|why|which)\b/;
const QUESTION_MARK = /\?\s*$/;

export function isQuestion(utterance: string): boolean {
  const trimmed = utterance.trim().toLowerCase();
  return QUESTION_OPENING.test(trimmed) || QUESTION_MARK.test(trimmed);
}

/** How the candidates match some text by label words. */
type Match =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly ref: IntentRef }
  | { readonly kind: 'several' };

/**
 * The candidate sharing the most label words with the text: `one` when no other candidate shares
 * as many, `several` on a tie, `none` when the text has no label word.
 */
function matchByLabel(text: string, candidates: readonly IntentCandidate[]): Match {
  const said = new Set(words(text));
  let best: IntentCandidate[] = [];
  let bestScore = 0;
  for (const candidate of candidates) {
    const score = new Set(
      words(candidate.label).filter(
        (word) => word.length >= 3 && !IGNORED_LABEL_WORDS.has(word) && said.has(word),
      ),
    ).size;
    if (score > bestScore) {
      best = [candidate];
      bestScore = score;
    } else if (score === bestScore && score > 0) {
      best.push(candidate);
    }
  }
  const [only] = best;
  if (bestScore === 0) return { kind: 'none' };
  return best.length === 1 && only !== undefined
    ? { kind: 'one', ref: only.ref }
    : { kind: 'several' };
}

/**
 * The one candidate the utterance means, or undefined when that is not clear. In this order:
 *
 *   1. the label words of the utterance itself;
 *   2. with no label word in it ("remove it"), the only item of a pending question;
 *   3. otherwise the most recent turn that names any candidate, when it names exactly one.
 *
 * Nothing else: a lone candidate on the bill is not assumed, and a turn naming two items makes
 * the answer `clarify` rather than reaching back past it.
 */
export function namedCandidate(context: IntentContext): IntentRef | undefined {
  const inUtterance = matchByLabel(context.utterance, context.candidates);
  if (inUtterance.kind === 'one') return inUtterance.ref;
  if (inUtterance.kind === 'several') return undefined;
  const pending = context.pendingClarification?.refs ?? [];
  if (pending.length === 1) return pending[0];
  for (let index = context.recentTurns.length - 1; index >= 0; index -= 1) {
    const turn = context.recentTurns[index];
    if (turn === undefined) continue;
    const inTurn = matchByLabel(turn.text, context.candidates);
    if (inTurn.kind === 'one') return inTurn.ref;
    if (inTurn.kind === 'several') return undefined;
  }
  return undefined;
}

/** An intent about one item, or `clarify` when the item is not clear. */
function aboutItem(ref: IntentRef | undefined, make: (ref: IntentRef) => Intent): Intent {
  return ref === undefined ? { kind: 'clarify' } : make(ref);
}

/**
 * The draft a statement asks for: a removal, a change by a count, or a new quantity; `clarify`
 * for a change with no count or no clear item; undefined when it asks for no change.
 */
function draftIntent(utterance: string, ref: IntentRef | undefined): Intent | undefined {
  if (REMOVE.test(utterance)) return aboutItem(ref, (item) => ({ kind: 'removeDraft', ref: item }));

  const relative = RELATIVE.exec(utterance);
  const step = relative?.[1] === undefined ? undefined : countOf(relative[1]);
  if (step !== undefined && step > 0) {
    const delta = DECREASE.test(utterance) ? -step : step;
    return aboutItem(ref, (item) => ({ kind: 'relativeQuantityDraft', ref: item, delta }));
  }
  if (SET_QUANTITY.test(utterance)) {
    const target = lastCount(utterance);
    if (target !== undefined) {
      return aboutItem(ref, (item) => ({
        kind: 'quantityDraft',
        ref: item,
        absoluteQuantity: target,
      }));
    }
  }
  if (RELATIVE_WITHOUT_COUNT.test(utterance) && !PRICE.test(utterance)) return { kind: 'clarify' };
  return undefined;
}

/** The keyword answer for one question. */
export function defaultFakeIntent(context: IntentContext): Intent {
  const utterance = context.utterance.toLowerCase();
  const ref = namedCandidate(context);

  if (HELP.test(utterance)) return { kind: 'help' };
  if (REPEAT.test(utterance)) return { kind: 'repeat' };
  // Only a statement prepares a change; a question falls through to the queries below.
  if (!isQuestion(utterance)) {
    const draft = draftIntent(utterance, ref);
    if (draft !== undefined) return draft;
  }

  if (DISCOUNT.test(utterance)) {
    return ref === undefined
      ? { kind: 'query', field: 'discount' }
      : { kind: 'query', field: 'discount', ref };
  }
  if (TOTAL.test(utterance)) return { kind: 'query', field: 'total' };
  if (PRICE.test(utterance)) {
    const field: QueryField = UNIT_PRICE.test(utterance) ? 'unitPrice' : 'linePrice';
    return aboutItem(ref, (item) => ({ kind: 'query', field, ref: item }));
  }
  if (QUANTITY.test(utterance)) {
    return aboutItem(ref, (item) => ({ kind: 'query', field: 'quantity', ref: item }));
  }
  return { kind: 'unsupported' };
}
