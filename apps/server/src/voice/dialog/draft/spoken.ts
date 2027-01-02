import type {
  BasketView,
  DraftRefusal,
  SpokenItem,
  SubmitRefusal,
  WithdrawRefusal,
} from '../../../services/facade.js';
import type { ConfirmationEndReason } from '../../session/types.js';
import { refusalText } from '../resolve/spoken.js';
import {
  requestFor,
  stoppedKeys,
  waitingChoices,
  waitingKeys,
  type WaitingSubject,
} from './waiting.js';

/*
 * The words the draft dialog says itself: why a draft or a send was refused, how a confirmation
 * ended without consent, what happened to a key the consent gate took, and why a draft's readback
 * cannot be read now. The readback and the withdraw offer are the gate's to read
 * (../../templates/readback), and so is what is said for a yes or a 1 that did not count although the
 * question had been heard (../../templates/session-prompts.ts). Request status lines belong to the
 * controller.
 *
 * Every line here is fixed words around catalog names. None ever says a request was sent or
 * withdrawn: success is told by the request's status, which the controller speaks. Every line about a
 * request that waited to be sent and ended without consent, or about a key that did not count for it,
 * says "Nothing was sent.". Every such line about an offer to withdraw says that the request was not
 * withdrawn instead, and never "Nothing was sent.", since the request itself was sent. The refusal of
 * a change is worded the same whether another confirmation waits for its answer or not. Where a line
 * names 7 for a draft still waiting, its words follow whether the call can check the bill as the line
 * is sent, which the caller passes (`canCheckBill`, true when left out): "7 to try again" while it
 * cannot, as the words in place of a readback say (the rule is in `./waiting.ts`). The line for a key
 * while a request waits unread follows it too (`unreadKeyText`): it says that the bill cannot be
 * checked only while that is so. The words in place of a readback name no key to a caller who has not
 * asked for the keys and whose answers have not failed twice in a row (`readbackWithheld`).
 *
 * The refusal of a change or of a send while a request is open, the refusals of a withdrawal and the
 * ends of an offer to withdraw that point to the status end with "Press 6 for its status." as they
 * are worded here. That is the form for a line that answers a key, and for every line while speech
 * is paused. A line that answers speech, or that the call says by itself, ends with "You can ask for
 * its status." in its place, and one said once the call has left the place that sentence was queued
 * for ends with neither (`statusSentence`). The dialog itself says such a line in words, and with the
 * key only while speech is paused as the line is sent, or to refuse a change that came by keys
 * (`./index.ts`); whether any other line answers a key, and the place, are the conversation's to know
 * (`../controller/key-places.ts`), which gives the sentence its form after that. Every other
 * sentence stays, word for word.
 */

export const NOTHING_SENT = 'Nothing was sent.';

const NOT_WITHDRAWN = 'Your request was not withdrawn.';
const KEPT_OPEN = 'Your request was not withdrawn and is still open.';
/** How to hear a request's status, for a line that answers a key or is said while speech is paused. */
export const STATUS_KEY = 'Press 6 for its status.';
/** The same for a line that answers speech, or that the call says by itself. It names no key. */
export const STATUS_WORDS = 'You can ask for its status.';
const NOT_LINKED = `This call is not connected to a checkout. ${NOTHING_SENT}`;
const BASKET_CLOSED = `The checkout is closed. ${NOTHING_SENT}`;
const ASK_AGAIN = 'You can ask for the change again to hear a new readback.';
const TIMED_OUT = `That request timed out. ${NOTHING_SENT} You can ask for it again to hear a fresh readback.`;
const STATUS_CHANGED = 'The status of your request changed, so it was not withdrawn.';
const TOO_EARLY = 'That key came too early, so it did not count.';
const INTERRUPTED = 'The message was interrupted, so that key did not count.';
const DID_NOT_COUNT = 'That key did not count.';

/** Said when a draft was made but its readback could not be opened. */
export const READBACK_FAILED = `I could not read that request back. ${NOTHING_SENT}`;

