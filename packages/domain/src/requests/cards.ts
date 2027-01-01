/**
 * What a request looks like on the register, and what it asks of the bill.
 *
 * - A card's ID is the request ID for the request's whole life. A card bound to a line shows the
 *   item as it was when the shopper confirmed the request: the quantity, price and version the
 *   request is bound to.
 * - The cashier can act only while the request is QUEUED, DELIVERED or DISCUSS. A quantity or
 *   removal card offers the change, Check with shopper and Decline; a price review offers Reviewed,
 *   no change instead of a change (there is no price editor); a discount review offers the change
 *   only when an offer is available, and always Reviewed, no change. Once approved or closed a card
 *   offers nothing.
 * - An offer is available to a discount review only when the card facts name a positive amount and
 *   the bound line carried no discount when the request was made. Anything else counts as no offer,
 *   so neither the card nor an approval can apply one.
 * - The card of an addition shows the item's name and size, the catalog's unit price and how many
 *   to add. It names no line and no existing quantity: the item has no active line. It offers the
 *   addition, Check with shopper and Decline.
 * - The card of a topic shows the topic, and the item's name, size and line only when the topic is
 *   about a line of the bill. It shows no price and no quantity, and offers no change: its
 *   controls are the close of a review, which marks the topic as done, Check with shopper and
 *   Decline.
 */
import {
  LineRequestCardSchema,
  type AddItemCard,
  type CardAction,
  type LineRequestCard,
  type LineTopicCard,
  type PlainTopicCard,
  type RequestCard,
  type RequestObservedItem,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import type {
  AddItemEntry,
  LineRequestEntry,
  LineTopicEntry,
  PlainTopicEntry,
  RequestEntry,
} from './api.js';
import { isAddItemEntry, isLineRequestEntry, isLineTopicEntry } from './entries.js';

const ACTIONABLE_STATUSES: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/** The offer a discount review can apply, in paise; null for any other request or no offer. */
export function availableOffer(entry: RequestEntry): number | null {
  if (!isLineRequestEntry(entry)) return null;
  const { request, facts } = entry;
  if (request.kind !== 'discountReview') return null;
  const offer = facts.offerDiscountPaise;
  if (offer === null || !LineRequestCardSchema.shape.offerDiscountPaise.safeParse(offer).success) {
    return null;
  }
  return request.expected.discountPaise === 0 ? offer : null;
}

/** The controls the card offers the cashier now. */
export function cardActions(entry: RequestEntry): CardAction[] {
  if (!ACTIONABLE_STATUSES.has(entry.request.status)) return [];
  switch (entry.request.kind) {
    case 'setQuantity':
    case 'remove':
    case 'addItem':
      return ['ApplyRequest', 'Discuss', 'Decline'];
    case 'priceReview':
    case 'topic':
      return ['CloseReview', 'Discuss', 'Decline'];
    case 'discountReview':
      return availableOffer(entry) === null
        ? ['CloseReview', 'Discuss', 'Decline']
        : ['ApplyRequest', 'CloseReview', 'Discuss', 'Decline'];
    default:
      return [];
  }
}

/** The card for a request as it stands: the member of the card union that fits the entry. */
export function cardOf(entry: LineRequestEntry): LineRequestCard;
export function cardOf(entry: AddItemEntry): AddItemCard;
export function cardOf(entry: LineTopicEntry): LineTopicCard;
export function cardOf(entry: PlainTopicEntry): PlainTopicCard;
export function cardOf(entry: RequestEntry): RequestCard;
export function cardOf(entry: RequestEntry): RequestCard {
  const actions = cardActions(entry);
  if (isLineRequestEntry(entry)) {
    const { request, line, facts } = entry;
    return {
      requestId: request.requestId,
      generation: request.generation,
      requestVersion: request.version,
      kind: request.kind,
      itemName: facts.itemName,
      size: line.size,
      unitPricePaise: request.expected.unitPricePaise,
      existingQuantity: request.expected.quantity,
      requestedQuantity: request.proposedQuantity,
      offerDiscountPaise: availableOffer(entry),
      lineId: request.lineId,
      expectedLineVersion: request.expected.lineVersion,
      status: request.status,
      origin: request.origin,
      expiredReason: request.expiredReason,
      failedReason: request.failedReason,
      actions,
    };
  }
  if (isAddItemEntry(entry)) {
    const { request, facts } = entry;
    return {
      requestId: request.requestId,
      generation: request.generation,
      requestVersion: request.version,
      kind: request.kind,
      itemName: facts.itemName,
      size: facts.size,
      unitPricePaise: facts.unitPricePaise,
      requestedQuantity: request.quantity,
      status: request.status,
      origin: request.origin,
      expiredReason: request.expiredReason,
      failedReason: request.failedReason,
      actions,
    };
  }
  if (isLineTopicEntry(entry)) {
    const { request, line, facts } = entry;
    return {
      requestId: request.requestId,
      generation: request.generation,
      requestVersion: request.version,
      kind: request.kind,
      topic: request.topic,
      itemName: facts.itemName,
      size: line.size,
      lineId: request.lineId,
      status: request.status,
      origin: request.origin,
      expiredReason: request.expiredReason,
      failedReason: request.failedReason,
      actions,
    };
  }
  const { request } = entry;
  return {
    requestId: request.requestId,
    generation: request.generation,
    requestVersion: request.version,
    kind: request.kind,
    topic: request.topic,
    status: request.status,
    origin: request.origin,
    expiredReason: request.expiredReason,
    failedReason: request.failedReason,
    actions,
  };
}

/**
 * True when the observed bound line satisfies the request: the requested absolute quantity; zero
 * for a removal; for a discount review with an available offer, a positive quantity carrying
 * exactly that offer. Never true for a price review, or for a discount review without an offer.
 * Never true for a topic, which asks nothing of the bill, nor for an addition, which is settled
 * by its item's active line (`meetsAddedItem`), never by one observed line.
 */
export function meetsTarget(entry: RequestEntry, observed: RequestObservedLine): boolean {
  if (!isLineRequestEntry(entry)) return false;
  const { request } = entry;
  switch (request.kind) {
    case 'setQuantity':
      return request.proposedQuantity !== null && observed.quantity === request.proposedQuantity;
    case 'remove':
      return observed.quantity === 0;
    case 'discountReview': {
      const offer = availableOffer(entry);
      return offer !== null && observed.quantity > 0 && observed.discountPaise === offer;
    }
    case 'priceReview':
      return false;
    default:
      return false;
  }
}

/**
 * True when a snapshot later than the revision the addition was sent at shows an active line of
 * its item with exactly the quantity asked for. An older snapshot proves nothing: it can show a
 * line from before a removal.
 */
export function meetsAddedItem(entry: AddItemEntry, observed: RequestObservedItem): boolean {
  const { request } = entry;
  return (
    observed.revision > request.sentAtRevision &&
    observed.activeLine !== null &&
    observed.activeLine.quantity === request.quantity
  );
}
