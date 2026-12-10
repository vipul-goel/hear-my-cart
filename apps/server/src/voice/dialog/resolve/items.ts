import type { BasketFacts, LineFacts, SpokenItem } from '../../../services/facade.js';

/*
 * How the resolver names an item to itself. The key is the catalog's sku and variant: it is what
 * the call remembers between utterances and what a candidate stands for, and it never leaves the
 * server. The model sees only a catalog label under a reference that is valid for one request.
 */

/** A catalog item as the call keys it: its sku and variant. Never sent to the model. */
export type ItemId = string & { readonly __itemId: true };

/** The key of an item. A sku and a variant hold no slash, so the key is unambiguous. */
export function itemIdOf(item: { readonly sku: string; readonly variant: string }): ItemId {
  return `${item.sku}/${item.variant}` as ItemId;
}

/** The facts one utterance is checked against: the view's lines and items, keyed by item. */
export interface Bill {
  readonly facts: BasketFacts;
  /** The lines on the bill (quantity above zero), by item, in register order. */
  readonly lines: ReadonlyMap<ItemId, LineFacts>;
  /**
   * Every item a caller may name: the items on the bill in register order, then every other item
   * of the catalog in catalog order, removed lines' items included.
   */
  readonly items: ReadonlyMap<ItemId, SpokenItem>;
}

/** The bill of a view that can give facts. */
export function billOf(facts: BasketFacts): Bill {
  const lines = new Map<ItemId, LineFacts>();
  for (const line of facts.lines) {
    const id = itemIdOf(line.item);
    if (line.quantity > 0 && !lines.has(id)) lines.set(id, line);
  }
  const items = new Map<ItemId, SpokenItem>();
  for (const [id, line] of lines) items.set(id, line.item);
  for (const item of [...facts.catalog, ...facts.removed.map((line) => line.item)]) {
    const id = itemIdOf(item);
    if (!items.has(id)) items.set(id, item);
  }
  return { facts, lines, items };
}

/** The items of `ids` that are on the bill now, in the order given. */
export function onBill(bill: Bill, ids: readonly ItemId[]): ItemId[] {
  return ids.filter((id) => bill.lines.has(id));
}

/** The spoken items of `ids` that the bill knows, in the order given. */
export function spokenItems(bill: Bill, ids: readonly ItemId[]): SpokenItem[] {
  const found: SpokenItem[] = [];
  for (const id of ids) {
    const item = bill.items.get(id);
    if (item !== undefined) found.push(item);
  }
  return found;
}
