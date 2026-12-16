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
 * - reading: every other pending state. A reading is queued or playing, a replay is on its way
 *   after the caller spoke, or a reading was not read because the bill could not be checked and no
 *   reading has been read since: readings lost to the caller's speech before they were sent are
 *   not read, and the gate does not count them as interrupted readbacks. The gate then tries the
 *   reading again by itself once the caller has spoken, also after the replays have stopped. A
 *   reading follows by itself, or the words said in its place have given the keys.
 *
 * `waitingStage` maps the gate's snapshot alone. The snapshot does not say whether a reading was
 * not read with none read since, so a draft whose reading a 7 asked for after the replays stopped,
 * and that was not read, looks stopped there, also after readings lost since. The draft dialog
 * knows, and decides that case where it words a confirmation (`DraftDialog.waiting`); there it
 * also words an offer whose request no longer stands as offered as being read, in every state,
 * since any key then ends the offer.
 *
 * Nothing here reads the bill. The item is the catalog's spoken name of the item the request is
 * for, as the withdraw offer names it; without one, the words say only "your request".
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

/** 1, 2 and 7, while the confirmation is armed. */
export function armedKeys(subject: WaitingSubject): string {
  return subject === 'draft'
    ? 'Press 1 to send it, 2 to cancel, or 7 to hear it again.'
    : 'Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';
}

/** 7, 2 and the hash key, once the replays have stopped. */
export function stoppedKeys(subject: WaitingSubject): string {
  return subject === 'draft'
    ? 'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.'
    : 'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';
}

/** 7 and 2, and no other key. */
export function repeatOrEndKeys(subject: WaitingSubject): string {
  return subject === 'draft'
    ? 'Press 7 to hear your request again, or 2 to cancel it.'
    : 'Press 7 to hear the offer again, or 2 to keep your request.';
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
 * - reading: null. A reading follows by itself and gives the keys, or, while the bill cannot be
 *   checked, the words said in its place do: the gate tries the reading again by itself once the
 *   caller has spoken. "Press 1" would not be true yet. An offer whose request no longer stands as
 *   offered counts as being read too: nothing is said in place of its readings, and any key ends
 *   it. So does a confirmation whose state cannot be told for sure: no key is sure to act then.
 * Without the item's name the first sentence is "Your request is still waiting." or "The offer to
 * withdraw your request is still waiting.".
 */
export function waitingReminder(
  subject: WaitingSubject,
  item: SpokenItem | null,
  stage: WaitingStage,
): string | null {
  switch (stage) {
    case 'armed':
      return `${stillWaiting(subject, item)} ${armedKeys(subject)}`;
    case 'stopped':
      return `${stillWaiting(subject, item)} ${stoppedKeys(subject)}`;
    case 'reading':
      return null;
  }
}
