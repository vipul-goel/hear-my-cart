/**
 * The words for what a request, the basket and the lane come to, beside a request's status
 * (docs/FEATURES.md, F06, F08 and section 7.4): the notice that a request's receipt is still
 * awaited, a Ready or End refused while a request is open, the review total, the update after a
 * ready basket is edited, the closing words, and the end of the lane. A request's status itself is
 * worded by the status template (`templates/query`).
 *
 * Rules the words keep:
 * - Every amount comes from the view they are given, read when the words are rendered, through the
 *   total answer of the query templates: the total only while the store declares its prices and
 *   discounts complete, and from a view that is not available, why the total is unavailable, with
 *   no amount. No line says a quantity.
 * - An item is named by the spoken name the catalog gives it ("this item" when that name is blank),
 *   and only when it is known.
 * - A line whose last sentence says how to hear more says that sentence only when `keyed` is true;
 *   every other sentence is the same either way. That sentence names what to say when `inWords` is
 *   true ("You can ask for its status.", "Say repeat to hear it again."), and the key otherwise
 *   ("Press 6 for its status.", "Press 7 to hear it again."), which is for a paused call.
 * - No line says paid or payment. Amounts are said in words; the only digit said is a key's.
 */
import type { BlockedCloseAction } from '@hear-my-cart/contracts';

import type { BasketView, SpokenItem } from '../../../services/facade.js';
import type { OutcomeAnnouncement } from '../../dialog/outcomes/types.js';
import { BILL_UNAVAILABLE, queryAnswer } from '../query/index.js';

/** Why the lane ended, as its announcement says. */
export type LaneEndReason = Extract<OutcomeAnnouncement, { readonly kind: 'laneEnded' }>['reason'];

/** The last sentence of a refused Ready or End: the key that says the request's status. */
const STATUS_KEY = 'Press 6 for its status.';
/** The same in words, for a call whose speech is on. */
const STATUS_WORDS = 'You can ask for its status.';

/** The last sentence of the review total: the key that says it again. */
const REPEAT_KEY = 'Press 7 to hear it again.';
/** The same in words, for a call whose speech is on. */
const REPEAT_WORDS = 'Say repeat to hear it again.';

/** The last sentence of the words for the end of the lane: how the shopper carries on. */
const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';

/** The item's spoken name, as it stands inside a sentence. */
function nameOf(item: SpokenItem): string {
  const spoken = item.spokenName.trim();
  return spoken === '' ? 'this item' : spoken;
}

/** " for instant coffee"; nothing when the item is not known. */
function forItem(item: SpokenItem | null): string {
  return item === null ? '' : ` for ${nameOf(item)}`;
}

/** The words, then the sentence that names a key when that sentence is said. */
function withKey(words: string, keySentence: string, keyed: boolean): string {
  return keyed ? `${words} ${keySentence}` : words;
}

/**
 * "Your current total is eight hundred sixty rupees.", or why the total cannot be given now, from
 * the view as it is.
 */
function totalNow(view: BasketView): string {
  return queryAnswer(view, { field: 'total' });
}

/**
 * Five seconds after a request was queued with no receipt from the cashier's screen. It states no
 * fact about the bill.
 */
export const RECEIPT_OUTSTANDING =
  'The register has not yet confirmed that your request is on the cashier’s screen.';

/**
 * Ready or End refused while a request is open, worded from the basket as it is when the line is
 * said. "Your basket cannot be marked ready yet, because your request for rice is still open."
 * only for a refused Ready while the basket is scanning. Otherwise "The checkout cannot be finished
 * yet, because …", which stays true in every state while a request is open: for a refused End, for
 * a refused Ready on a basket already ready or closed, and from a view that cannot say. The last
 * sentence, "You can ask for its status." in words or "Press 6 for its status.", follows when it
 * is said. Without the item when it is not known.
 */
export function closeBlockedWords(
  action: BlockedCloseAction,
  view: BasketView,
  item: SpokenItem | null,
  keyed: boolean,
  inWords = false,
): string {
  const open = `your request${forItem(item)} is still open.`;
  const readyRefused = action === 'ready' && view.available && view.state === 'SCANNING';
  const refused = readyRefused
    ? `Your basket cannot be marked ready yet, because ${open}`
    : `The checkout cannot be finished yet, because ${open}`;
  return withKey(refused, inWords ? STATUS_WORDS : STATUS_KEY, keyed);
}

/**
 * The review total, worded from the basket as it is when the line is said, so that a repeat says it
 * again from the bill as it is then:
 * - ready: "Your basket is marked ready for checkout.", the total, then the last sentence: "Say
 *   repeat to hear it again." in words, or "Press 7 to hear it again.";
 * - scanning again after an edit: "Your basket is no longer marked ready.", the total now, then the
 *   last sentence; never the earlier total;
 * - closed: the total alone, as the call is ending;
 * - a view that is not available: "Your basket was marked ready for checkout.", why the total is
 *   unavailable, then the last sentence.
 */
export function reviewTotalWords(view: BasketView, keyed: boolean, inWords = false): string {
  const total = totalNow(view);
  const last = inWords ? REPEAT_WORDS : REPEAT_KEY;
  if (!view.available) {
    return withKey(`Your basket was marked ready for checkout. ${total}`, last, keyed);
  }
  switch (view.state) {
    case 'READY':
      return withKey(`Your basket is marked ready for checkout. ${total}`, last, keyed);
    case 'SCANNING':
      return withKey(`Your basket is no longer marked ready. ${total}`, last, keyed);
    case 'CLOSED':
      return total;
  }
}

/**
 * A ready basket was edited: the earlier review total no longer stands. Said alone only when the
 * line of a request's outcome follows it, which then owes the total (`withTotalNow`).
 */
export const REVIEW_WITHDRAWN =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';

/** A ready basket was edited: the earlier review total no longer stands, then the total now. */
export function reviewWithdrawnWords(view: BasketView): string {
  return `${REVIEW_WITHDRAWN} ${totalNow(view)}`;
}

/**
 * A request's outcome that owes the total and whose own words do not give it: those words, then the
 * total now or why it cannot be given. The words alone when they already say that bill details are
 * unavailable.
 */
export function withTotalNow(outcome: string, view: BasketView): string {
  return outcome.includes(BILL_UNAVAILABLE) ? outcome : `${outcome} ${totalNow(view)}`;
}

/** End from READY: the cashier has finished the review, and the call ends. It is never a payment. */
export const CHECKOUT_COMPLETED =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';

/**
 * The lane ended while a request the cashier approved still waits for the register: "Your request
 * for instant coffee was approved, but the register has not confirmed the change. Please check
 * with the cashier." Without the item when it is not known.
 */
export function unconfirmedAtLaneEndWords(item: SpokenItem | null): string {
  return `Your request${forItem(item)} was approved, but the register has not confirmed the change. Please check with the cashier.`;
}

/** The lane ended: what ended it, that the call ends now, and how the shopper carries on. */
export function laneEndedWords(reason: LaneEndReason): string {
  switch (reason) {
    case 'laneReset':
      return `The cashier reset this checkout, so this call will end now. ${PAIR_AGAIN}`;
    case 'laneCancelled':
      return `The cashier cancelled this checkout, so this call will end now. ${PAIR_AGAIN}`;
    case 'sessionEnded':
      return `The checkout session has ended, so this call will end now. ${PAIR_AGAIN}`;
  }
}
