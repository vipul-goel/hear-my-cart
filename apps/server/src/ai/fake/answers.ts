import type { IntentRef } from '@hear-my-cart/contracts';

import { isStoreRef } from '../context/index.js';
import { NO_TOPIC, type ReplyRequest } from '../live/reply.js';
import type { IntentContext } from '../types.js';
import { COUNT, MEASURES, countOf, namedIn, read, type Piece } from './items.js';

/*
 * The short answer to "Which coffee do you mean: instant coffee or filter coffee?" when it picks an
 * item of the store: "The filter one." It names an item and asks for nothing, so what is wanted is in
 * the caller's turn before the question. The rule is small and closed on purpose. The whole answer
 * must do nothing but name one of the items offered, and that turn must ask for an addition that the
 * item fits. Every other answer is read as any sentence is.
 */

/** An item that an answer picks, and how many of it, when the answer says that. */
interface Picked {
  readonly ref: IntentRef;
  readonly count: number | undefined;
}

/**
 * Words around an answer that change nothing of it. The plain form has no "please" and no "thank
 * you" any more. "No" is not one of them: "no filter coffee" turns the item down.
 */
const SMALL = '(?:yes|yeah|yep|okay|ok|um|uh|er|erm|hmm|oh|well)';
const ONLY_SMALL = new RegExp(`^(?:${SMALL}(?: |$))*$`);
/** "The filter one", "two of the filter one", "yes, the 200 gram filter coffee". */
const NAMES_ONLY = new RegExp(`^(?:${SMALL} )*(?:(${COUNT}) )?(?:# )*#(?: ones?)?(?: ${SMALL})*$`);
/** "A filter coffee" is one of it. */
const ARTICLE = /\ban?\b/;

/** Plain words alone: no question mark, no other sign and no other script, which are not read. */
const PLAIN_WORDS = /^[a-z0-9\s.,!'-]*$/;
/**
 * A long number with no measure after it: "200 filter coffees". Where the label has the same number
 * it would be taken for the size, and the caller may mean a count.
 */
const NUMBER_ALONE = new RegExp(`\\b\\d{3,}\\b(?![ -]?${MEASURES}\\b)`);

/** The item of the store that an answer picks among those offered, when it does nothing else. */
function pickedIn(answer: string, context: IntentContext): Picked | undefined {
  const pending = context.pendingClarification;
  const text = answer.replace(/\u2019/g, "'");
  if (pending?.kind !== 'whichItem' || !PLAIN_WORDS.test(text) || NUMBER_ALONE.test(text)) {
    return undefined;
  }
  const parts: readonly Piece[] = text
    .split(/[.,!]/)
    .map((part) => read(part, context))
    .filter(({ plain }) => !ONLY_SMALL.test(plain));
  const [naming, more] = parts;
  if (naming === undefined || more !== undefined) return undefined;
  const words = NAMES_ONLY.exec(naming.plain);
  const [mention, another] = namedIn(naming);
  if (words === null || mention === undefined || another !== undefined) return undefined;
  const [ref, other] = mention.fits;
  if (ref === undefined || other !== undefined) return undefined;
  if (!isStoreRef(ref) || !pending.refs.includes(ref)) return undefined;
  const count = countOf(words[1]) ?? (ARTICLE.test(naming.text) ? 1 : undefined);
  return count === 0 ? undefined : { ref, count };
}

/** The requests that a turn makes by the rules for every sentence. */
type ReadTurn = (turn: string, context: IntentContext) => readonly ReplyRequest[];

/**
 * The addition that a short answer completes: of the item it picks, and of as many as it says, or else
 * as the turn before the question said. Undefined when it completes none.
 */
export function additionCompleted(
  answer: string,
  context: IntentContext,
  requestsOf: ReadTurn,
): ReplyRequest | undefined {
  const picked = pickedIn(answer, context);
  if (picked === undefined) return undefined;
  const turn = context.recentTurns.at(-2);
  if (turn?.speaker !== 'caller' || context.recentTurns.at(-1)?.speaker !== 'service') {
    return undefined;
  }
  const then: IntentContext = {
    ...context,
    utterance: turn.text,
    recentTurns: context.recentTurns.slice(0, -2),
    pendingClarification: null,
  };
  const [wanted, another] = requestsOf(turn.text.toLowerCase(), then).filter(
    (request) => request.do === 'add' && request.items.includes(picked.ref),
  );
  if (wanted === undefined || another !== undefined) return undefined;
  // Zero stands for no number said: the form makes an addition of one unit of it.
  return {
    do: 'add',
    topic: NO_TOPIC,
    items: [picked.ref],
    number: picked.count ?? wanted.number,
  };
}
