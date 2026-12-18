import type { SpokenItem } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  type Confirmation,
  type ConfirmationSubject,
} from '../../session/types.js';

/*
 * A confirmation that is still waiting for its key, as the call's lines speak of it: the state it
 * is in, and the words for the keys that act on it in that state. A line that speaks of it reads
 * that state when the line is sent, never when it is queued, and names only keys that do what the
 * line says, in that state:
 * - armed: a reading played to the end and the guard window passed. 1, 2, 7 and star act;
 * - stopped: three interrupted readbacks, no readback in flight, and no reading that the gate
 *   tries again by itself. 2, 7, star and the hash key act, and every 1 is dropped;
 * - reading: every other pending state, which is one of three:
 *   - a reading is queued, playing, or played to the end with its guard window not yet passed. One
 *     queued before a line is said before it; one queued after the line, as for a 7 while the line
 *     waits to be sent, can only come after it. One whose send failed was not said, though the gate
 *     takes it as being read;
 *   - an interrupted reading waits to be read again: the gate reads it again by itself when the
 *     wait after the caller's speech ends, unless the confirmation ends first;
 *   - a reading was not read because the bill could not be checked, and no reading has been read
 *     since: readings lost to the caller's speech before they were sent are not read, and the gate
 *     does not count them as interrupted readbacks. The gate then reads nothing by itself until
 *     the caller speaks; it tries the reading again after that, also once the replays have stopped,
 *     or at a 7.
 *   So a line said in this state cannot count on a reading to follow it: the only one may have been
 *   said before it, none may come until the caller speaks or presses 7, and one that is tried again
 *   has words only if the bill can be checked then. Every reading that is said gives the keys, and
 *   so do the words said in place of a draft's.
 *
 * `waitingStage` maps the gate's snapshot alone. The snapshot does not say whether a reading was
 * not read with none read since, so a draft whose reading a 7 asked for after the replays stopped,
 * and that was not read, looks stopped there, also after readings lost since. The draft dialog
 * knows, and decides that case where it words a confirmation (`DraftDialog.waiting`); there it
 * also words an offer whose request no longer stands as offered as being read, in every state,
 * since no key can then withdraw the request, and any key the gate takes ends the offer.
 *
 * Nothing here reads the bill. The item is the catalog's spoken name of the item the request is
 * for, as the withdraw offer names it; without one, the words say only "your request".
 *
 * What 7 does for a draft depends on the bill as the line is sent, which the caller reads and
 * passes (`canCheckBill`, true when left out): while the call can check the bill, 7 reads the
 * request again; while it cannot, 7 gets the words said in place of a reading instead
 * (`READBACK_WITHHELD`), so a draft's keys say "7 to try again" in place of the words for hearing
 * the request again, and nothing else in them changes. A withdraw offer's keys are the same either
 * way: its 7 reads the offer again, whatever the bill.
 */

/** The state of a pending confirmation, as a line that speaks of it is worded. */
export type WaitingStage = 'armed' | 'stopped' | 'reading';

/** What waits for a key: a draft's readback, or the offer to withdraw the open request. */
export type WaitingSubject = ConfirmationSubject['kind'];

/**
 * A confirmation waiting for its key, as a line said now words it (`DraftDialog.waiting`): what
 * waits, the item its request is for, and the state it is in.
 */
export interface Waiting {
  readonly subject: WaitingSubject;
  /** The catalog's item the request is for; null when the dialog has none. */
  readonly item: SpokenItem | null;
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
 * 1, 2 and 7, while the confirmation is armed. For a draft while the bill cannot be checked:
 * "Press 1 to send it, 2 to cancel, or 7 to try again.".
 */
export function armedKeys(subject: WaitingSubject, canCheckBill = true): string {
  if (subject !== 'draft') return 'Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';
  return canCheckBill
    ? 'Press 1 to send it, 2 to cancel, or 7 to hear it again.'
    : 'Press 1 to send it, 2 to cancel, or 7 to try again.';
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

/**
 * 7 and 2, and no other key. For a draft while the bill cannot be checked: "Press 7 to try again,
 * or 2 to cancel it.".
 */
export function repeatOrEndKeys(subject: WaitingSubject, canCheckBill = true): string {
  if (subject !== 'draft') return 'Press 7 to hear the offer again, or 2 to keep your request.';
  return canCheckBill
    ? 'Press 7 to hear your request again, or 2 to cancel it.'
    : 'Press 7 to try again, or 2 to cancel it.';
}

/** When the hash key opens the keypad menu, said before the replays stop. */
export function menuOnceEnded(subject: WaitingSubject): string {
  return subject === 'draft'
    ? 'The hash key opens the keypad menu once your request is sent or cancelled.'
    : 'The hash key opens the keypad menu once the offer is answered.';
}

/** The item's spoken name, or nothing when there is none or it cannot be read. */
function spokenNameOf(item: SpokenItem | null): string {
  try {
    return item?.spokenName.trim() ?? '';
  } catch {
    return '';
  }
}

/** "Your request for tea is still waiting.", or for a withdraw offer, that the offer is. */
function stillWaiting(subject: WaitingSubject, item: SpokenItem | null): string {
  const name = spokenNameOf(item);
  const request = name === '' ? 'request' : `request for ${name}`;
  return subject === 'draft'
    ? `Your ${request} is still waiting.`
    : `The offer to withdraw your ${request} is still waiting.`;
}

/**
 * What is still waiting, and the keys that act on it in the state it is in:
 * - armed: "Your request for tea is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it
 *   again."; for a withdraw offer, "The offer to withdraw your request for tea is still waiting.
 *   Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.";
 * - stopped: the same first sentence, then "Press 7 to hear the request again, 2 to cancel it, or
 *   the hash key for the keypad menu."; for a withdraw offer, "Press 7 to hear the offer again, 2 to
 *   keep your request, or the hash key for the keypad menu.";
 * - reading: null, as "Press 1" would not be true yet. A reading may have been said before the
 *   line, or may come after it, but none is sure to follow (see the header). Every reading that is
 *   said gives the keys, and so do the words said in its place while the bill cannot be checked. An
 *   offer whose request no longer stands as offered counts as being read too: nothing is said in
 *   place of its readings, and any key the gate takes ends it. So does a confirmation whose state
 *   cannot be told for sure: no key is sure to act then. A reading whose send failed was not said,
 *   though the gate takes it as being read.
 * Without the item's name the first sentence is "Your request is still waiting." or "The offer to
 * withdraw your request is still waiting.". For a draft while the bill cannot be checked
 * (`canCheckBill` false), the keys say "7 to try again" in place of "7 to hear it again" and "7 to
 * hear the request again"; an offer's keys are the same either way.
 */
export function waitingReminder(
  subject: WaitingSubject,
  item: SpokenItem | null,
  stage: WaitingStage,
  canCheckBill = true,
): string | null {
  switch (stage) {
    case 'armed':
      return `${stillWaiting(subject, item)} ${armedKeys(subject, canCheckBill)}`;
    case 'stopped':
      return `${stillWaiting(subject, item)} ${stoppedKeys(subject, canCheckBill)}`;
    case 'reading':
      return null;
  }
}
