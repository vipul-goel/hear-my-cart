/**
 * The words for questions about the bill and for the status of the caller's latest request. This
 * file has the doors and the words of the status; `bill.ts` words one line and the whole bill,
 * `open.ts` the questions about more than one fact, `offers.ts` finds the store's offers, and
 * `words.ts` has the counts, amounts and names.
 *
 * Rules the templates keep:
 * - Every fact comes from the view they are given, and a request status also from the request
 *   record, both read when the words are rendered: a repeat renders them again from the latest
 *   state. Nothing is remembered between calls.
 * - A view that is not available gives words that say the facts are unavailable now and why,
 *   with no amount and no quantity.
 * - Unknown is never zero. No price and no total is spoken unless the store declares its prices
 *   complete. A discount or offer amount, and that no discount is listed, only when it declares its
 *   discounts complete. A line price and the total include the line discounts, so they need
 *   both. Anything else is spoken as unavailable. A sum with a part that cannot be given is not said.
 * - A discount is on the bill; an offer of the store that is not on it yet is told as one, and as not
 *   on the bill. That no discount is listed is said only when there is neither, the discounts are
 *   complete and the store's list could be read, and it is said of the bill, never of the store.
 * - The price of an item that is not on the bill is told as the store's, after that the item is not
 *   on the bill.
 * - Every amount goes through `amountInWords`; every count is said in words.
 * - Unit price and line price are separate answers, each saying what it prices.
 * - A quantity is stated as a fact ("Two packets are on the register"), never as a diagnosis of a
 *   duplicate or a mistake. A change is told from the lines before and after it; a difference
 *   between totals is never told as a saving.
 * - What the total would be is told as "would be", with that the bill has not changed.
 * - That the cashier can be asked for an offer is said only while the call would take that request up:
 *   not while a request of the caller is open, nor when that cannot be told (`mayAsk`).
 * - No answer asks something that a yes could be said to.
 * - A request status reports a quantity or an amount only from an available view. A count that is
 *   not the one a quantity request asked for is never told as its result. No words in any state say
 *   paid or payment.
 * - An item that a request asks to add is told as on the bill only from a line of it there, with that
 *   line's count and price as they are now. A topic for the cashier is never told as a change of the
 *   bill.
 * - The templates are total: they return words for any view, question or request, and never throw.
 *   Every sentence ends with a full stop, by which the record of spoken facts tells them apart.
 */
import {
  isAddition,
  isLineBound,
  isOpenRequestStatus,
  type AddItemRequest,
  type LineId,
  type Request,
} from '@hear-my-cart/contracts';

import type {
  BasketFacts,
  BasketView,
  ItemKey,
  LineFacts,
  OpenQuestion,
  SpokenItem,
} from '../../../services/facade.js';
import type { QueryAnswerText, RequestStatusText } from '../../dialog/types.js';
import {
  addedAgainAnswer,
  answerTo,
  linePriceParts,
  linesOnBill,
  plain,
  targetOf,
  textOf,
  totalSentence,
  unitPriceSentence,
} from './bill.js';
import { sameItem } from './offers.js';
import { openPieces, openUnavailable, sharingTheClose, type OpenPieces } from './open.js';
import {
  QUERY_FALLBACK,
  capitalized,
  countInWords,
  moneyInWords,
  nameOf,
  onRegister,
  unitsOf,
} from './words.js';

export { billWords, lineWords, type ListedWords } from './open.js';

/** The words for one question about the bill, from the view as it is now. */
export const queryAnswer: QueryAnswerText = (view, question, mayAsk = true) => {
  try {
    return answerTo(view, question, mayAsk);
  } catch {
    return QUERY_FALLBACK;
  }
};

/** The words for one open question, and where its list goes on; null when nothing is left. */
export interface OpenAnswer {
  readonly text: string;
  readonly next: number | null;
}

/** True when this latest request of the caller, or none, leaves a new one to be asked for. */
const noneOpen = (request: Request | null): boolean =>
  request === null || !isOpenRequestStatus(request.status);

/** The pieces of the answer to one open question. Never throws, and never gives none. */
function answerPieces(
  view: BasketView,
  question: OpenQuestion,
  request: Request | null,
  from: number,
): OpenPieces {
  const alone = (text: string): OpenPieces => ({ pieces: [plain(text)], next: null });
  try {
    if (question.ask === 'status') return alone(requestStatusAnswer(request, view));
    if (!view.available) return alone(openUnavailable(question.ask, view.reason));
    const answer = openPieces(view, question, from);
    return answer.pieces.length === 0 ? alone(QUERY_FALLBACK) : answer;
  } catch {
    return alone(QUERY_FALLBACK);
  }
}