const CANNOT_READ_BACK = `I cannot check the bill right now, so I cannot read your request back. ${NOTHING_SENT}`;

/**
 * Said in place of a draft's readback while the call cannot check the bill: the readback states
 * facts of the bill, so it is not read then. It says how to go on in words, and names no key.
 */
export const READBACK_WITHHELD_WORDS = `${CANNOT_READ_BACK} Say repeat to try again, or say no to cancel it.`;

/**
 * The same with the keys, each after what to say in its place: once the caller has asked which keys
 * there are, from the second answer in a row that came to nothing on, and for a key the consent gate
 * did not act on while the bill cannot be checked (`unreadKeyText`).
 */
export const READBACK_WITHHELD = `${CANNOT_READ_BACK} ${waitingChoices('draft', false)}`;

/** The same while speech is paused, when only the keys act. */
export const READBACK_WITHHELD_PAUSED = `${CANNOT_READ_BACK} ${waitingKeys('draft', false)}`;

/**
 * The words in place of a draft's readback, as they are sent: with the keys alone while speech is
 * paused, and otherwise with the keys beside what to say when they are due (`keysDue`), or in words.
 */
export function readbackWithheld(paused: boolean, keysDue: boolean): string {
  if (paused) return READBACK_WITHHELD_PAUSED;
  return keysDue ? READBACK_WITHHELD : READBACK_WITHHELD_WORDS;
}

const KEY_CHANGED_NOTHING = `${DID_NOT_COUNT} ${NOTHING_SENT}`;

/**
 * Said for a key the consent gate did not act on while a request still waits unread, once the call
 * can check the bill again: a repeat or a 7 reads the request then.
 */
export const KEY_WHILE_UNREAD = `${KEY_CHANGED_NOTHING} ${waitingChoices('draft')}`;

/** The same while speech is paused, when only the keys act. */
export const KEY_WHILE_UNREAD_PAUSED = `${KEY_CHANGED_NOTHING} ${waitingKeys('draft')}`;

/**
 * The line for a key the consent gate did not act on while a request waits unread, because the bill
 * could not be checked when it was to be read: by whether the call can check the bill as the line is
 * sent, and by whether speech is paused then. It answers a key, so it always names the keys.
 */
export function unreadKeyText(canCheckBill: boolean, paused: boolean): string {
  if (!canCheckBill) return readbackWithheld(paused, true);
  return paused ? KEY_WHILE_UNREAD_PAUSED : KEY_WHILE_UNREAD;
}

/** Said when the withdraw offer could not be opened. */
export const OFFER_FAILED = `I could not offer to withdraw your request. ${NOT_WITHDRAWN}`;

function sentenceStart(text: string): string {
  return `${text.charAt(0).toLocaleUpperCase('en')}${text.slice(1)}`;
}

/** "Instant coffee changed on the bill.", or "The item ..." without a name. */
function changedOnBill(item: SpokenItem | null): string {
  const name = item?.spokenName.trim() ?? '';
  return `${name === '' ? 'The item' : sentenceStart(name)} changed on the bill.`;
}

/**
 * Why no draft was made. The reasons the resolver also gives are said in its words, from the view
 * as it is when they are said:
 * - `notOnBill`: "Instant coffee is not on the bill.", while the view shows that;
 * - `quantityOutOfRange`: "A quantity must be from zero to ninety-nine. Nothing was sent.", and for
 *   an item to be added (`toAdd`) "A quantity to add must be from one to ninety-nine. Nothing was
 *   sent.";
 * - `noChange`: "Nothing was sent. The bill shows two packets of instant coffee.";
 * - `unavailable`: "I cannot check the bill right now.".
 * The others:
 * - `requestOpen`: "A request is already open. Press 6 for its status.", or with the status
 *   sentence in the form the conversation gives it (`statusSentence`);
 * - `notLinked`: "This call is not connected to a checkout. Nothing was sent.";
 * - `basketClosed`: "The checkout is closed. Nothing was sent.".
 * The words are the same while a confirmation waits for its answer. Where the caller asked for the
 * change in speech, its question is read again after them (`ConsentGate.understood`), but not after
 * `notLinked` and `basketClosed`: what waits could not be sent then either.
 */
