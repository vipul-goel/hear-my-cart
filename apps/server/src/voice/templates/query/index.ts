/**
 * The words for questions about the bill and for the status of the caller's latest request.
 *
 * Rules the templates keep:
 * - Every fact comes from the view they are given, and a request status also from the request
 *   record, both read when the words are rendered: a repeat renders them again from the latest
 *   state. Nothing is remembered between calls.
 * - A view that is not available gives words that say the facts are unavailable now and why,
 *   with no amount and no quantity.
 * - Unknown is never zero. No price and no total is spoken unless the store declares its prices
 *   complete. A discount amount, and "No item discount is listed", only when it declares its
 *   discounts complete. A line price and the total include the line discounts, so they need
 *   both. Anything else is spoken as unavailable.
 * - Every amount goes through `amountInWords`; every count is said in words.
 * - Unit price and line price are separate answers, each saying what it prices.
 * - A quantity is stated as a fact ("Two packets are on the register"), never as a diagnosis of a
 *   duplicate or a mistake. A change is told from the lines before and after it; a difference
 *   between totals is never told as a saving.
 * - A request status reports a quantity or an amount only from an available view. A count that is
 *   not the one a quantity request asked for is never told as its result. No words in any state say
 *   paid or payment.
 * - Both templates are total: they return words for any view, question or request, and never
 *   throw.
 */
import type { LineId, Request } from '@hear-my-cart/contracts';
import { isPaise } from '@hear-my-cart/domain/money';

import {
  MAX_LATEST_CHANGES,
  type BasketFacts,
  type BasketView,
  type FactsUnavailableReason,
  type LineChangeFacts,
  type LineFacts,
  type Question,
  type SpokenItem,
} from '../../../services/facade.js';
import type { QueryAnswerText, RequestStatusText } from '../../dialog/types.js';
import { amountInWords } from '../amount.js';

type Field = Question['field'];

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

const ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

const TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
] as const;

const LAKH = 100_000;
const CRORE = 10_000_000;

