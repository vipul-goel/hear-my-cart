import type { Intent } from '@hear-my-cart/contracts';

import {
  intentOfReply,
  type IntentReply,
  type ReplyQuestion,
  type ReplyRequest,
} from '../live/reply.js';
import type { IntentContext } from '../types.js';
import { additionCompleted } from './answers.js';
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
import { clearTopicsIn, topicIn } from './topics.js';

/*
 * The fake provider's built-in answers: plain keyword rules over the redacted utterance and the
 * labels of the items. They make local mode usable without a model. They are deliberately simple
 * and never guess an item: when the item is unclear the answer is `clarify`, even with one item on
 * the bill. A question never prepares a change. A question about discounts is about one item when
 * it names that item, or when it points back to an item of an earlier turn ("is there a discount on
 * it"); otherwise it is about every discount, whatever was said before. A short answer that only picks
 * an item of the store completes the addition that the caller asked for before the question.
 *
 * The rules fill in the same form as the live model, and the same function makes the intent of it,
 * so that a sentence they understand leads to the same place as one that the model understands.
 */

const HELP = /\bhelp\b|\bwhat (?:else )?(?:can|could|may) i (?:say|do|ask|request)\b/;
const REPEAT = /\brepeat\b|\bsay (?:that|it) again\b|\bpardon\b/;

/*
 * A caller who is done with the call or has nothing more to ask. The whole sentence must be one of
 * these, with at most a polite word around it, and it is read only when no other rule applies. So
 * "I'm done with the tea, remove it" stays a removal, "I'm done, I want to pay" calls the cashier,
 * and "are you finished scanning the rice" is unsupported. "No more questions" is not here: "more"
 * with no count is a change to ask about by the rules of the requests, and stays one.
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
 * Everyday words, of which a sentence that means something holds at least one. A short list is
 * enough: a sentence is taken for nonsense only when it has none of them and no rule reads it.
 */
const EVERYDAY = new Set(
  (
    'a about actually add again ah all alright also am an and another any anybody anyone anything are as ask ' +
    'at back bag be bill bought but buy bye call can cashier change check come could did different do does ' +
    'done else end enough everything fewer find fine finished follow for from get give go going good ' +
    'goodbye got great had has have he hello help her here hey hi him hold how i if in is it item items ' +
    'just keep know later leave less let like list listen little look make many may maybe me minute moment ' +
    'more most much my need never new next nice no not nothing now of off oh ok okay on one only open or ' +
    'order other our out over pay please press price put quiet read ready really remove right said say scan ' +
    'see sell send set she shop should so some somebody someone something sorry start stop store sure take ' +
    'talk tell than thank thanks that the their them then there these they thing things think this those ' +
    'to today tomorrow too total two um until up us very wait want was watch we well were what when where ' +
    'which who why will with without would wrong yes yet you your zero'
  ).split(' '),
);

/** Two or more words that mean nothing together as far as a list of everyday words can tell. */
function isNonsense(utterance: string, context: IntentContext): boolean {
  if (read(utterance, context).mentions.length > 0) return false;
  if (!/^[a-z\s.,!?'\u2019-]+$/.test(utterance)) return false;
  const words = utterance.match(/[a-z]+/g) ?? [];
  return words.length > 1 && !words.some((word) => EVERYDAY.has(word));
}

/** Adds a call for the cashier, unless the sentence made the same one before. */
function addTopic(requests: ReplyRequest[], call: ReplyRequest): void {
  if (!requests.some(({ topic }) => topic === call.topic)) requests.push(call);
}

/**
 * Leaves out a different one of an item that the sentence also changes. In "the tea is torn, take it
 * off" the damage is only the reason.
 */
function withoutReasons(requests: readonly ReplyRequest[]): readonly ReplyRequest[] {
  const changed = new Set(requests.flatMap((one) => (one.do === 'callCashier' ? [] : one.items)));
  return requests.filter(
    ({ topic, items }) => topic !== 'itemReplacement' || !items.some((ref) => changed.has(ref)),
  );
}

/**
 * What the parts of a sentence ask and want. In a sentence of one part any words of a question are
 * taken for one ("the tea price"); among several, only a part that asks. A part that tells
 * something beside a request ("the tea costs too much, take it off") is no question. A part that is
 * neither may still call for the cashier. When nothing is asked or wanted, a part that tells what was
 * done or what is not wanted is read for its question.
 */
function tasksOf(clauses: readonly Clause[]): Reply {
  const questions: ReplyQuestion[] = [];
  const requests: ReplyRequest[] = [];
  let unclear = false;
  for (const clause of clauses) {
    const calls = clearTopicsIn(clause);
    if (calls.length > 0) {
      for (const call of calls) addTopic(requests, call);
      continue;
    }
    const wanted = requestsIn(clause);
    if (wanted === 'unclear') {
      unclear = true;
      continue;
    }
    requests.push(...wanted);
    if (wanted.length > 0) continue;
    const asked = clauses.length === 1 || asksToBeTold(clause) ? questionIn(clause) : undefined;
    if (asked !== undefined) {
      questions.push(asked);
      continue;
    }
    const left = topicIn(clause);
    if (left !== undefined) addTopic(requests, left);
  }
  if (questions.length + requests.length > 0) {
    return { kind: 'asks', questions, requests: [...withoutReasons(requests)] };
  }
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
  const completed = additionCompleted(utterance, context, (turn, then) => {
    const before = replyTo(turn, then);
    return before.kind === 'asks' ? before.requests : [];
  });
  if (completed !== undefined) return { kind: 'asks', questions: [], requests: [completed] };
  const clauses = clausesOf(utterance, context);
  // "Help" alone asks what the call can do. "Help me carry this" wants somebody to come.
  const callsForHelp = (): boolean =>
    clauses.some((clause) => clearTopicsIn(clause).length > 0 || topicIn(clause) !== undefined);
  if (HELP.test(utterance) && !callsForHelp()) return { kind: 'help' };
  if (REPEAT.test(utterance)) return { kind: 'repeat' };
  const reading = readingIn(utterance, context);
  if (reading !== undefined) return reading;
  const reply = tasksOf(clauses);
  if (reply.kind !== 'unsupported') return reply;
  if (saysFinished(utterance, context)) return { kind: 'finish' };
  return isNonsense(utterance, context) ? { kind: 'nonsense' } : reply;
}

/** The keyword answer for one question. */
export function defaultFakeIntent(context: IntentContext): Intent {
  const intent = intentOfReply({ intent: replyTo(context.utterance.toLowerCase(), context) });
  return intent === 'invalid' ? { kind: 'unsupported' } : intent;
}