export function draftRefusalText(
  view: BasketView,
  reason: DraftRefusal,
  item: SpokenItem | null,
  toAdd = false,
): string {
  switch (reason) {
    case 'notOnBill':
    case 'quantityOutOfRange':
    case 'noChange':
    case 'unavailable':
      return refusalText(view, reason, item, 'later', null, toAdd);
    case 'requestOpen':
      return `A request is already open. ${STATUS_KEY}`;
    case 'notLinked':
      return NOT_LINKED;
    case 'basketClosed':
      return BASKET_CLOSED;
    default:
      return NOTHING_SENT;
  }
}

/**
 * Why a consented draft was not sent; null when the send failed without a reason. Never a word of
 * success.
 */
export function submitRefusalText(reason: SubmitRefusal | null, item: SpokenItem | null): string {
  switch (reason) {
    case 'draftExpired':
      return TIMED_OUT;
    case 'targetChanged':
    case 'lineChanged':
    case 'lineNotActive':
    case 'lineNotFound':
    case 'staleVersion':
      return `${changedOnBill(item)} ${NOTHING_SENT} ${ASK_AGAIN}`;
    case 'requestOpen':
      return `A request is already open. ${NOTHING_SENT} ${STATUS_KEY}`;
    case 'basketClosed':
      return BASKET_CLOSED;
    case 'notLinked':
    case 'unknownBasket':
      return NOT_LINKED;
    default:
      return `${NOTHING_SENT} You can ask for the change again.`;
  }
}

/**
 * Why a consented withdrawal did not happen; null when it failed without a reason. Never a word of
 * success.
 */
export function withdrawRefusalText(reason: WithdrawRefusal | null): string {
  switch (reason) {
    case 'staleVersion':
    case 'notAllowed':
      return `${STATUS_CHANGED} ${STATUS_KEY}`;
    case 'basketClosed':
      return 'Your request was not withdrawn, because the checkout is closed.';
    case 'notLinked':
    case 'unknownBasket':
      return 'Your request was not withdrawn, because this call is not connected to a checkout.';
    default:
      return `${NOT_WITHDRAWN} ${STATUS_KEY}`;
  }
}

/**
 * How a line's last sentence about the status is said: with the key, in words, or not at all.
 * - `key`: "Press 6 for its status.", for a line that answers a key, and while speech is paused;
 * - `words`: "You can ask for its status.", for a line that answers speech or is said by itself;
 * - `none`: left out, once the call has left the place the sentence was queued for.
 */
export type StatusForm = 'key' | 'words' | 'none';

/**
 * A line of this dialog with its last sentence about the status, in whichever of its two forms the
 * line has it, in the form asked for (`StatusForm`). A line that ends with neither is given back as
 * it is. Nothing else of the line changes.
 */
export function statusSentence(line: string, form: StatusForm): string {
  const said = [STATUS_KEY, STATUS_WORDS].find((sentence) => line.endsWith(` ${sentence}`));
  if (said === undefined) return line;
  const before = line.slice(0, line.length - said.length - 1);
  if (form === 'none') return before;
  return `${before} ${form === 'key' ? STATUS_KEY : STATUS_WORDS}`;
}

/**
 * A line of this dialog without its last sentence about the status, for a line sent once the call
 * has left the place that sentence was queued for. A line that does not end with that sentence is
 * given back as it is. Nothing else of the line changes.
 */
export function withoutStatusKey(line: string): string {
  return statusSentence(line, 'none');
}

/**
 * How a draft's confirmation ended without consent, or null when the dialog says nothing: a pause
 * (the pause line is the pause dialog's), a replacement (the dialog itself says, where another
 * request takes its place, which one is gone: `namedCancelText`), the end of the call or of the lane
 * (the lane's announcement is the controller's).
 */
