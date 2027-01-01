import type { Intent } from '@hear-my-cart/contracts';

import {
  intentOfReply,
  type IntentReply,
  type ReplyQuestion,
  type ReplyRequest,
} from '../live/reply.js';
import type { IntentContext } from '../types.js';
import {
  asksToBeTold,
  clausesOf,
  isNegated,
  isQuestion,
  isReport,
  type Clause,
} from './clauses.js';
import { read } from './items.js';
import { questionIn } from './questions.js';
import { readingIn } from './readings.js';
import { requestsIn } from './requests.js';

/*
 * The fake provider's built-in answers: plain keyword rules over the redacted utterance and the
 * labels of the items. They make local mode usable without a model. They are deliberately simple
 * and never guess an item: when the item is unclear the answer is `clarify`, even with one item on
 * the bill. A question never prepares a change. A question about discounts is about one item when
 * it names that item, or when it points back to an item of an earlier turn ("is there a discount on
 * it"); otherwise it is about every discount, whatever was said before.
 *
 * The rules fill in the same form as the live model, and the same function makes the intent of it,
 * so that a sentence they understand leads to the same place as one that the model understands.
 */

const HELP = /\bhelp\b|\bwhat (?:else )?(?:can|could|may) i (?:say|do|ask|request)\b/;
const REPEAT = /\brepeat\b|\bsay (?:that|it) again\b|\bpardon\b/;

/*
 * A caller who is done with the call or has nothing more to ask. The whole sentence must be one of
 * these, with at most a polite word around it, and it is read only when no other rule applies. So
 * "I'm done with the tea, remove it" stays a removal, and "I'm done, I want to pay" and "are you
 * finished scanning the rice" are unsupported. "No more questions" is not here: "more" with no count
 * is a change to ask about by the rules of the requests, and stays one.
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

type Reply = IntentReply['intent'];

/** Whether the whole sentence says that the caller is done. A question never does. */
function saysFinished(utterance: string, context: IntentContext): boolean {
  if (isQuestion(read(utterance, context))) return false;
  const plain = utterance.replace(/\u2019/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ');
  return FINISH.test(plain.trim());
}

/**
 * What the parts of a sentence ask and want. In a sentence of one part any words of a question are
 * taken for one ("the tea price"); among several, only a part that asks. A part that tells
 * something beside a request ("the tea costs too much, take it off") is no question. When nothing is
 * asked or wanted, a part that tells what was done or what is not wanted is read for its question.
 */
function tasksOf(clauses: readonly Clause[]): Reply {
  const questions: ReplyQuestion[] = [];
  const requests: ReplyRequest[] = [];
  let unclear = false;
  for (const clause of clauses) {
    const wanted = requestsIn(clause);
    if (wanted === 'unclear') {
      unclear = true;
    } else if (wanted.length > 0) {
      requests.push(...wanted);
    } else if (clauses.length === 1 || asksToBeTold(clause)) {
      const question = questionIn(clause);
      if (question !== undefined) questions.push(question);
    }
  }
  if (questions.length + requests.length > 0) return { kind: 'asks', questions, requests };
  if (unclear) return { kind: 'clarify' };
  const told = clauses
    .filter((clause) => isReport(clause) || isNegated(clause))
    .flatMap((clause) => questionIn(clause) ?? []);
  return told.length > 0
    ? { kind: 'asks', questions: told, requests: [] }
    : { kind: 'unsupported' };
}

/** The reply form as the rules fill it in for one utterance, in lower case. */
function replyTo(utterance: string, context: IntentContext): Reply {
  if (HELP.test(utterance)) return { kind: 'help' };
  if (REPEAT.test(utterance)) return { kind: 'repeat' };
  const reading = readingIn(utterance, context);
  if (reading !== undefined) return reading;
  const reply = tasksOf(clausesOf(utterance, context));
  if (reply.kind !== 'unsupported') return reply;
  return saysFinished(utterance, context) ? { kind: 'finish' } : reply;
}

/** The keyword answer for one question. */
export function defaultFakeIntent(context: IntentContext): Intent {
  const intent = intentOfReply({ intent: replyTo(context.utterance.toLowerCase(), context) });
  return intent === 'invalid' ? { kind: 'unsupported' } : intent;
}
