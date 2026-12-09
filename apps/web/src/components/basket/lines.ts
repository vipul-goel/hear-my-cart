import { MAX_QUANTITY, MIN_QUANTITY } from '@hear-my-cart/contracts';
import type { Basket, Line, LineId } from '@hear-my-cart/contracts';

import type { CommandDraft, RegisterView } from '../../state/view.js';
import { editableBasket } from './access.js';

export type SetQuantityDraft = Extract<CommandDraft, { type: 'SetQuantity' }>;

/**
 * The lines the basket table shows: those with a positive quantity. A removed line (quantity 0)
 * stays in the basket for reconciliation but is left out of the table, and offers no control.
 */
export function shownLines(basket: Basket): readonly Line[] {
  return basket.lines.filter((line) => line.quantity > 0);
}

// The value of a number field: a floating-point number as HTML writes it, for example "2",
// "2.0" or "2e0".
const NUMBER_FIELD_VALUE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;

/** A typed quantity as a whole number from 0 to 99, or null for anything else. */
export function parseQuantity(text: string): number | null {
  const trimmed = text.trim();
  if (!NUMBER_FIELD_VALUE.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_QUANTITY || value > MAX_QUANTITY) return null;
  // "-0" is zero.
  return value === 0 ? 0 : value;
}

/**
 * What setting a line's quantity sends: the absolute quantity, never a change relative to it,
 * bound to the line's ID and its current version, on the basket's current generation. Null while
 * quantities are off (the lane is not live, or the basket is CLOSED), for a line the basket does
 * not show, and for a quantity outside 0 to 99.
 */
export function setQuantityCommand(
  view: RegisterView,
  lineId: LineId,
  quantity: number,
): SetQuantityDraft | null {
  const basket = editableBasket(view);
  if (basket === null) return null;
  const line = basket.lines.find((candidate) => candidate.lineId === lineId);
  if (line === undefined || line.quantity === 0) return null;
  if (!Number.isInteger(quantity) || quantity < MIN_QUANTITY || quantity > MAX_QUANTITY) {
    return null;
  }
  return {
    type: 'SetQuantity',
    generation: basket.generation,
    lineId: line.lineId,
    expectedLineVersion: line.version,
    absoluteQuantity: quantity,
  };
}

/** What a line's Remove button sends: its quantity set to zero. */
export function removeLineCommand(view: RegisterView, lineId: LineId): SetQuantityDraft | null {
  return setQuantityCommand(view, lineId, 0);
}
