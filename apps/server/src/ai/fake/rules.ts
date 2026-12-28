import type { Intent, IntentRef, QueryField } from '@hear-my-cart/contracts';

import type { IntentCandidate, IntentContext } from '../types.js';

/*
 * The fake provider's built-in answers: plain keyword rules over the redacted utterance and the
 * candidate labels. They make local mode usable without a model. They are deliberately simple and
 * never guess an item: when the item is unclear the answer is `clarify`, even with one item on
 * the bill. A question never prepares a change. A question about discounts is about one item when
 * it names that item, or when it points back to an item of an earlier turn ("is there a discount on
 * it"); otherwise it is about every discount, whatever was said before.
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

/** The words of a candidate's label that can name it. */
function labelWords(candidate: IntentCandidate): string[] {
  return words(candidate.label).filter(
    (word) => word.length >= 3 && !IGNORED_LABEL_WORDS.has(word),
  );
}

/**
 * Whether a word said is a label word, as it is or with an "s" added: "coffees" for "coffee", but
 * not "loaves" for "loaf".
 */
function saysLabelWord(word: string, labelWord: string): boolean {
  return word === labelWord || word === `${labelWord}s`;
}

/**
 * The candidate sharing the most label words with the text: `one` when no other candidate shares
 * as many, `several` on a tie, `none` when the text has no label word.
 */
