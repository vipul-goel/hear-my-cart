import type { IntentFailure } from '@hear-my-cart/contracts';

import type { ClarifyQuestion, Resolution } from '../types.js';
import type { ItemId } from './items.js';
import { EMPTY_MEMORY, type Memory, type Pending } from './refs.js';

/*
 * Recovery. A failure of the intent provider, or a reply the checks cannot use, gives the short
 * recovery prompt and changes nothing about the task. A task that needs a second clarification in
 * a row gets the keypad offer instead of the second question. The offer is followed by the keypad
 * options, and so is the prompt from the second failure in a row on. While a confirmation is pending
 * they are said alone and name no key, and its question is read again after them (`recoveryText`),
 * with its keys after the offer, which counts as the second failure at least.
 *
 * A task begins with an utterance when no question is pending, or when the utterance starts a new
 * one (see `startsNewTask`). Clarifications are consecutive when no resolution that ends the task
 * came between them. Help, repeat, the recovery prompt and "no facts now" leave the task as it was;
 * every other resolution ends it. A question back that is not asked after all ends the task too.
 */

/** The clarifications in a row one task may need: at the second, the keypad menu is offered. */
export const CLARIFICATION_LIMIT = 2;

/** The recovery prompt for a failure of the intent provider. */
export function recoverFrom(failure: IntentFailure): Resolution {
  return { kind: 'recover', reason: failure };
}

/** A reply the checks cannot use: the recovery prompt, as for invalid output. */
export const UNUSABLE_REPLY: Resolution = Object.freeze({ kind: 'recover', reason: 'invalid' });

/**
 * Words in which the intent provider found no sense: the same prompt and the same steps as for a
 * reply that cannot be used, and no failure of the provider.
 */
export const NOT_UNDERSTOOD: Resolution = Object.freeze({
  kind: 'recover',
  reason: 'notUnderstood',
});

/** A question the call is about to ask. */
export interface Clarification {
  readonly kind: Pending['kind'];
  /** The items it offers, all on the bill, in the order it says them. */
  readonly items: readonly ItemId[];
  /** The question as the resolution carries it. */
  readonly question: ClarifyQuestion;
  /** The question as the call says it. */
  readonly questionText: string;
  /**
   * The question belongs to a change, so it is not asked while a request is open
   * (docs/FEATURES.md, F05). The place that makes the question decides it from the way the reply
   * went and from the words: every question back on the way to a change does, and so do "How many
   * should remain?" wherever it is asked and the question that takes its place when its item cannot
   * be said. Any other "Which ... do you mean?", on the way to an answer about the bill or a watch
   * or for a clarification with no request in it, does exactly when the words were all read and ask
   * for a change (see `readsAsChange` in ./index.ts). Only an answer to a question that belongs to a
   * change can complete one (see `Pending.asking`). Absent, it does not.
   */
  readonly forChange?: boolean;
}

/** The utterance that asks, as the memory keeps it. */
export interface Asker {
  /** The caller's words, redacted and cut like an earlier turn. */
  readonly text: string;
  /** No answer to the question may complete a change with these words: see `Pending.asking`. */
  readonly asking: boolean;
  /** `text` does not hold all the caller said: see `Pending.partly`. */
  readonly partly?: true;
}

/** A resolution and what the call remembers after it. */
export interface Outcome {
  readonly resolution: Resolution;
  readonly memory: Memory;
  /**
   * Set only with a question back that belongs to a change (see `Clarification.forChange`): what
   * the call remembers instead if the question is not asked after all. The resolution never
   * carries it.
   */
  readonly unasked?: Memory;
}

/**
 * Asks the question, or offers the keypad menu when it would be this task's second clarification
 * in a row. `memory` is the memory for this utterance: it still holds the pending question when
 * the utterance continues the same task, and none when it starts a new one. The question belongs
 * to a change only as the clarification says (`forChange`). The keypad offer forgets the task and
 * the earlier assumption, and is no question, so it never belongs to a change.
 */
export function clarifyOrRecover(
  memory: Memory,
  clarification: Clarification,
  asker: Asker,
): Outcome {
  const previous = memory.pending;
  const clarifications = (previous?.clarifications ?? 0) + 1;
  if (clarifications >= CLARIFICATION_LIMIT) {
    return { resolution: { kind: 'recover', reason: 'clarificationLimit' }, memory: EMPTY_MEMORY };
  }
  const partly = previous === null ? asker.partly : previous.partly;
  const pending: Pending = {
    kind: clarification.kind,
    items: clarification.items,
    questionText: clarification.questionText,
    taskText: previous?.taskText ?? asker.text,
    asking: previous?.asking ?? asker.asking,
    ...(partly === undefined ? {} : { partly }),
    clarifications,
  };
  // The items the question offers become the latest reference: the answer chooses among them.
  const recent =
    clarification.items.length > 0
      ? { items: clarification.items, text: asker.text }
      : memory.recent;
  const resolution: Resolution = { kind: 'clarify', question: clarification.question };
  if (clarification.forChange !== true) return { resolution, memory: { recent, pending } };
  // Not asked, the question is forgotten as a refusal that ends the task forgets it: the items
  // stay the latest reference, no question is pending, and the next one is a task's first again.
  return { resolution, memory: { recent, pending }, unasked: { recent, pending: null } };
}
