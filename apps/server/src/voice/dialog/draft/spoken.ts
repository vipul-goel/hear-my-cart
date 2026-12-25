import type {
  BasketView,
  DraftRefusal,
  SpokenItem,
  SubmitRefusal,
  WithdrawRefusal,
} from '../../../services/facade.js';
import type { ConfirmationEndReason } from '../../session/types.js';
import { REVIEW_KEY } from '../../templates/query/index.js';
import { refusalText, withReminder, type WaitingConfirmation } from '../resolve/spoken.js';
import { stoppedKeys, waitingReminder, type WaitingStage, type WaitingSubject } from './waiting.js';

/*
 * The words the draft dialog says itself: why a draft or a send was refused, how a confirmation
 * ended without consent, what happened to a key the consent gate took, and why a draft's readback
 * cannot be read now. The readback and the withdraw offer are the gate's to read
 * (../../templates/readback). Request status lines belong to the controller.
 *
 * Every line here is fixed words around catalog names. None ever says a request was sent or
 * withdrawn: success is told by the request's status, which the controller speaks. Every line
 * about a confirmation that ended without consent, or a key that did not count, says "Nothing was
 * sent." A refused draft, while another confirmation waits for its key, is followed in the same
 * line by what is still waiting, unless that request could not be sent anyway. Where a line names
 * 7 for a draft still waiting, its words follow whether the call can check the bill as the line is
 * sent, which the caller passes (`canCheckBill`, true when left out): "7 to try again" while it
 * cannot, as `READBACK_WITHHELD` says (the rule is in `./waiting.ts`).
 *
 * The refusal of a send while a request is open, the refusals of a withdrawal that name 6, and the
 * ends of an offer to withdraw that name 6 end with "Press 6 for its status.". Said once the call
 * has left the place that sentence was queued for, each is said without it (`withoutStatusKey`;
 * the place is the conversation's, `../controller/key-places.ts`): every other sentence stays,
 * word for word.
 *
 * One line names 9: in a solo demo, the end of an offer to withdraw that the caller ended with 2,
 * while the request is open and the simulated cashier has received it. It ends with "Press 9 to
 * have them review it.", as 9 acts again once the offer is gone (`withdrawalEndedText`).
 */

export const NOTHING_SENT = 'Nothing was sent.';

const NOT_WITHDRAWN = 'Your request was not withdrawn.';
const KEPT_OPEN = `${NOTHING_SENT} Your request was not withdrawn and is still open.`;
const STATUS_KEY = 'Press 6 for its status.';
const NOT_LINKED = `This call is not connected to a checkout. ${NOTHING_SENT}`;
const BASKET_CLOSED = `The checkout is closed. ${NOTHING_SENT}`;
const ASK_AGAIN = 'You can ask for the change again to hear a new readback.';
const TIMED_OUT = `That request timed out. ${NOTHING_SENT} You can ask for it again to hear a fresh readback.`;
const STATUS_CHANGED = 'The status of your request changed, so it was not withdrawn.';
const JUST_SPOKEN = 'That 1 did not count, because you had just spoken.';
const TOO_EARLY = 'That key came before the message finished, so it did not count.';
const INTERRUPTED = 'The message was interrupted, so that key did not count.';
const DID_NOT_COUNT = 'That key did not count.';

/** Said when a draft was made but its readback could not be opened. */
export const READBACK_FAILED = `I could not read that request back. ${NOTHING_SENT}`;

/**
 * Said in place of a draft's readback while the call cannot check the bill: the readback states
 * facts of the bill, so it is not read then. Said again for a key the consent gate did not act on
 * meanwhile.
 */
export const READBACK_WITHHELD = `I cannot check the bill right now, so I cannot read your request back. ${NOTHING_SENT} Press 7 to try again, or 2 to cancel it.`;

/** Said when the withdraw offer could not be opened. */
export const OFFER_FAILED = `I could not offer to withdraw your request. ${NOTHING_SENT} ${NOT_WITHDRAWN}`;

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
 * - `quantityOutOfRange`: "A quantity must be from zero to ninety-nine. Nothing was sent.";
 * - `noChange`: "Nothing was sent. The bill shows two packets of instant coffee.";
 * - `unavailable`: "I cannot check the bill right now.".
 * The others:
 * - `requestOpen`: "A request is already open. Press 6 for its status.";
 * - `notLinked`: "This call is not connected to a checkout. Nothing was sent.";
 * - `basketClosed`: "The checkout is closed. Nothing was sent.".
 * `waiting` is the confirmation waiting for its key as the words are said, or null when none is.
 * The first five are followed in the same line by what is still waiting (`withReminder`): for
 * example "A request is already open. Press 6 for its status. The offer to withdraw your request
 * for bread is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.".
 * `notLinked` and `basketClosed` never are, since the request still waiting could not be sent then
 * either; nor is a reason not named here, as nothing says whether that request could still be sent.
 * `canCheckBill` is whether the call can check the bill as the words are said: a draft still
 * waiting is followed by "7 to try again" while it cannot.
 */
