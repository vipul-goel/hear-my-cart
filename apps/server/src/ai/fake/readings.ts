import type { IntentReply } from '../live/reply.js';
import type { IntentContext } from '../types.js';
import { isQuestion } from './clauses.js';
import { read } from './items.js';

/*
 * How much of the bill the call is to read aloud from now on, by the usual wordings. Only a sentence
 * that names no item sets it: "stop reading the rice" sets nothing. Nor does a question, such as "what
 * is the total", unless it is a wish: "can you read only the totals". The words are looked for in the
 * plain form of a sentence, which has neither "the" nor "please".
 */

/** What makes a sentence one about what is to come, and not about the bill as it is. */
const FROM_NOW_ON =
  '(?:from now on|when(?:ever)? (?:it|they|something|anything)|(?:every|each) time|as (?:it|they|you)|while|cashier scans|is enough)';

const READINGS = [
  [
    'readNothing',
    [
      "\\b(?:stop|don't|do not|no more) (?:read|reading|talk|talking)\\b",
      '\\b(?:be|stay|stayed|keep) quiet\\b',
      '\\bread (?:me )?nothing\\b',
      '\\bunless i ask\\b',
    ],
  ],
  [
    'readTotals',
    [
      '\\b(?:only|just)(?: read| reading| say)? totals?\\b',
      '\\btotals? only\\b',
      '\\b(?:only|just)\\b.*\\btotals\\b',
      `\\btotal\\b.*\\b${FROM_NOW_ON}\\b`,
      `\\b${FROM_NOW_ON}\\b.*\\b(?:only|just)\\b.*\\btotal\\b`,
    ],
  ],
  [
    'readItems',
    [
      '\\b(?:start|keep|go on|resume) reading\\b',
      '\\bread (?:every|each) (?:single )?(?:item|thing)\\b',
      `\\b(?:every|each|all)\\b.*\\b${FROM_NOW_ON}\\b`,
      `\\b${FROM_NOW_ON}\\b.*\\b(?:every|each|all)\\b`,
    ],
  ],
] as const;

/** In this order: "stop reading every item" asks for nothing, and "not each item, just the total" for totals. */
const SETTINGS = READINGS.map(([kind, words]) => ({ kind, said: new RegExp(words.join('|')) }));

const WISH = /^(?:can|could|will|would) you\b/;
/** "Don't stop reading" wants nothing changed. */
const GOES_ON = /\b(?:don't|do not|never) stop\b/;

/** The reply for a sentence that sets how much is read; undefined for every other. */
export function readingIn(
  utterance: string,
  context: IntentContext,
): IntentReply['intent'] | undefined {
  const said = read(utterance, context);
  if (said.mentions.length > 0 || GOES_ON.test(said.plain)) return undefined;
  if (isQuestion(said) && !WISH.test(said.plain)) return undefined;
  const set = SETTINGS.find((setting) => setting.said.test(said.plain));
  return set === undefined ? undefined : { kind: set.kind };
}
