/**
 * What a request looks like on the register, and what it asks of the bound line.
 *
 * - A card's ID is the request ID for the request's whole life. It shows the item as it was when
 *   the shopper confirmed the request: the quantity, price and version the request is bound to.
 * - The cashier can act only while the request is QUEUED, DELIVERED or DISCUSS. A quantity or
 *   removal card offers the change, Check with shopper and Decline; a price review offers Reviewed,
 *   no change instead of a change (there is no price editor); a discount review offers the change
 *   only when an offer is available, and always Reviewed, no change. Once approved or closed a card
 *   offers nothing.
 * - An offer is available to a discount review only when the card facts name a positive amount and
 *   the bound line carried no discount when the request was made. Anything else counts as no offer,
 *   so neither the card nor an approval can apply one.
 */
import {
  RequestCardSchema,
  type CardAction,
  type RequestCard,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import type { RequestEntry } from './api.js';

const ACTIONABLE_STATUSES: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/** The offer a discount review can apply, in paise; null for any other request or no offer. */
export function availableOffer(entry: RequestEntry): number | null {
  const { request, facts } = entry;
  if (request.kind !== 'discountReview') return null;
  const offer = facts.offerDiscountPaise;
  if (offer === null || !RequestCardSchema.shape.offerDiscountPaise.safeParse(offer).success) {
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
      return ['ApplyRequest', 'Discuss', 'Decline'];
    case 'priceReview':
      return ['CloseReview', 'Discuss', 'Decline'];
    case 'discountReview':
      return availableOffer(entry) === null
        ? ['CloseReview', 'Discuss', 'Decline']
        : ['ApplyRequest', 'CloseReview', 'Discuss', 'Decline'];
    default:
      return [];
  }
}

/** The card for a request as it stands. */
export function cardOf(entry: RequestEntry): RequestCard {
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
    actions: cardActions(entry),
  };
}

/**
 * True when the observed bound line satisfies the request: the requested absolute quantity; zero
 * for a removal; for a discount review with an available offer, a positive quantity carrying
 * exactly that offer. Never true for a price review, or for a discount review without an offer.
 */
export function meetsTarget(entry: RequestEntry, observed: RequestObservedLine): boolean {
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
