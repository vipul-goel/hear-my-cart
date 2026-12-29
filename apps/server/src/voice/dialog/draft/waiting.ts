import type { SpokenItem } from '../../../services/facade.js';
import type { ConfirmationSubject } from '../../session/types.js';

/*
 * A confirmation that is still waiting for its answer, as the call's lines speak of it: the words for
 * what acts on it once its question is not read again by itself, and the words for the request it is
 * about.
 *
 * No line of the call says that a request is still waiting, or recites the keys that would answer it
 * now. After a yes or a 1 that did not count, and after the answers, the refusals and the help that
 * the conversation says it for (`../controller/conversation.ts`, "The question again"), the question
 * itself is read again, and says how it can be answered (`ConsentGate.understood`). So no line
 * invites an answer that is then not taken. Only once three readings were interrupted, and the gate
 * reads no more by itself, do two lines say what acts then, each worded as it is sent, never as it
 * is queued:
 * - the line that stops the replays (`stoppedChoices`): what to say and the keys, since the caller's
 *   speech may be the trouble; while speech is paused the keys alone (`stoppedKeys`);
 * - the line for a key that did not count after that (`stoppedKeys`).
 * A request that waits unread, since the bill could not be checked when it was to be read, has lines
 * of its own (`READBACK_WITHHELD` and `unreadKeyText` in `./spoken.ts`).
 *
 * Nothing here reads the bill. What a repeat or a 7 does for a draft depends on the bill as the line
 * is sent, which the caller reads and passes (`canCheckBill`, true when left out): while the call can
 * check the bill, the request is read again; while it cannot, the words said in place of a reading
 * come instead (`READBACK_WITHHELD`), so a draft's line says "to try again" in place of the words for
 * hearing the request again, and nothing else in it changes. A withdraw offer's line is the same
 * either way: the offer is read again, whatever the bill.
 */

/** What waits for its answer: a draft's readback, or the offer to withdraw the open request. */
export type WaitingSubject = ConfirmationSubject['kind'];

/**
 * 7, 2 and the hash key, once the replays have stopped: the words for a line that answers a key, and
 * for every line while speech is paused. For a draft while the bill cannot be checked: "Press 7 to
 * try again, 2 to cancel it, or the hash key for the keypad menu.".
 */
export function stoppedKeys(subject: WaitingSubject, canCheckBill = true): string {
  if (subject !== 'draft') {
    return 'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';
  }
  return canCheckBill
    ? 'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.'
    : 'Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';
}

/**
 * The same once the replays have stopped, for the line that says so while speech is on: what to
 * say, then the key, for hearing it again and for a no, and the hash key. "Say repeat or press 7 to
 * hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad
 * menu.".
 */
export function stoppedChoices(subject: WaitingSubject, canCheckBill = true): string {
  if (subject !== 'draft') {
    return 'Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.';
  }
  return canCheckBill
    ? 'Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.'
    : 'Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';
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