/** A line quantity, 0 to 99, in words; null for anything else. */
function countInWords(count: number): string | null {
  if (!Number.isInteger(count) || count < 0 || count > 99) return null;
  if (count < 20) return ONES[count] ?? null;
  const tens = TENS[Math.floor(count / 10)] ?? '';
  const ones = count % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] ?? ''}`;
}

/** An amount of paise in words; null when the value is not an amount, so it is never guessed. */
function moneyInWords(paise: number): string | null {
  return isPaise(paise) ? amountInWords(paise) : null;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The item's spoken name, as it stands inside a sentence. */
function nameOf(item: SpokenItem): string {
  const spoken = item.spokenName.trim();
  return spoken === '' ? 'this item' : spoken;
}

/** "two packets", "one bag"; null when the count is not a line quantity. */
function unitsOf(item: SpokenItem, count: number): string | null {
  const words = countInWords(count);
  if (words === null) return null;
  return `${words} ${count === 1 ? item.unit : item.unitPlural}`;
}

/** "Two packets are on the register." Null when the count is not a line quantity. */
function onRegister(item: SpokenItem, count: number): string | null {
  const units = unitsOf(item, count);
  if (units === null) return null;
  return `${capitalized(units)} ${count === 1 ? 'is' : 'are'} on the register.`;
}

/** True when the leading word of a whole number, said in words, starts with a vowel sound. */
function numberTakesAn(value: number): boolean {
  const underHundred = (part: number): boolean =>
    part === 8 || part === 11 || part === 18 || (part >= 80 && part <= 89);
  if (value >= CRORE) return numberTakesAn(Math.floor(value / CRORE));
  if (value >= LAKH) return underHundred(Math.floor(value / LAKH));
  if (value >= 1000) return underHundred(Math.floor(value / 1000));
  if (value >= 100) return Math.floor(value / 100) === 8;
  return underHundred(value);
}

/** "a" or "an" before a size label: "a 5 kg bag", "an 8 kg bag". */
function articleFor(phrase: string): 'a' | 'an' {
  const digits = /^\d+/.exec(phrase);
  if (digits !== null) return numberTakesAn(Number(digits[0])) ? 'an' : 'a';
  if (/^(?:one\b|uni|use|usu|eu)/i.test(phrase)) return 'a';
  return /^[aeiou]/i.test(phrase) ? 'an' : 'a';
}

/** The item's size from the catalog, with its unit: "a 5 kg bag". */
function sizeOf(item: SpokenItem): string {
  const size = item.size.trim();
  return size === '' ? `a ${item.unit}` : `${articleFor(size)} ${size} ${item.unit}`;
}

/* ------------------------------------------------------------------------------------------ *
 * Unavailable facts
 * ------------------------------------------------------------------------------------------ */

const PRICES_INCOMPLETE = 'the price information is incomplete';
const DISCOUNTS_INCOMPLETE = 'the discount information is incomplete';
/** Ends the status of a verified request when the bill cannot be read. */
export const BILL_UNAVAILABLE = 'Current bill details are unavailable right now.';
const QUERY_FALLBACK = 'I cannot answer that right now.';
const STATUS_FALLBACK = 'The status of your request is unavailable right now.';

/** What a question asks about, as the subject of a sentence. */
function subjectOf(field: Field): { readonly text: string; readonly verb: 'is' | 'are' } {
  switch (field) {
    case 'quantity':
      return { text: 'The quantity', verb: 'is' };
    case 'size':
      return { text: 'The size', verb: 'is' };
    case 'unitPrice':
      return { text: 'The unit price', verb: 'is' };
    case 'linePrice':
      return { text: 'The line price', verb: 'is' };
    case 'total':
      return { text: 'The total', verb: 'is' };
    case 'discount':
      return { text: 'Discount information', verb: 'is' };
    case 'repeats':
      return { text: 'Item quantities', verb: 'are' };
    case 'changes':
      return { text: 'The latest changes', verb: 'are' };
    default:
      return { text: 'Bill details', verb: 'are' };
  }
}

function becauseOf(reason: FactsUnavailableReason): string {
  switch (reason) {
    case 'notLinked':
      return 'this call is not connected to a bill';
    case 'stale':
      return 'the register has stopped sending updates';
    case 'gap':
      return 'some updates from the register were missed';
    default:
      return 'the bill cannot be checked';
  }
}

function unavailableAnswer(field: Field, reason: FactsUnavailableReason): string {
  const subject = subjectOf(field);
  return `${subject.text} ${subject.verb} unavailable right now, because ${becauseOf(reason)}.`;
}

/* ------------------------------------------------------------------------------------------ *
 * One line
 * ------------------------------------------------------------------------------------------ */

type LineTarget =
  | { readonly kind: 'onBill'; readonly line: LineFacts }
  /** The line was removed and its item scanned again: `line` is the item's line on the bill. */
  | { readonly kind: 'addedAgain'; readonly removed: LineFacts; readonly line: LineFacts }
  | { readonly kind: 'removed'; readonly line: LineFacts }
  | { readonly kind: 'unknown' };

function sameItem(a: SpokenItem, b: SpokenItem): boolean {
  return a.sku === b.sku && a.variant === b.variant;
}

/** Where the line asked about stands in the view now. */
function targetOf(view: BasketFacts, lineId: LineId): LineTarget {
  const listed = view.lines.find((line) => line.lineId === lineId);
  if (listed !== undefined && listed.quantity > 0) return { kind: 'onBill', line: listed };
  const removed = listed ?? view.removed.find((line) => line.lineId === lineId);
  if (removed === undefined) return { kind: 'unknown' };
  const again = view.lines.find(
    (line) =>
      line.quantity > 0 && line.lineId !== removed.lineId && sameItem(line.item, removed.item),
  );
  return again === undefined
    ? { kind: 'removed', line: removed }
    : { kind: 'addedAgain', removed, line: again };
}

/**
 * "Instant coffee. Two packets are on the register." Without the name when the sentence before
 * has just said it.
 */
function quantityAnswer(line: LineFacts, named = true): string {
  const name = nameOf(line.item);
  const sentence = onRegister(line.item, line.quantity);
  if (sentence === null) return `The quantity of ${name} is unavailable right now.`;
  return named ? `${capitalized(name)}. ${sentence}` : sentence;
}

function sizeAnswer(line: LineFacts): string {
  return `${capitalized(nameOf(line.item))} comes in ${sizeOf(line.item)}.`;
}

/** The price of one unit, saying so; null when it cannot be given. */
function unitPriceSentence(view: BasketFacts, line: LineFacts): string | null {
  if (!view.pricesComplete) return null;
  const amount = moneyInWords(line.unitPricePaise);
  if (amount === null) return null;
  return `The unit price of ${nameOf(line.item)} is ${amount}, for one ${line.item.unit}.`;
}

function unitPriceAnswer(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  if (!view.pricesComplete) {
    return `The unit price of ${name} is unavailable, because ${PRICES_INCOMPLETE}.`;
  }
  return unitPriceSentence(view, line) ?? `The unit price of ${name} is unavailable right now.`;
}

function linePriceAnswer(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  if (!view.pricesComplete) {
    return `The line price of ${name} is unavailable, because ${PRICES_INCOMPLETE}.`;
  }
  if (!view.discountsComplete) {
    return `The line price of ${name} is unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  }
  const amount = moneyInWords(line.linePricePaise);
  const units = unitsOf(line.item, line.quantity);
  const discount = line.discountPaise === 0 ? '' : moneyInWords(line.discountPaise);
  if (amount === null || units === null || discount === null) {
    return `The line price of ${name} is unavailable right now.`;
  }
  const after = discount === '' ? '' : `, after a discount of ${discount}`;
  return `The line price of ${name} is ${amount}, for ${units}${after}.`;
}