export function draftEndedText(
  reason: ConfirmationEndReason,
  item: SpokenItem | null,
): string | null {
  switch (reason) {
    case 'cancelled':
      return `Request cancelled. ${NOTHING_SENT}`;
    case 'targetChanged':
      return `${changedOnBill(item)} ${NOTHING_SENT} ${ASK_AGAIN}`;
    case 'expired':
      return TIMED_OUT;
    default:
      return null;
  }
}

/**
 * "Your request for tea was cancelled. Nothing was sent.", which names the request that is gone:
 * - for a draft cancelled by a spoken no that came after the call had asked something else, such as
 *   "Do you mean instant coffee?", since the caller may have meant the no for that other question;
 * - for a draft that waited for its answer when another request took its place, said before the
 *   readback of the new one, since that readback alone does not tell that the first is gone.
 */
export function namedCancelText(item: SpokenItem | null): string {
  return `Your ${requestFor(item)} was cancelled. ${NOTHING_SENT}`;
}

/**
 * How a withdraw offer ended without consent, or null when the dialog says nothing: a
 * replacement, the end of the call or of the lane. `stillOpen` is whether the request is the open
 * request now, read when the words are said. Each line says that the request was not withdrawn, and
 * none says "Nothing was sent.", since the request was.
 */
export function withdrawalEndedText(
  reason: ConfirmationEndReason,
  stillOpen: boolean,
): string | null {
  switch (reason) {
    case 'cancelled':
      return stillOpen ? KEPT_OPEN : `${NOT_WITHDRAWN} ${STATUS_KEY}`;
    case 'expired':
      return `The offer to withdraw timed out. ${NOT_WITHDRAWN}`;
    case 'paused':
      return NOT_WITHDRAWN;
    case 'targetChanged':
      return `${STATUS_CHANGED} ${STATUS_KEY}`;
    default:
      return null;
  }
}

export const KEY_LINES = ['early', 'interrupted', 'lost', 'stopped'] as const;
/**
 * What the dialog says about a key the gate took without acting on it. For a 1 that came while words
 * of the caller, or a question back of the call, were open, the gate itself says that nothing was
 * sent and reads the question again: such a key has no line here.
 * - `early`: a key while the readback was still playing, or before the gate armed;
 * - `interrupted`: a key while an interrupted readback waits to be read again;
 * - `lost`: a key while no reading of a draft is in flight, with nothing read since the words were
 *   last said in place of a reading, when the consent gate's count of interrupted readbacks has
 *   moved since those words: a reading was counted that was never sent, so no message was
 *   interrupted. The gate as built counts no reading it loses in that time, so such a key gets
 *   `unreadKeyText` instead; this line is kept for a count that differs from the one recorded.
 *   While the bill cannot be checked, what is said in place of the reading tried again is those
 *   words again, after which a key does not count either. So the line gives no reason and names
 *   no key: "That key did not count. Nothing was sent.";
 * - `stopped`: a key other than 2 and 7 after the replays stopped.
 */
export type KeyLine = (typeof KEY_LINES)[number];

/**
 * The line for a key that did not count, for a draft's readback or a withdraw offer: that nothing was
 * sent, or for an offer that the request was not withdrawn. `stopped` is "That key did not count."
 * and that sentence, then the keys once the replays have stopped, which for a draft while the bill
 * cannot be checked as the line is sent (`canCheckBill` false) say "7 to try again". The other lines
 * name no key.
 */
export function keyResultText(line: KeyLine, subject: WaitingSubject, canCheckBill = true): string {
  const came = subject === 'draft' ? NOTHING_SENT : NOT_WITHDRAWN;
  switch (line) {
    case 'early':
      return `${TOO_EARLY} ${came}`;
    case 'interrupted':
      return `${INTERRUPTED} ${came}`;
    case 'lost':
      return `${DID_NOT_COUNT} ${came}`;
    case 'stopped':
      return `${DID_NOT_COUNT} ${came} ${stoppedKeys(subject, canCheckBill)}`;
  }
}
