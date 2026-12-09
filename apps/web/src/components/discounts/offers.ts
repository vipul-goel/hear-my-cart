import type { Basket, Line, LineId, RegisterCatalogItem } from '@hear-my-cart/contracts';

import type { CommandDraft, RegisterView } from '../../state/view.js';
import { editableBasket } from '../basket/access.js';
import { catalogItemFor, lineLabel } from '../catalog/items.js';
import { formatRupees } from '../total/money.js';

export type ApplyOfferDraft = Extract<CommandDraft, { type: 'ApplyRiceOffer' }>;

/** A basket line with a discount amount: an offer it can take, or a discount it has. */
export interface DiscountLine {
  readonly lineId: LineId;
  /** The item's name and size, for example "Rice, 5 kg". */
  readonly label: string;
  readonly discountPaise: number;
}

/**
 * The offer a line can still take: its catalog item has one, its quantity is positive and it has no
 * discount yet (docs/TRD.md 6.2). Null otherwise.
 */
function offerFor(catalog: readonly RegisterCatalogItem[], line: Line): number | null {
  if (line.quantity === 0 || line.discountPaise > 0) return null;
  return catalogItemFor(catalog, line)?.offerDiscountPaise ?? null;
}

/** The lines that can take their item's offer, each with the offer's amount, in basket order. */
export function offerableLines(
  basket: Basket,
  catalog: readonly RegisterCatalogItem[],
): readonly DiscountLine[] {
  return basket.lines.flatMap((line) => {
    const offer = offerFor(catalog, line);
    return offer === null
      ? []
      : [{ lineId: line.lineId, label: lineLabel(catalog, line), discountPaise: offer }];
  });
}

/** The lines that carry a discount, each with its amount, in basket order. */
export function discountedLines(
  basket: Basket,
  catalog: readonly RegisterCatalogItem[],
): readonly DiscountLine[] {
  return basket.lines
    .filter((line) => line.discountPaise > 0)
    .map((line) => ({
      lineId: line.lineId,
      label: lineLabel(catalog, line),
      discountPaise: line.discountPaise,
    }));
}

/** The text of an offer's button: the amount it applies and the item, for example "Apply ₹40.00 discount to Rice, 5 kg". */
export function offerButtonText(offer: DiscountLine): string {
  return `Apply ${formatRupees(offer.discountPaise)} discount to ${offer.label}`;
}

/**
 * What applying an offer sends: the line's ID and its current version, on the basket's current
 * generation. Null while discounts are off (the lane is not live, or the basket is CLOSED) and for
 * a line that cannot take an offer.
 */
export function applyOfferCommand(view: RegisterView, lineId: LineId): ApplyOfferDraft | null {
  const basket = editableBasket(view);
  if (basket === null) return null;
  const line = basket.lines.find((candidate) => candidate.lineId === lineId);
  if (line === undefined || offerFor(view.catalog, line) === null) return null;
  return {
    type: 'ApplyRiceOffer',
    generation: basket.generation,
    lineId: line.lineId,
    expectedLineVersion: line.version,
  };
}
