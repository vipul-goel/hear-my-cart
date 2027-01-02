import type { IntentRef } from '@hear-my-cart/contracts';

import type { IntentContext } from '../types.js';
import { COUNT, itemBefore, namedIn, read, type Piece } from './items.js';

/*
 * One sentence can hold several tasks: "how much is the tea, and take the bread off". It is cut
 * where a part begins that asks or wants something of its own. A part that only goes on with the one
 * before ("and the bread") stays with it.
 */

/** A part of a sentence, with the items it is about when it names none itself. */
export interface Clause extends Piece {
  /** What a request without an item is about: an item said before it. */
  readonly back: readonly IntentRef[];
  /** What a question without an item is about: one said before it, or else after it. */
  readonly about: readonly IntentRef[];
  /** Whether an earlier part of the same sentence names an item: "not two coffees, I want one". */
  readonly follows: boolean;
}

/** Small words at the start of a sentence, which say nothing of what follows. */
export const FILLERS =
  '(?:(?:okay|ok|so|well|now|um|uh|er|hi|hello|hey|yes|no|and|then|also|but|sorry|alright|actually) )*';

const PEOPLE = '(?:you|they|we|i|he|she|cashier|someone|somebody)';

/** How a question begins. */
const ASKING = `(?:is|are|was|were|do|does|did|has|how|what|what's|when|where|which|who|why|isn't|aren't|wasn't|doesn't|didn't|hasn't|any|have ${PEOPLE})\\b`;
/** How a caller asks to be told something. */
const TELLING =
  "(?:tell me|read|list|name|show me|let me know|say|give me|(?:i|we) (?:want|need|would like) to (?:know|hear)|(?:i|we)'d like to (?:know|hear))\\b";
/**
 * What a question can be about, said without a verb: "and the total", "and the rice price". After
 * an item, "cost" is a verb: "what do the rice and the tea cost".
 */
const NOUN =
  '(?:(?:total|price|prices|cost|size|weight|quantity|status|discounts?|offers?|savings?)|# (?:price|size|weight|quantity|discount|offer))\\b';
/** How a request begins. */
const ACTING = [
  '(?:ask|tell|get|have) (?:them|cashier|him|her|someone|somebody)\\b',
  '(?:remove|delete|drop|scrap|cancel|take|knock|put|leave|keep|make|change|set|add|cut|bring)\\b',
  '(?:increase|reduce|decrease|lower|raise|check|review|recheck|double check|verify|apply|use)\\b',
  'get rid of\\b',
  "(?:i|we) (?:only |just |also )?(?:want|need|would like|don't want|do not want|don't need)\\b",
  "(?:i|we)'(?:d like|ll have|ll take)\\b",
  `${COUNT} (?:# )?(?:more|fewer|less|extra)\\b`,
  `(?:another|only|just) `,
].join('|');
const WISHING = `(?:can|could|would|will) ${PEOPLE}\\b`;

const OPENS_QUESTION = new RegExp(`^${FILLERS}(?:${ASKING}|${TELLING}|${NOUN}|${WISHING})`);
const OPENS_REQUEST = new RegExp(`^${FILLERS}(?:${ACTING}|(?:don't|do not|never|not)\\b)`);

/** What is wrong with an item that the caller wants another one for. */
export const DAMAGED =
  '(?:torn|damaged|broken|ripped|crushed|squashed|leaking|leaks|cracked|dented|spoil(?:t|ed)|rotten|mould?y)';
/** A part that only tells of damage: "the tea is torn". */
const OPENS_DAMAGE = new RegExp(
  `^${FILLERS}(?:(?:this|that|these|those) )?(?:#|it|this|that|they|these|those) (?:is |are |was |were |looks |has |have |came )?(?:\\S+ )?${DAMAGED}\\b`,
);

const QUESTION_OPENING = new RegExp(`^${FILLERS}${ASKING}`);
const QUESTION_MARK = /\?\s*$/;

/** Whether a piece is a question by its form: it opens as one or ends with a question mark. */
export function isQuestion({ text, plain }: Piece): boolean {
  return QUESTION_OPENING.test(plain) || QUESTION_MARK.test(text);
}

/** Whether a piece asks to be told something, in any form. */
export function asksToBeTold(piece: Piece): boolean {
  return isQuestion(piece) || OPENS_QUESTION.test(piece.plain) || isWouldBe(piece);
}

const VERBS =
  '(?:remove|delete|drop|scrap|cancel|take|knock|change|make|set|put|add|check|review|apply|want|need|get|reduce|increase|leave|cut|touch)';
/** "Don't take it off", "I do not want one more". */
const NEGATION = new RegExp(
  `\\b(?:don't|do not|didn't|did not|never|not|no need to|rather not)\\b(?: \\S+){0,3}? ${VERBS}\\b`,
);
/** Whether a piece says that something is not wanted, or was not. */
export const isNegated = ({ plain }: Piece): boolean => NEGATION.test(plain);
const FORBIDDING = new RegExp(`^${FILLERS}(?:don't|do not|never|not) ${VERBS}\\b`);
/** Whether a piece tells somebody to leave something as it is: "don't change the price of it". */
export const isForbidding = ({ plain }: Piece): boolean => FORBIDDING.test(plain);

