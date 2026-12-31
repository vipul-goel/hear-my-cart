/*
 * The store's offers for the items on a bill, and whether each is on the bill already. Data only: the
 * words are in `bill.ts` and `open.ts`, and the record of spoken facts reads the same.
 */
import { isPaise, type Paise } from '@hear-my-cart/domain/money';

import type { BasketFacts, ItemKey, LineFacts, StoreItemFacts } from '../../../services/facade.js';

export function sameItem(a: ItemKey, b: ItemKey): boolean {
  return a.sku === b.sku && a.variant === b.variant;
}

/** What the store's list says of an item; null when the list cannot be read or does not have it. */
export function storeFactsOf(view: BasketFacts, item: ItemKey): StoreItemFacts | null {
  return view.store?.find((entry) => sameItem(entry.item, item)) ?? null;
}

/**
 * The store's offer for an item, by the store's list alone: its amount, null for none, and undefined
 * when that is not known. An offer of nothing is none.
 */
export function offerOf(facts: StoreItemFacts | null): Paise | null | undefined {
  if (facts === null) return undefined;
  const { offerPaise } = facts;
  if (offerPaise === null) return null;
  if (!isPaise(offerPaise)) return undefined;
  return offerPaise > 0 ? offerPaise : null;
}

/**
 * The store's offer for a line on the bill:
 * - `unknown`: the store's list cannot tell. It is never taken for none;
 * - `none`: the store has no offer for the item;
 * - `applied`: the line has a discount already. The offer is that discount, not a second one;
 * - `waiting`: it is not on the line yet, and the cashier can apply it;
 * - `blocked`: it is not on the line, and the register would refuse it, as it is more than the price
 *   of one unit.
 */
export type LineOffer =
  | { readonly kind: 'unknown' | 'none' | 'blocked' }
  | { readonly kind: 'applied' | 'waiting'; readonly paise: Paise };

export function offerOn(view: BasketFacts, line: LineFacts): LineOffer {
  const paise = offerOf(storeFactsOf(view, line.item));
  if (paise === undefined) return { kind: 'unknown' };
  if (paise === null) return { kind: 'none' };
  if (line.discountPaise !== 0) return { kind: 'applied', paise };
  return paise > line.unitPricePaise ? { kind: 'blocked' } : { kind: 'waiting', paise };
}