/**
 * The words for one open question, from the view as it is now, and for the status of a request also
 * from the request. A list gives six entries at once: `next` is where it goes on, for a second call
 * with it as `from`, and null when nothing is left. The words do not ask whether to go on. `mayAsk`
 * is as for `queryAnswer`; left out, it follows from the latest request.
 */
export function openAnswer(
  view: BasketView,
  question: OpenQuestion,
  request: Request | null,
  from = 0,
  mayAsk = noneOpen(request),
): OpenAnswer {
  const { pieces, next } = answerPieces(view, question, request, from);
  return { text: textOf(pieces, mayAsk), next };
}

/**
 * The words for the open questions of one sentence, one entry for each, to be said in one line in
 * this order. Each is as `openAnswer` gives it, but for what is said once: the sentences that close
 * two or more answers about what the total would be, after the last of them (`sharingTheClose`), and
 * an answer in the same words as one before it, whose text is then empty.
 */
export function openAnswersInOneLine(
  view: BasketView,
  questions: readonly OpenQuestion[],
  request: Request | null,
  mayAsk = noneOpen(request),
): readonly OpenAnswer[] {
  const each = questions.map((question) => answerPieces(view, question, request, 0));
  const answers = (view.available ? sharingTheClose(view, each) : each).map(
    ({ pieces, next }): OpenAnswer => ({ text: textOf(pieces, mayAsk), next }),
  );
  return answers.map((answer, at) => {
    const before = answers.slice(0, at).some(({ text }) => text === answer.text);
    return before && answer.next === null ? { text: '', next: null } : answer;
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Request status
 * ------------------------------------------------------------------------------------------ */

/** Ends the status of a verified request when the bill cannot be read. */
export const BILL_UNAVAILABLE = 'Current bill details are unavailable right now.';
/** Said when the status of a request that was sent cannot be told. */
export const STATUS_FALLBACK = 'The status of your request is unavailable right now.';

/** The words of docs/FEATURES.md, section 7.4, for the states that need no fact from the bill. */
const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
/**
 * The receipt in a solo demo, while the simulated cashier has the request. The review follows by
 * itself, so the line asks for nothing and names no key.
 */
const SOLO_RECEIVED = 'The simulated cashier received your request and is checking it.';
/** The receipt in a solo demo once the request is no longer with the simulated cashier. */
export const SOLO_RECEIVED_BEFORE = 'The simulated cashier received your request.';
/** Delivered, when the view cannot say whether the cashier is real or simulated. */
const DELIVERED = 'Your request was delivered.';
const DISCUSS = 'The cashier would like to check the item with you.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';
const CONFIRMED = 'The register confirmed your request.';
const NEW_REQUEST = 'You can make a new request.';
/**
 * A topic asks for no change and may be about no item, so two states have words of their own, the
 * same with a line and without one. They say what the cashier did on the register, and never that
 * somebody came or that anything was given, exchanged or paid.
 */
const TOPIC_DISCUSS = 'The cashier would like to check with you.';
const TOPIC_DONE = 'The cashier marked your request as done.';
/** The same in a solo demo: seen, and nothing more, since there is nobody who could do it. */
const SOLO_TOPIC_SEEN =
  'The simulated cashier has seen your request. In this demo nobody acts on it.';

function forItem(item: SpokenItem | null): string {
  return item === null ? '' : ` for ${nameOf(item)}`;
}

function joined(...sentences: readonly (string | null)[]): string {
  return sentences.filter((sentence): sentence is string => sentence !== null).join(' ');
}

/** The line a request is bound to, as the view shows it now, on the bill or removed. */
function boundLine(view: BasketFacts | null, lineId: LineId): LineFacts | null {
  if (view === null) return null;
  return (
    view.lines.find((line) => line.lineId === lineId) ??
    view.removed.find((line) => line.lineId === lineId) ??
    null
  );
}

/**
 * The item a request is about, as the view names it: that of its line, on the bill or removed, or the
 * item of the store that it asks to add. Null for a topic without an item, and when the view is not
 * available or does not have the item.
 */
export function requestedItem(request: Request, view: BasketView): SpokenItem | null {
  if (!view.available) return null;
  if (isLineBound(request)) return boundLine(view, request.lineId)?.item ?? null;
  if (!isAddition(request)) return null;
  return view.catalog.find((item) => sameItem(item, request)) ?? null;
}

/**
 * The line an item has in this view: the one on the bill, otherwise the one that was taken off last;
 * null when there is none.
 */
export function lineOfItem(view: BasketFacts, item: ItemKey): LineFacts | null {
  const ofItem = (line: LineFacts): boolean => sameItem(line.item, item);
  return linesOnBill(view).find(ofItem) ?? view.removed.findLast(ofItem) ?? null;
}

/**
 * When the bound line was removed and its item scanned again: that it was, and the item's quantity
 * now. Null otherwise. The request stays about the line that was removed, so these words never tie
 * it to the new one.
 */
function scannedAgain(view: BasketFacts | null, lineId: LineId): string | null {
  if (view === null) return null;
  const target = targetOf(view, lineId);
  return target.kind === 'addedAgain' ? addedAgainAnswer(view, target, 'quantity') : null;
}

/**
 * Where the bound line stands now: its quantity, that it is off the bill, or `again`, the words of
 * `scannedAgain`, when there are any.
 */
function lineNow(line: LineFacts | null, again: string | null): string | null {
  if (line === null) return null;
  if (again !== null) return again;
  if (line.quantity === 0) return `${capitalized(nameOf(line.item))} is no longer on the bill.`;
  return onRegister(line.item, line.quantity);
}

/**
 * The offer of a fresh request, while the call is still paired with an open basket. A stale source
 * or a gap does not end the pairing; a closed basket or an ended link does.
 */
function withOffer(sentence: string, view: BasketView): string {
  const paired = view.available ? view.state !== 'CLOSED' : view.reason !== 'notLinked';
  return paired ? `${sentence} ${NEW_REQUEST}` : sentence;
}

/** Delivered. In a solo demo, the receipt. */
function deliveredWords(view: BasketView): string {
  if (view.available) return view.mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN;
  // Only a staffed register's source goes stale; a solo source is always live.
  return view.reason === 'stale' ? ON_SCREEN : DELIVERED;
}

/**
 * "one packet of filter coffee, two hundred sixty rupees": a line with its price as the bill has it
 * now, or with that the price is unavailable. Null when its count cannot be said.
 */
function unitsWithPrice(view: BasketFacts, line: LineFacts): string | null {
  const units = unitsOf(line.item, line.quantity);
  if (units === null) return null;
  const price = linePriceParts(view, line);
  const cost = price === null ? 'price unavailable' : `${price.amount}${price.after}`;
  return `${units} of ${nameOf(line.item)}, ${cost}`;
}

/** What the bill shows of this line now, whatever came of a request; null when that cannot be said. */
function billShows(view: BasketFacts, line: LineFacts): string | null {
  if (line.quantity === 0) return lineNow(line, null);
  const shown = unitsWithPrice(view, line);
  return shown === null ? null : `Your bill shows ${shown}.`;
}

/**
 * Verified, for an addition: the line that the register showed of the item, as it is now. It follows
 * the rules of `verifiedWords`, and names the item and its price, as the shopper heard of no line of
 * that item when they asked for it. A scan by the cashier's own hand gives the same with "already",
 * and the total too: the item is new to the bill, so the outcome tells all that came with it.
 */
function addedWords(
  request: AddItemRequest,
  view: BasketFacts,
  line: LineFacts,
  again: string | null,
): string {
  const total = totalSentence(view);
  if (again !== null) return joined(again, total);
  if (line.quantity !== request.quantity) {
    const now = billShows(view, line);
    return now === null ? CONFIRMED : joined(CONFIRMED, now, total);
  }
  const shown = unitsWithPrice(view, line);
  if (shown === null) return CONFIRMED;
  const since = request.origin === 'MANUAL' ? 'already' : 'now';
  return joined(`Your bill ${since} shows ${shown}.`, total);
}

/**
 * An addition that was closed because the bill showed another number of the item than it asked for,
 * or showed none of it any more: that it was closed, and what the bill shows of the item now. Nobody
 * declined it and no write of the register failed, so the words say neither.
 */
function additionClosedWords(
  request: AddItemRequest,
  view: BasketFacts | null,
  item: SpokenItem | null,
): string {
  const asked = item === null ? null : unitsOf(item, request.quantity);
  if (view === null || item === null || asked === null) return 'Your request was closed.';
  const line = lineOfItem(view, item);
  return joined(
    `Your request for ${asked} of ${nameOf(item)} was closed.`,
    line === null ? null : billShows(view, line),
  );
}

/**
 * Verified: what the bill shows of the change, with the current total when the cashier approved it,
 * and for an addition also when the cashier scanned the item by hand (`addedWords`). A line whose count is no longer the one a quantity request asked for is not told as what came of
 * the request: that the register confirmed it is one sentence, and the line as it stands another.
 */
function verifiedWords(
  request: Request,
  view: BasketFacts | null,
  line: LineFacts | null,
  again: string | null,
): string {
  if (view === null) return `${CONFIRMED} ${BILL_UNAVAILABLE}`;
  if (line === null) return CONFIRMED;
  const manual = request.origin === 'MANUAL';
  const name = nameOf(line.item);
  switch (request.kind) {
    case 'setQuantity':
    case 'remove': {
      if (again !== null) return manual ? again : joined(again, totalSentence(view));
      if (request.kind === 'setQuantity' && line.quantity !== request.proposedQuantity) {
        const now = lineNow(line, null);
        if (now === null) return CONFIRMED;
        return joined(CONFIRMED, now, manual ? null : totalSentence(view));
      }
      if (line.quantity === 0) {
        return manual
          ? `${capitalized(name)} was already removed from your bill.`
          : joined(`${capitalized(name)} is no longer on your bill.`, totalSentence(view));
      }
      if (manual) {
        const count = countInWords(line.quantity);
        return count === null ? CONFIRMED : `Your bill already shows ${count}.`;
      }
      const units = unitsOf(line.item, line.quantity);
      return units === null
        ? CONFIRMED
        : joined(`Your bill now shows ${units}.`, totalSentence(view));
    }
    case 'discountReview': {
      if (line.quantity === 0 || !view.discountsComplete || line.discountPaise === 0) {
        return CONFIRMED;
      }
      const amount = moneyInWords(line.discountPaise);
      if (amount === null) return CONFIRMED;
      return manual
        ? `Your bill already shows a discount of ${amount} on ${name}.`
        : joined(`Your bill now shows a discount of ${amount} on ${name}.`, totalSentence(view));
    }
    case 'addItem':
      return addedWords(request, view, line, again);
    default:
      return CONFIRMED;
  }
}

/**
 * That the cashier reviewed the discount of the request's line. The offer is named only when the
 * store's catalog is known to have one for the item, also while it is already on the line and once
 * the line is off the bill. Otherwise the words are about the request, and claim no offer.
 */
function discountReviewed(line: LineFacts | null): string {
  if (line === null) return 'The cashier reviewed the offer.';
  return line.hasOffer
    ? `The cashier reviewed the ${nameOf(line.item)} offer.`
    : `The cashier reviewed your discount request${forItem(line.item)}.`;
}

function reviewedWords(
  request: Request,
  view: BasketFacts | null,
  line: LineFacts | null,
  again: string | null,
): string {
  const name = line === null ? null : nameOf(line.item);
  switch (request.kind) {
    case 'discountReview': {
      const reviewed = discountReviewed(line);
      // "No discount was added" is said only when the bill shows the line's discount unchanged
      // since the shopper confirmed the request (`request.expected.discountPaise`). A discount
      // that changed since then is told as the bill shows it now: its amount, or none.
      if (view === null || line === null || name === null || !view.discountsComplete) {
        return `${reviewed} No change was made.`;
      }
      // The quantity alone: the discount on a line scanned since could pass for one reviewed here.
      if (again !== null) return `${reviewed} ${again}`;
      if (line.quantity === 0) return `${reviewed} ${capitalized(name)} is no longer on the bill.`;
      const amount = moneyInWords(line.discountPaise);
      if (amount === null) return `${reviewed} No change was made.`;
      if (line.discountPaise === request.expected.discountPaise) {
        return `${reviewed} No discount was added.`;
      }
      return line.discountPaise === 0
        ? `${reviewed} The bill shows no discount on ${name}.`
        : `${reviewed} The bill shows a discount of ${amount} on ${name}.`;
    }
    case 'priceReview': {
      const reviewed =
        name === null
          ? 'The cashier reviewed the price and made no change.'
          : `The cashier reviewed the price of ${name} and made no change.`;
      const price =
        view === null || line === null || line.quantity === 0
          ? null
          : unitPriceSentence(view, line);
      return joined(reviewed, price);
    }
    case 'topic':
      return view?.mode === 'solo' ? SOLO_TOPIC_SEEN : TOPIC_DONE;
    default:
      return 'The cashier reviewed your request and made no change.';
  }
}

function expiredWords(request: Request, item: SpokenItem | null): string {
  const yours = `Your request${forItem(item)}`;
  switch (request.expiredReason) {
    case 'timeout':
      return `${yours} expired before the cashier acted on it.`;
    case 'laneReset':
      return `${yours} was cancelled, because the checkout was reset.`;
    case 'laneCancelled':
      return `${yours} was cancelled, because the checkout was cancelled.`;
    case 'callEnded':
      return `${yours} was cancelled, because the call ended.`;
    default:
      return `${yours} expired.`;
  }
}

/** The register made no line of the item. Nothing of the offers, which no addition is about. */
function notAddedWords({ failedReason }: AddItemRequest, item: SpokenItem | null): string {
  const notAdded = `The register could not add ${item === null ? 'the item' : nameOf(item)}`;
  switch (failedReason) {
    case 'basketClosed':
      return `${notAdded}, because the checkout is closed.`;
    case 'quantityOutOfRange':
      return `${notAdded}, because the quantity was out of range.`;
    default:
      return `${notAdded}.`;
  }
}

function failedWords(request: Request, item: SpokenItem | null): string {
  if (isAddition(request)) return notAddedWords(request, item);
  const to = item === null ? '' : ` to ${nameOf(item)}`;
  switch (request.failedReason) {
    case 'basketClosed':
      return `The register could not make the change${to}, because the checkout is closed.`;
    case 'quantityOutOfRange':
      return `The register could not make the change${to}, because the quantity was out of range.`;
    case 'offerNotApplicable':
      return `The offer could not be applied${to}.`;
    case 'registerRejected':
      return `The register rejected the change${to}.`;
    default:
      return `The register could not make the change${to}.`;
  }
}

/**
 * The line that the status of a request is about: the one it is bound to, or for an addition the one
 * that the register showed of its item as it closed. Null for a topic alone, and for an addition
 * before that.
 */
function lineAbout(request: Request): LineId | null {
  if (isLineBound(request)) return request.lineId;
  return isAddition(request) ? (request.observed?.activeLine?.lineId ?? null) : null;
}

/** The cashier wants to check something first. An item that is not on the bill yet is named. */
function discussWords(request: Request, item: SpokenItem | null): string {
  if (request.kind === 'topic') return TOPIC_DISCUSS;
  return isAddition(request) && item !== null
    ? `The cashier would like to check your request${forItem(item)} with you.`
    : DISCUSS;
}

function statusWords(request: Request | null, view: BasketView): string {
  if (request === null) return 'You have not sent a request on this call.';
  const facts = view.available ? view : null;
  const lineId = lineAbout(request);
  const line = lineId === null ? null : boundLine(facts, lineId);
  const item = requestedItem(request, view);
  const again = lineId === null ? null : scannedAgain(facts, lineId);
  switch (request.status) {
    case 'QUEUED':
      return SENDING;
    case 'DELIVERED':
      return deliveredWords(view);
    case 'DISCUSS':
      return discussWords(request, item);
    case 'APPROVED_PENDING':
      return APPROVED_WAITING;
    case 'UNCERTAIN':
      return UNCERTAIN;
    case 'VERIFIED':
      return verifiedWords(request, facts, line, again);
    case 'REVIEWED_NO_CHANGE':
      return reviewedWords(request, facts, line, again);
    case 'DECLINED':
      return joined(`The cashier declined your request${forItem(item)}.`, lineNow(line, again));
    case 'WITHDRAWN':
      return joined(`You withdrew your request${forItem(item)}.`, lineNow(line, again));
    case 'STALE':
      return withOffer(
        isAddition(request)
          ? additionClosedWords(request, facts, item)
          : `Your request${forItem(item)} was closed, because the item changed on the bill.`,
        view,
      );
    case 'EXPIRED':
      return withOffer(expiredWords(request, item), view);
    case 'FAILED':
      return withOffer(failedWords(request, item), view);
    default:
      return STATUS_FALLBACK;
  }
}

/**
 * The words for the status of the caller's latest request, or that there is none. None names a key.
 */
export const requestStatusAnswer: RequestStatusText = (request, view) => {
  try {
    return statusWords(request, view);
  } catch {
    return STATUS_FALLBACK;
  }
};