const DOER = '(?:they|cashier|she|he|someone|somebody|you|i|we)';
const DONE =
  '(?:removed|took|taken|added|scanned|deleted|dropped|changed|made|checked|charged|put)';
const REPORT = new RegExp(
  `^${FILLERS}(?:i (?:think|see|heard|believe) (?:that )?)?` +
    `(?:${DOER}(?:'ve|'s| have| has| had)?(?: already| just| also)? ${DONE}` +
    `|(?:#|it) (?:was|were|is|are|has been|have been|got) (?:already |just )?${DONE})\\b`,
);
/** Whether a piece tells of something done: "they removed it", "it was taken off". */
export const isReport = ({ plain }: Piece): boolean => REPORT.test(plain);

/** "If" as a condition, and not as in "tell me if". */
const CONDITION =
  /(?<!\b(?:tell me|me know|check|see|know|them|cashier|wonder|wondering|sure) )\bif\b|\bwithout\b/;
const OUTCOME =
  /\b(?:would|total|bill|cheaper|dearer|lower|higher|less|pay|cost|come to|save|everything)\b/;
const WHAT_IF = new RegExp(
  `^${FILLERS}(?:what|how about) (?:if|about if|about without|without)\\b`,
);
const WOULD_WITH = new RegExp(
  `\\bwould (?!${PEOPLE} (?:please )?${VERBS}\\b).*\\b(?:with|after|had|instead)\\b`,
);
const TOTAL_WITH = /\btotal\b.*\bwith\b.*\b(?:offers?|deals?)\b/;
/** Whether a piece asks what would be: "would it be cheaper without it", "what if I had two". */
export const isWouldBe = ({ plain }: Piece): boolean =>
  WHAT_IF.test(plain) ||
  (CONDITION.test(plain) && OUTCOME.test(plain)) ||
  WOULD_WITH.test(plain) ||
  TOTAL_WITH.test(plain);

/** A part that only leads in to the next one: "if I had two, what would the total be". */
const LEADS_IN = new RegExp(`^${FILLERS}(?:if|with|without|after)\\b`);
/** A question whose verbs go on after "and": "did they take the tea off and add the rice". */
const GOES_ON = new RegExp(`^${FILLERS}(?:did|do|does|has|have|should|why|when)\\b`);

/** Where a new part can begin. The first group is there when only a joining word stands there. */
const JOINT =
  /[.;?!,]\s+(?:(?:and|then|also|plus|but)\s+)*|\s+but\s+|(\s+(?:and|then|also|plus)\s+(?:(?:then|also)\s+)?)/g;

/** Whether a new task begins at `rest`, after `before`. */
function begins(rest: Piece, before: Piece, joined: boolean): boolean {
  if (LEADS_IN.test(before.plain)) return false;
  if (OPENS_QUESTION.test(rest.plain)) return true;
  if (!OPENS_REQUEST.test(rest.plain) && !OPENS_DAMAGE.test(rest.plain)) return false;
  // "If I leave the tea and take the rice" and "don't take the tea off and add the rice" go on.
  const goesOn =
    isWouldBe(before) || isNegated(before) || isReport(before) || GOES_ON.test(before.plain);
  return !(joined && goesOn);
}

/** The parts of a sentence, each with a task of its own, in the order said. */
function partsOf(said: string, context: IntentContext): readonly Piece[] {
  const parts: Piece[] = [];
  let from = 0;
  for (const { 0: joint, 1: joiner, index } of said.matchAll(JOINT)) {
    // The mark that ends a sentence belongs to it.
    const before = read(said.slice(from, joiner === undefined ? index + 1 : index), context);
    const next = index + joint.length;
    if (!begins(read(said.slice(next), context), before, joiner !== undefined)) continue;
    parts.push(before);
    from = next;
  }
  return [...parts, read(said.slice(from), context)];
}

const PRONOUN = /\b(?:it|its|that|this|them|they|those|these|both)\b/;
/** Whether a piece points to an item without naming it. */
export const pointsToItem = ({ plain }: Piece): boolean => PRONOUN.test(plain);

/** The items a piece names, none when it is unclear which; undefined when it names none. */
function told(piece: Piece | undefined): readonly IntentRef[] | undefined {
  const named = piece === undefined ? [] : namedIn(piece);
  if (named.length === 0) return undefined;
  return named.every(({ fits }) => fits.length === 1) ? named.flatMap(({ fits }) => fits) : [];
}

const isTold = (refs: readonly IntentRef[] | undefined): boolean => refs !== undefined;

/** The parts of a sentence with what each is about. */
export function clausesOf(said: string, context: IntentContext): readonly Clause[] {
  const parts = partsOf(said, context);
  const before = itemBefore(context);
  const known = before === undefined ? [] : [before];
  const items = parts.map(told);
  return parts.map((part, index) => {
    const earlier = items.slice(0, index).findLast(isTold);
    const later = items.slice(index + 1).find(isTold);
    const back = earlier ?? known;
    const about = pointsToItem(part) ? back : (earlier ?? later ?? known);
    return { ...part, back, about, follows: earlier !== undefined };
  });
}