/** "Rice has a discount of forty rupees."; null when the amount is not an amount. */
function discountSentence(line: LineFacts): string | null {
  const amount = moneyInWords(line.discountPaise);
  if (amount === null) return null;
  return `${capitalized(nameOf(line.item))} has a discount of ${amount}.`;
}

function lineDiscountAnswer(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  if (!view.discountsComplete) {
    return `The discount on ${name} is unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  }
  if (line.discountPaise === 0) return `No item discount is listed for ${name}.`;
  return discountSentence(line) ?? `Discount information for ${name} is unavailable right now.`;
}

/** The answer about one line on the bill. */
function lineAnswer(view: BasketFacts, line: LineFacts, field: Field, named = true): string {
  switch (field) {
    case 'quantity':
      return quantityAnswer(line, named);
    case 'size':
      return sizeAnswer(line);
    case 'unitPrice':
      return unitPriceAnswer(view, line);
    case 'linePrice':
      return linePriceAnswer(view, line);
    case 'discount':
      return lineDiscountAnswer(view, line);
    default:
      return QUERY_FALLBACK;
  }
}

/** "Instant coffee was removed and added again.", then the answer about the item's line now. */
function addedAgainAnswer(
  view: BasketFacts,
  target: Extract<LineTarget, { kind: 'addedAgain' }>,
  field: Field,
): string {
  const removed = `${capitalized(nameOf(target.removed.item))} was removed and added again.`;
  return `${removed} ${lineAnswer(view, target.line, field, false)}`;
}

function aboutLine(view: BasketFacts, lineId: LineId, field: Field): string {
  const target = targetOf(view, lineId);
  switch (target.kind) {
    case 'onBill':
      return lineAnswer(view, target.line, field);
    case 'addedAgain':
      return addedAgainAnswer(view, target, field);
    case 'removed':
      return `${capitalized(nameOf(target.line.item))} is no longer on the bill.`;
    case 'unknown':
      return 'The item you asked about is not on the bill.';
  }
}

/* ------------------------------------------------------------------------------------------ *
 * The whole bill
 * ------------------------------------------------------------------------------------------ */

/** "Your current total is …"; null when the total cannot be given. */
function totalSentence(view: BasketFacts): string | null {
  if (!view.pricesComplete || !view.discountsComplete) return null;
  const amount = moneyInWords(view.totalPaise);
  return amount === null ? null : `Your current total is ${amount}.`;
}

function totalAnswer(view: BasketFacts): string {
  if (!view.pricesComplete) return `The total is unavailable, because ${PRICES_INCOMPLETE}.`;
  if (!view.discountsComplete) {
    return `The total is unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  }
  const total = totalSentence(view);
  if (total === null) return 'The total is unavailable right now.';
  return view.lines.length === 0 ? `No items are on the bill. ${total}` : total;
}

