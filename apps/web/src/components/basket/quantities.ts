import type { ActionId, Basket, Line } from '@hear-my-cart/contracts';

import type { RegisterView } from '../../state/view.js';

/*
 * What the cashier typed in the "New quantity" fields. A field follows its line's quantity until the
 * cashier types in it. What is typed then stays, whatever the line does, until the register accepts
 * a quantity or a removal sent from that line's form with no typing after it; a refused one keeps
 * it. It is kept for the item, not for the line: an item that is removed and added again gets a new
 * line, and what was typed is still there. Nothing here sends a command.
 */

/** What is typed in one field. */
interface TypedQuantity {
  readonly text: string;
  /** The command last sent from the form since then, while it has no answer; otherwise null. */
  readonly sentAs: ActionId | null;
}

/** What is typed in the fields of one basket generation, by item. */
export interface TypedQuantities {
  readonly basketId: Basket['id'] | null;
  readonly byItem: ReadonlyMap<string, TypedQuantity>;
}

export const NOTHING_TYPED: TypedQuantities = Object.freeze({
  basketId: null,
  byItem: new Map<string, TypedQuantity>(),
});

/** At most one line of an item has a quantity above zero, so its item names a shown line. */
type ItemOfLine = Pick<Line, 'sku' | 'variant'>;

const keyOf = (line: ItemOfLine): string => `${line.sku} ${line.variant}`;

function withItem(typed: TypedQuantities, line: ItemOfLine, entry: TypedQuantity): TypedQuantities {
  return { ...typed, byItem: new Map(typed.byItem).set(keyOf(line), entry) };
}

/** The text of a line's field: what is typed in it, or else the line's quantity. */
export function quantityFieldText(typed: TypedQuantities, line: Line): string {
  return typed.byItem.get(keyOf(line))?.text ?? String(line.quantity);
}

/** After the cashier typed in a line's field, which then holds `text`. */
export function quantityTyped(
  typed: TypedQuantities,
  basketId: Basket['id'],
  line: ItemOfLine,
  text: string,
): TypedQuantities {
  const current = typed.basketId === basketId ? typed : { ...NOTHING_TYPED, basketId };
  return withItem(current, line, { text, sentAs: null });
}

/** After a line's form sent a command. Changes nothing when nothing is typed in its field. */
export function quantitySent(
  typed: TypedQuantities,
  line: ItemOfLine,
  actionId: ActionId,
): TypedQuantities {
  const entry = typed.byItem.get(keyOf(line));
  return entry === undefined ? typed : withItem(typed, line, { ...entry, sentAs: actionId });
}

/**
 * What is still typed as the view now stands: nothing from another basket, and nothing whose
 * command the register accepted. A refused command, and one whose connection was lost before it was
 * answered, leave the text as typed. The same object when nothing changes.
 */
export function settleQuantities(typed: TypedQuantities, view: RegisterView): TypedQuantities {
  if (typed.basketId === null) return typed;
  if (view.basket?.id !== typed.basketId) return NOTHING_TYPED;
  let settled = typed;
  for (const [key, entry] of typed.byItem) {
    if (entry.sentAs === null) continue;
    const sent = view.recent.find(({ actionId }) => actionId === entry.sentAs);
    if (sent !== undefined && sent.result === null && view.phase === 'live') continue;
    const byItem = new Map(settled.byItem);
    if (sent?.result?.outcome === 'applied') byItem.delete(key);
    else byItem.set(key, { ...entry, sentAs: null });
    settled = { ...settled, byItem };
  }
  return settled;
}