function matchByLabel(text: string, candidates: readonly IntentCandidate[]): Match {
  const said = words(text);
  let best: IntentCandidate[] = [];
  let bestScore = 0;
  for (const candidate of candidates) {
    const score = new Set(
      labelWords(candidate).filter((label) => said.some((word) => saysLabelWord(word, label))),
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

/*
 * A question about discounts points back to an earlier item when "it", "this", "that", "this one",
 * "this item", "the same one" or the like:
 *
 *   - ends the sentence after on, for or with ("a discount on it?", "any offer for that one
 *     please"); or
 *   - is what has the discount ("does it have", "has it got", "is that on offer", "its discount").
 *
 * Anything else is about every discount, and so is a sentence that names the whole bill. In doubt
 * the rule leans that way: that answer is true too. So it misses some that do point back ("is it
 * still on offer", "what about that, any discounts"), and plurals ("on any of them") never do. It
 * reads words, not meaning: an "it" that stands for the bill in "does it have any discounts" is
 * taken for the item.
 */
const AFTER_PREPOSITION =
  /\b(?:on|for|with) (?:it|(?:this|that)(?: one| item)?|the same one)(?:,? (?:too|as well|at all|please|now|today))*\s*[.?!]*\s*$/;
const AS_SUBJECT =
  /\b(?:does|did|has|is|was|will|would|can) (?:it|(?:this|that)(?: one| item)?|the same one) (?:have|get|got|come|qualify|discounted|reduced|on (?:offer|sale|discount))\b|\bits discount\b/;
const WHOLE_BILL = /\b(?:bill|basket|cart|total|order|everything)\b/;

/** Whether a question about discounts points back to an item said earlier. */
function pointsBack(utterance: string): boolean {
  if (WHOLE_BILL.test(utterance)) return false;
  return AFTER_PREPOSITION.test(utterance) || AS_SUBJECT.test(utterance);
}

/**
 * The item a question about discounts is about, or undefined for every discount. `named` is the
 * answer of `namedCandidate`; when it comes from an earlier turn or a pending question, it counts
 * only if the question points back.
 */
function discountItem(context: IntentContext, named: IntentRef | undefined): IntentRef | undefined {
  const saysLabelWord = matchByLabel(context.utterance, context.candidates).kind !== 'none';
  return saysLabelWord || pointsBack(context.utterance.toLowerCase()) ? named : undefined;
}

/** An intent about one item, or `clarify` when the item is not clear. */
function aboutItem(ref: IntentRef | undefined, make: (ref: IntentRef) => Intent): Intent {
  return ref === undefined ? { kind: 'clarify' } : make(ref);
}

const CHECK =
  '^(?:(?:please|okay|ok),? )*(?:(?:(?:can|could) you (?:please )?)?(?:ask|tell) (?:them|the cashier) to )?(?:check|review)';
const THANKS = '(?:,? (?:please|thanks|thank you))?[.!]*$';
/** "Check the rice discount" or "ask them to check the discount on the rice", for some nouns. */
const checkOf = (noun: string, before: string): RegExp =>
  new RegExp(
    `${CHECK} (?:(?:the |my )?([a-z][a-z ]*) (?:${noun})` +
      `|the (?:${noun}) (?:${before}) (?:the |my )?([a-z][a-z ]*?))${THANKS}`,
  );
const CHECKS = [
  { subject: 'discount', asked: checkOf('discount|offer', 'on|for|of') },
  { subject: 'price', asked: checkOf('price|cost', 'for|of') },
] as const;

/**
 * The review a statement asks for when every word at the place of the item is a label word of the
 * bill, or `clarify` when those words fit several items; undefined for any other statement.
 */
function reviewIntent(context: IntentContext, ref: IntentRef | undefined): Intent | undefined {
  const utterance = context.utterance.toLowerCase().trim();
  const labels = context.candidates.flatMap(labelWords);
  for (const { subject, asked } of CHECKS) {
    const match = asked.exec(utterance);
    const item = match?.[1] ?? match?.[2];
    if (item === undefined) continue;
    if (words(item).every((word) => labels.some((label) => saysLabelWord(word, label)))) {
      return aboutItem(ref, (named) => ({ kind: 'reviewDraft', ref: named, subject }));
    }
  }
  return undefined;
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

/*
 * A caller who is done with the call or has nothing more to ask. The whole sentence must be one of
 * these, with at most a polite word around it, and it is read only when no other rule applies. So
 * "I'm done with the tea, remove it" stays a removal, and "I'm done, I want to pay" and "are you
 * finished scanning the rice" are unsupported. "No more questions" is not here: "more" with no count
 * is a change to ask about by the rules above, and stays one.
 */
const DONE = [
  "(?:i'?m|i am|we'?re|we are) (?:all )?(?:done|finished)(?: now)?",
  "(?:that'?s|that is|that'?ll be|that will be) all(?: for (?:now|today)| from my side)?",
  '(?:i have |there is )?nothing else(?: to ask)?',
  '(?:i have )?no other questions',
  '(?:you can )?end the call(?: now)?',
  '(?:good ?)?bye(?: bye)?',
].join('|');
const FINISH = new RegExp(
  `^(?:(?:no|okay|ok|alright|thanks|thank you) )*(?:${DONE})(?: (?:please|thanks|thank you|goodbye|bye))*$`,
);

/** Whether the whole sentence says that the caller is done. A question never does. */
function saysFinished(utterance: string): boolean {
  if (isQuestion(utterance)) return false;
  const plain = utterance.replace(/\u2019/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ');
  return FINISH.test(plain.trim());
}

/** The keyword answer for one question. */
export function defaultFakeIntent(context: IntentContext): Intent {
  const utterance = context.utterance.toLowerCase();
  const ref = namedCandidate(context);

  if (HELP.test(utterance)) return { kind: 'help' };
  if (REPEAT.test(utterance)) return { kind: 'repeat' };
  // Only a statement prepares a change; a question falls through to the queries below.
  if (!isQuestion(utterance)) {
    const draft = reviewIntent(context, ref) ?? draftIntent(utterance, ref);
    if (draft !== undefined) return draft;
  }

  if (DISCOUNT.test(utterance)) {
    const item = discountItem(context, ref);
    return item === undefined
      ? { kind: 'query', field: 'discount' }
      : { kind: 'query', field: 'discount', ref: item };
  }
  if (TOTAL.test(utterance)) return { kind: 'query', field: 'total' };
  if (PRICE.test(utterance)) {
    const field: QueryField = UNIT_PRICE.test(utterance) ? 'unitPrice' : 'linePrice';
    return aboutItem(ref, (item) => ({ kind: 'query', field, ref: item }));
  }
  if (QUANTITY.test(utterance)) {
    return aboutItem(ref, (item) => ({ kind: 'query', field: 'quantity', ref: item }));
  }
  return saysFinished(utterance) ? { kind: 'finish' } : { kind: 'unsupported' };
}