function repeatsAnswer(view: BasketFacts): string {
  if (view.lines.length === 0) return 'No items are on the bill.';
  if (view.lines.some((line) => countInWords(line.quantity) === null)) {
    return 'Item quantities are unavailable right now.';
  }
  const repeated = view.lines.filter((line) => line.quantity > 1);
  if (repeated.length === 0) return 'Every item on the bill has a quantity of one.';
  return repeated.map((line) => quantityAnswer(line)).join(' ');
}

function discountsAnswer(view: BasketFacts): string {
  if (!view.discountsComplete) return `Discounts are unavailable, because ${DISCOUNTS_INCOMPLETE}.`;
  const sentences: string[] = [];
  for (const line of view.lines) {
    if (line.discountPaise === 0) continue;
    const sentence = discountSentence(line);
    if (sentence === null) return 'Discount information is unavailable right now.';
    sentences.push(sentence);
  }
  return sentences.length === 0 ? 'No item discount is listed.' : sentences.join(' ');
}

/** What a discount change left on the line; null when discounts cannot be spoken. */
function discountNow(view: BasketFacts, line: LineFacts): string | null {
  if (!view.discountsComplete) return null;
  const name = capitalized(nameOf(line.item));
  if (line.discountPaise === 0) return `${name} no longer has a discount.`;
  const amount = moneyInWords(line.discountPaise);
  return amount === null ? null : `${name} now has a discount of ${amount}.`;
}

/** One register write, told from the line before and after it. */
function changeSentence(view: BasketFacts, change: LineChangeFacts): string {
  const { before, after } = change;
  const name = nameOf(after.item);
  const updated = `${capitalized(name)} was updated.`;
  if (before === null) {
    // A line added and removed again while updates were missed is listed once, by its net change.
    if (after.quantity === 0)
      return `${capitalized(name)} was added and then removed from the bill.`;
    const units = unitsOf(after.item, after.quantity);
    if (units === null) return `${capitalized(name)} was added.`;
    return `${capitalized(units)} of ${name} ${after.quantity === 1 ? 'was' : 'were'} added.`;
  }
  if (after.quantity === 0 && before.quantity !== 0) {
    return `${capitalized(name)} was removed from the bill.`;
  }
  const discountChanged = before.discountPaise !== after.discountPaise;
  if (before.quantity !== after.quantity) {
    const from = unitsOf(after.item, before.quantity);
    const to = unitsOf(after.item, after.quantity);
    const sentence =
      from === null || to === null
        ? updated
        : `${capitalized(name)} changed from ${from} to ${to}.`;
    const discount = discountChanged ? discountNow(view, after) : null;
    return discount === null ? sentence : `${sentence} ${discount}`;
  }
  if (discountChanged) return discountNow(view, after) ?? updated;
  return updated;
}

function changesAnswer(view: BasketFacts): string {
  const latest = view.changes.slice(-MAX_LATEST_CHANGES);
  if (latest.length === 0) return 'No item on the bill has changed since you connected.';
  const intro =
    latest.length === 1
      ? 'Here is the latest change.'
      : 'Here are the latest changes, oldest first.';
  return [intro, ...latest.map((change) => changeSentence(view, change))].join(' ');
}

