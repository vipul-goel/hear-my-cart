import type { SpokenItem } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  type Confirmation,
  type ConfirmationSubject,
} from '../../session/types.js';

/*
 * A confirmation that is still waiting for its answer, as the call's lines speak of it: the state it
 * is in, the words for the keys that act on it once its question is not read again by itself, and the
 * words for the request it is about.
 *
 * No line of the call says that a request is still waiting, or recites the keys that would answer it
 * now. After a yes or a 1 that did not count, and after the answers and refusals that the conversation
 * says it for (`../controller/conversation.ts`, "The question again"), the question itself is read
 * again, and says how it can be answered (`ConsentGate.understood`). Two lines read the state here,
 * each as it is sent, never as it is queued: help while a confirmation waits
 * (`../controller/conversation.ts`), which names only keys that do what it says in that state, and the
 * line for a key once the replays have stopped (`stoppedKeys`).
 * - armed: a reading played to the end and the guard window passed. 1, 2, 7 and star act;
 * - stopped: three interrupted readbacks, no readback in flight, and no reading that the gate
 *   tries again by itself. 2, 7, star and the hash key act, and every 1 is dropped;
 * - reading: every other pending state, which is one of three:
 *   - a reading is queued, playing, or played to the end with its guard window not yet passed;
 *   - an interrupted reading waits to be read again: the gate reads it again by itself when the
 *     wait after the caller's speech ends, unless the confirmation ends first;
 *   - a reading was not read because the bill could not be checked, and no reading has been read
 *     since: readings lost to the caller's speech before they were sent are not read, and the gate
 *     does not count them as interrupted readbacks. The gate then reads nothing by itself until
 *     the caller speaks; it tries the reading again after that, also once the replays have stopped,
 *     or at a 7.
 *
 * `waitingStage` maps the gate's snapshot alone. The snapshot does not say whether a reading was
 * not read with none read since, so a draft whose reading a 7 asked for after the replays stopped,
 * and that was not read, looks stopped there, also after readings lost since. The draft dialog
 * knows, and decides that case where it words a confirmation (`DraftDialog.waiting`); there it
 * also words an offer whose request no longer stands as offered as being read, in every state,
 * since no key can then withdraw the request, and any key the gate takes ends the offer.
 *
 * Nothing here reads the bill. What 7 does for a draft depends on the bill as the line is sent, which
 * the caller reads and passes (`canCheckBill`, true when left out): while the call can check the
 * bill, 7 reads the request again; while it cannot, 7 gets the words said in place of a reading
 * instead (`READBACK_WITHHELD`), so a draft's keys say "7 to try again" in place of the words for
 * hearing the request again, and nothing else in them changes. A withdraw offer's keys are the same
 * either way: its 7 reads the offer again, whatever the bill.
 */

/** The state of a pending confirmation, as a line that speaks of it is worded. */
export type WaitingStage = 'armed' | 'stopped' | 'reading';

/** What waits for its answer: a draft's readback, or the offer to withdraw the open request. */
export type WaitingSubject = ConfirmationSubject['kind'];

/**
 * A confirmation waiting for its answer, as a line said now words it (`DraftDialog.waiting`): what
 * waits, and the state it is in.
 */
export interface Waiting {
  readonly subject: WaitingSubject;
  readonly stage: WaitingStage;
}

/**
 * True once the replays of a confirmation have stopped: its interrupted readbacks have reached the
 * limit and no readback is in flight. Only then does the gate leave the hash key to the call, and
 * from then on it drops every 1 until a 7 has the readback read again.
 */
export function replaysStopped(confirmation: Confirmation): boolean {
  return (
    confirmation.interruptions >= MAX_INTERRUPTED_READBACKS && confirmation.utteranceId === null
  );
}

/**
 * The state of a pending confirmation from the gate's snapshot alone, which does not say whether a
 * draft's reading was not read with none read since: the draft dialog decides that
 * (`DraftDialog.waiting`).
 */
export function waitingStage(confirmation: Confirmation): WaitingStage {
  if (confirmation.state === 'armed') return 'armed';
  return replaysStopped(confirmation) ? 'stopped' : 'reading';
}

/**
 * 7, 2 and the hash key, once the replays have stopped. For a draft while the bill cannot be
 * checked: "Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.".
 */
export function stoppedKeys(subject: WaitingSubject, canCheckBill = true): string {
  if (subject !== 'draft') {
    return 'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';
  }
  return canCheckBill
    ? 'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.'
    : 'Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';
}

/** The item's spoken name, or nothing when there is none or it cannot be read. */
function spokenNameOf(item: SpokenItem | null): string {
  try {
    return item?.spokenName.trim() ?? '';
  } catch {
    return '';
  }
}

/** "request for tea", or "request" without the item's name. */
export function requestFor(item: SpokenItem | null): string {
  const name = spokenNameOf(item);
  return name === '' ? 'request' : `request for ${name}`;
}
