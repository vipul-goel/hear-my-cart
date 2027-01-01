import {
  isLineBound,
  type LineBound,
  type LineId,
  type LineTopic,
  type RequestCard,
} from '@hear-my-cart/contracts';

import type { RegisterView } from '../../state/view.js';
import { isOpen } from '../requests/cards.js';
import { shownLines } from './lines.js';

/*
 * The mark on the basket line that a shopper's request is about, and the line whose request was just
 * verified. Both follow from the cards in the view. A card names a line of its own generation, so
 * the cards of an earlier basket mark nothing in the one shown. The card of an addition and that of
 * a topic alone name no line, so they mark nothing.
 */

/** A card that names a line of the bill: a change or review of the line, or a topic about it. */
export type LineCard = LineBound<RequestCard>;

/** What the shopper asks of the line by a topic about it, in words. */
const LINE_TOPIC_ASKS: Readonly<Record<LineTopic, string>> = {
  itemQuestion: 'Shopper has a question about this',
  itemReplacement: 'Shopper asks for a different one',
};

/** What the shopper asks of the line, in words. */
export function askText(card: LineCard): string {
  switch (card.kind) {
    case 'setQuantity':
      return card.requestedQuantity === null
        ? 'Shopper asks to change the quantity'
        : `Shopper asks for ${card.requestedQuantity}`;
    case 'remove':
      return 'Shopper asks to remove this';
    case 'priceReview':
      return 'Shopper asks for a price review';
    case 'discountReview':
      return 'Shopper asks for a discount review';
    case 'topic':
      return LINE_TOPIC_ASKS[card.topic];
  }
}

/** The cards on this line of the basket shown, oldest first. */
function cardsOfLine(view: RegisterView, lineId: LineId): readonly LineCard[] {
  const generation = view.basket?.generation;
  return view.cards
    .filter(isLineBound)
    .filter((card) => card.generation === generation && card.lineId === lineId);
}

/** The oldest open card on this line of the basket shown, or null when no open request names it. */
export function askOfLine(view: RegisterView, lineId: LineId): LineCard | null {
  return cardsOfLine(view, lineId).find(isOpen) ?? null;
}

/**
 * Whether the line's latest request is VERIFIED and none on it is open. It turns true when a request
 * is verified and stays true until the line's next request or a reconnect, so what it starts must
 * run once by itself. The fade does, unless the computer's reduced-motion setting is switched while
 * the page is open: then it can run again for lines verified since the last connect. False for a
 * line the table does not show, such as one just removed.
 */
export function isLineVerified(view: RegisterView, lineId: LineId): boolean {
  if (view.basket === null) return false;
  if (!shownLines(view.basket).some((line) => line.lineId === lineId)) return false;
  const cards = cardsOfLine(view, lineId);
  return cards.at(-1)?.status === 'VERIFIED' && !cards.some(isOpen);
}