export function draftRefusalText(
  view: BasketView,
  reason: DraftRefusal,
  item: SpokenItem | null,
  waiting: WaitingConfirmation | null = null,
  canCheckBill = true,
): string {
  switch (reason) {
    case 'notOnBill':
    case 'quantityOutOfRange':
    case 'noChange':
    case 'unavailable':
      return refusalText(view, reason, item, waiting, canCheckBill);
    case 'requestOpen':
      return withReminder(`A request is already open. ${STATUS_KEY}`, waiting, canCheckBill);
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
 * A line of this dialog without its last sentence, "Press 6 for its status.", for a line sent once
 * the call has left the place that sentence was queued for. A line that does not end with that
 * sentence is given back as it is. Nothing else of the line changes.
 */
export function withoutStatusKey(line: string): string {
  const ending = ` ${STATUS_KEY}`;
  return line.endsWith(ending) ? line.slice(0, line.length - ending.length) : line;
}

/**
 * How a draft's confirmation ended without consent, or null when the dialog says nothing: a pause
 * (the pause line is the pause dialog's), a replacement (the new readback follows), the end of the
 * call or of the lane (the lane's announcement is the controller's).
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
 * How a withdraw offer ended without consent, or null when the dialog says nothing: a
 * replacement, the end of the call or of the lane. `stillOpen` is whether the request is the open
 * request now, read when the words are said. `reviewKey` is whether 9 has the simulated cashier
 * review that request then: the line that a request is still open then ends with "Press 9 to have
 * them review it.". No other end has that sentence.
 */
export function withdrawalEndedText(
  reason: ConfirmationEndReason,
  stillOpen: boolean,
  reviewKey = false,
): string | null {
  switch (reason) {
    case 'cancelled':
      if (!stillOpen) return `${NOTHING_SENT} ${NOT_WITHDRAWN} ${STATUS_KEY}`;
      return reviewKey ? `${KEPT_OPEN} ${REVIEW_KEY}` : KEPT_OPEN;
    case 'expired':
      return `The offer to withdraw timed out. ${NOTHING_SENT} ${NOT_WITHDRAWN}`;
    case 'paused':
      return `${NOTHING_SENT} ${NOT_WITHDRAWN}`;
    case 'targetChanged':
      return `${STATUS_CHANGED} ${NOTHING_SENT} ${STATUS_KEY}`;
    default:
      return null;
  }
}

export const KEY_LINES = ['held', 'early', 'interrupted', 'lost', 'stopped'] as const;
/**
 * What the dialog says about a key the gate took without acting on it:
 * - `held`: a 1 right after the caller spoke, before the call had worked out the words: words it
 *   is still working out, words it answered with a question back or the recovery prompt, or words
 *   it dropped. The key ends that turn, so the words are not acted on, and the next fresh 1
 *   counts. The line says the 1 did not count and that nothing was sent, then names the request
 *   still waiting with the keys that act on it, as the confirmation stands when the line is sent
 *   (`waitingReminder`): none while it is being read again;
 * - `early`: a key while the readback was still playing, or before the gate armed;
 * - `interrupted`: a key while an interrupted readback waits to be read again;
 * - `lost`: a key while no reading of a draft is in flight, with nothing read since the words were
 *   last said in place of a reading, when the consent gate's count of interrupted readbacks has
 *   moved since those words: a reading was counted that was never sent, so no message was
 *   interrupted. The gate as built counts no reading it loses in that time, so such a key gets
 *   those words again instead; this line is kept for a count that differs from the one recorded.
 *   While the bill cannot be checked, what is said in place of the reading tried again is those
 *   words again, after which a key does not count either. So the line gives no reason and names
 *   no key: "That key did not count. Nothing was sent.";
 * - `stopped`: a key other than 2 and 7 after the replays stopped.
 */
export type KeyLine = (typeof KEY_LINES)[number];

/**
 * What a line names of the confirmation still waiting: the item its request is for, and the state
 * the confirmation is in as the line is sent.
 */
export interface StillWaiting {
  readonly item: SpokenItem | null;
  readonly stage: WaitingStage;
}

/**
 * The line for a key that did not count, for a draft's readback or a withdraw offer. Only `held`
 * reads `waiting`: "That 1 did not count, because you had just spoken. Nothing was sent.", then
 * what is still waiting with its keys, for example "Your request for tea is still waiting. Press 1
 * to send it, 2 to cancel, or 7 to hear it again." while armed. Without `waiting`, or while the
 * confirmation is being read again, the first two sentences alone. `stopped` is "That key did not
 * count. Nothing was sent.", then the keys once the replays have stopped. For a draft while the
 * bill cannot be checked as the line is sent (`canCheckBill` false), the keys in `held` and
 * `stopped` say "7 to try again"; the other lines name no key.
 */
export function keyResultText(
  line: KeyLine,
  subject: WaitingSubject,
  waiting: StillWaiting | null = null,
  canCheckBill = true,
): string {
  switch (line) {
    case 'held': {
      const reminder =
        waiting === null
          ? null
          : waitingReminder(subject, waiting.item, waiting.stage, canCheckBill);
      return reminder === null
        ? `${JUST_SPOKEN} ${NOTHING_SENT}`
        : `${JUST_SPOKEN} ${NOTHING_SENT} ${reminder}`;
    }
    case 'early':
      return `${TOO_EARLY} ${NOTHING_SENT}`;
    case 'interrupted':
      return `${INTERRUPTED} ${NOTHING_SENT}`;
    case 'lost':
      return `${DID_NOT_COUNT} ${NOTHING_SENT}`;
    case 'stopped':
      return `${DID_NOT_COUNT} ${NOTHING_SENT} ${stoppedKeys(subject, canCheckBill)}`;
  }
}
