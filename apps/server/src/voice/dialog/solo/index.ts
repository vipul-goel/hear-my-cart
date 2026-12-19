import type { FlowSession } from '../../session/types.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import type { DialogDeps } from '../types.js';

/*
 * What a call says and does only in a solo demo, beside the dialogs that every call has
 * (docs/FEATURES.md, F06, "Solo mode"): what comes after a resolved request, and the quiet after the
 * review total that ends the call.
 *
 * The conversation (`controller/conversation.ts`) tells this dialog of nothing until the call is in
 * its solo demo, and never of a staffed call. The keys 8 and 9 are not its own: the conversation
 * takes them to the session facade, and what the simulated cashier then does comes as announcements.
 */

/** What the dialog works with, given as the call enters its solo demo. */
export interface SoloCall {
  /**
   * The conversation's view of the call's session, to read: whether speech is paused, or whether the
   * call is over. Lines are said through `say`.
   */
  readonly session: FlowSession;
  /**
   * The clock time by which the lines said to the caller so far have been spoken. It is an estimate
   * from their words: the platform does not tell when speech ends. A line counts once it is sent,
   * and one that the caller cuts off counts whole. The readback of a draft is not counted.
   */
  readonly spokenBy: () => number;
  /**
   * Queues the lines in order and ends the call when the words say so, as the conversation does with
   * the words for an announcement (`OutcomeWords`). Also from a timer. Lines given while the dialog
   * hears of a request's outcome belong to that outcome, so that 7 after them gives the request's
   * status. Nothing from the moment the dialog is stopped, inside `stop` included. Never throws:
   * words that cannot be read are logged as a failed step, and neither said nor followed by an end.
   */
  readonly say: (words: OutcomeWords) => void;
}

export interface SoloDialog {
  /**
   * The call is in its solo demo, and its first line there is queued. Called once. The sample is not
   * on the bill yet, so the query facade gives no fact here.
   */
  started(call: SoloCall): void;
  /**
   * An announcement, once the lines that the outcomes dialog gives for it are queued. Every one but
   * the end of the lane. `basketReady` comes as the checkout is marked ready, and again for each 8
   * on a checkout that still is: the review total has then been queued again, so the quiet that
   * ends the call can start afresh. Called inside a delivery of the register or a key, so it reads
   * and says, and takes no step through a facade.
   */
  heard(announcement: OutcomeAnnouncement): void;
  /**
   * The caller did something: a key, also one that does nothing; a digit entry, once it is complete;
   * or a turn of speech. It comes before any of these is acted on, 8 and 9 included. Also a key that
   * the consent gate took, once the gate has acted on it.
   *
   * Told too is the bare fact that the caller is active, where the conversation is given nothing
   * more (`CallFlow.callerActive`): a key that a digit entry took and that did not complete it;
   * speech that has begun and is not over, when the platform reports it; speech while speech
   * interpretation is paused, whose words are still dropped; and a key on which the consent gate
   * failed. So one utterance or one entry can be told several times. Nothing here says which input
   * it was.
   */
  input(): void;
  /**
   * The call is over, or its basket is gone. The dialog stops its timers. Called once, and nothing
   * is told after it.
   */
  stop(): void;
}

export type CreateSoloDialog = (deps: DialogDeps) => SoloDialog;

/** The solo dialog of one call. It says nothing yet, and no call ends by it. */
export const createSoloDialog: CreateSoloDialog = () =>
  Object.freeze({
    started: (): void => undefined,
    heard: (): void => undefined,
    input: (): void => undefined,
    stop: (): void => undefined,
  });