function answer(view: BasketView, question: Question): string {
  const { field, lineId } = question;
  if (!view.available) return unavailableAnswer(field, view.reason);
  switch (field) {
    case 'total':
      return totalAnswer(view);
    case 'repeats':
      return repeatsAnswer(view);
    case 'changes':
      return changesAnswer(view);
    case 'discount':
      return lineId === undefined ? discountsAnswer(view) : aboutLine(view, lineId, field);
    case 'quantity':
    case 'size':
    case 'unitPrice':
    case 'linePrice':
      return lineId === undefined
        ? 'Please say which item you mean.'
        : aboutLine(view, lineId, field);
    default:
      return QUERY_FALLBACK;
  }
}

/** The words for one question about the bill, from the view as it is now. */
export const queryAnswer: QueryAnswerText = (view, question) => {
  try {
    return answer(view, question);
  } catch {
    return QUERY_FALLBACK;
  }
};

/* ------------------------------------------------------------------------------------------ *
 * Request status
 * ------------------------------------------------------------------------------------------ */

/** The words of docs/FEATURES.md, section 7.4, for the states that need no fact from the bill. */
const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
/**
 * The sentence that names 9 in a solo demo, for a request the simulated cashier has received. It ends
 * the receipt, and the draft dialog's line that a request the caller kept is still open
 * (`withdrawalEndedText`).
 */
export const REVIEW_KEY = 'Press 9 to have them review it.';
/** The receipt in a solo demo: its fact, then the sentence that names 9. */
const SOLO_RECEIVED_FACT = 'The simulated cashier received your request.';
const SOLO_RECEIVED = `${SOLO_RECEIVED_FACT} ${REVIEW_KEY}`;
/** Delivered, when the view cannot say whether the cashier is real or simulated. */
const DELIVERED = 'Your request was delivered.';
const DISCUSS = 'The cashier would like to check the item with you.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';
const CONFIRMED = 'The register confirmed your request.';
const NEW_REQUEST = 'You can make a new request.';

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

/**
 * Delivered. In a solo demo, the receipt: without "Press 9 to have them review it." when
 * `reviewKey` is false.
 */
function deliveredWords(view: BasketView, reviewKey: boolean): string {
  if (view.available) {
    if (view.mode !== 'solo') return ON_SCREEN;
    return reviewKey ? SOLO_RECEIVED : SOLO_RECEIVED_FACT;
  }
  // Only a staffed register's source goes stale; a solo source is always live.
  return view.reason === 'stale' ? ON_SCREEN : DELIVERED;
}

/**
 * Verified: what the bill shows of the change, with the current total when the cashier approved it.
 * A line whose count is no longer the one a quantity request asked for is not told as what came of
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

function failedWords(request: Request, item: SpokenItem | null): string {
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

function statusWords(request: Request | null, view: BasketView, reviewKey: boolean): string {
  if (request === null) return 'You have not sent a request on this call.';
  const facts = view.available ? view : null;
  const line = boundLine(facts, request.lineId);
  const item = line === null ? null : line.item;
  const again = scannedAgain(facts, request.lineId);
  switch (request.status) {
    case 'QUEUED':
      return SENDING;
    case 'DELIVERED':
      return deliveredWords(view, reviewKey);
    case 'DISCUSS':
      return DISCUSS;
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
        `Your request${forItem(item)} was closed, because the item changed on the bill.`,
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
 * The words for the status of the caller's latest request, or that there is none. With `reviewKey`
 * false, the receipt in a solo demo is said without "Press 9 to have them review it.": for the
 * status that 6 gives, which the offer to withdraw follows, and for a line sent once the call has
 * left the place its key sentence was queued for. No other status names a key, and each is the same
 * either way.
 */
export const requestStatusAnswer = ((
  request: Request | null,
  view: BasketView,
  reviewKey = true,
): string => {
  try {
    return statusWords(request, view, reviewKey);
  } catch {
    return STATUS_FALLBACK;
  }
}) satisfies RequestStatusText;
