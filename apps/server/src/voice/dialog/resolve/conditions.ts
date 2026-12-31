import { opensWith, phrases, type Words } from './sentence-words.js';

/*
 * What a request hangs on: "if it is over a hundred rupees", "unless there is an offer", "when I
 * say so". Nothing here checks a condition; the request is read back all the same, and the change
 * says that it hung on one, so that the caller can hear it. Polite words are built the same way and
 * hang on nothing: "if you can", "if it is not too much trouble", "when you get a moment".
 */

/** Words that open a clause of its own inside a part, or a part that is only such a clause. */
export const CLAUSE_OPENERS = phrases(
  ...['if', 'whether', 'when', 'whenever', 'unless', 'until', 'till', 'while', 'once'],
  ...['as soon as', 'as long as', 'so long as', 'provided', 'providing', 'in case', 'assuming'],
  ...['only if', 'only when', 'even if', 'even when', 'even though', 'on condition'],
  ...['on the condition', 'subject to', 'after i', 'after we', 'after you', 'after they'],
  ...['after he', 'after she', 'after my', 'after the cashier', 'after the lady'],
);

/** Clauses that a request does not hang on: "while you are at it", "even if it is on offer". */
const HANGS_ON_NOTHING = /^(?:whether|while|even (?:if|when|though))\b/u;
/** "When did they remove it" asks, and "when I say so" does not. */
const ASKS_WHEN = /^when (?:did|do|does|is|was|are|were|will|would|can|could|has|have|had)\b/u;

const OPENS = '^(?:only )?(?:if|when|whenever|once|as soon as|as long as|so long as|provided)';
const WHO = '(?:you|they|he|she|someone|somebody|anyone|we|i|the (?:cashier|lady|man|staff))';
const THAT = '(?:(?:that|it|this) (?:is|would be) )?';
/** "To look at it", "to do that", and not "to bring a fresh one", on which a request can hang. */
const TO_DO_IT = '(?: to \\w+(?: (?:it|that|this|them|so|me|at|into|off|out|back|now))*)?';

/** Polite words in the form of a condition: they leave the time or the trouble to someone else. */
const POLITE_CLAUSES: readonly RegExp[] = [
  // "If you can", "if they could please do that".
  `${OPENS} ${WHO} (?:can|could|would|may|will)(?: (?:please|kindly|do|it|that|so|manage|help|now|today|still|be so kind|be able to))*$`,
  // "If you don't mind", "if she would not mind".
  `${OPENS} ${WHO} (?:do |does |would )?(?:not )?mind\\b`,
  // "If possible", "if that is all right with you", "if it is not too much trouble".
  `${OPENS} ${THAT}(?:not )?(?:okay|fine|all right|possible|convenient|allowed|easy|(?:a |any |no |much |too much )*(?:problem|trouble|bother|hassle)|too (?:late|difficult|hard|much|much to ask))(?: (?:with|for|by|to) (?:you|them|her|him|do|ask))?$`,
  // "When you get a moment", "if they have time to do it".
  `${OPENS} ${WHO} (?:get|gets|have|has|find|finds) (?:(?:a|the|some|one|any) )?(?:spare |free |little )?(?:chance|minute|moment|second|sec|time|bit)(?: (?:now|free|spare|today|for (?:me|it|that|this)))*${TO_DO_IT}$`,
  `${OPENS} ${WHO} (?:get|gets) (?:a?round )?to it$`,
  // "When you are ready", "if she is able to do it", "whenever you like", "if you please".
  `${OPENS} ${WHO} (?:are|is) (?:free|ready|done|finished|not busy)\\b`,
  `${OPENS} ${WHO} (?:are|is) able${TO_DO_IT}$`,
  `${OPENS} you(?: (?:like|want|wish|prefer)(?: to)?)?$`,
  // "If I'm not mistaken", "if you ask me".
  '^if i am (?:not )?(?:honest|mistaken|wrong|right)$',
  '^if (?:i (?:may|remember|recall)(?: right| correctly| rightly)?|you (?:ask me|know what i mean|see what i mean)|anything)$',
].map((form) => new RegExp(form, 'u'));

/**
 * True for "agar bread stale hai to hata do", and not for "agar ho sake to hata do". The verb of a
 * request comes last in Hindi, so a condition can stand anywhere before it in the same part.
 */
export const hangsInHindi = (words: Words): boolean =>
  /\b(?:agar|yadi)\b(?! (?:ho sak|possible|mumkin|time|aapko)|.* sakt[ei]\b)/u.test(
    words.join(' '),
  );

/** Words before a clause that do not open one themselves: "not if", "that is if", "only after". */
const BEFORE_CLAUSE = /^(?:(?:not|only|that is|i mean) )+/u;

/** True when a clause says on what the request beside it hangs. `words` open with the clause. */
export function setsCondition(words: Words): boolean {
  if (hangsInHindi(words)) return true;
  const given = words.join(' ').replace(BEFORE_CLAUSE, '').split(' ');
  if (opensWith(given, CLAUSE_OPENERS) === 0) return false;
  const said = given
    .filter((word) => word !== 'please' && word !== 'thanks' && word !== 'kindly')
    .join(' ');
  if (HANGS_ON_NOTHING.test(said) || ASKS_WHEN.test(said)) return false;
  return !POLITE_CLAUSES.some((form) => form.test(said));
}

/** True for a clause that sets no condition: "if she has a minute", "while you are at it". */
export const isPoliteClause = (words: Words): boolean =>
  opensWith(words, CLAUSE_OPENERS) > 0 && !setsCondition(words);
