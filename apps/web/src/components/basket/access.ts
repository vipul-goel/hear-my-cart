import type { Basket } from '@hear-my-cart/contracts';

import type { RegisterView } from '../../state/view.js';

/*
 * Which basket the register's controls act on. Controls send only while the lane is live. A CLOSED
 * basket takes no scan, quantity, discount, Ready or End; Reset still acts on it and starts the next
 * generation (docs/TRD.md 6.2 and 6.8).
 */

/** The basket while the lane is live, in any state: what Reset acts on. Null otherwise. */
export function liveBasket(view: RegisterView): Basket | null {
  return view.phase === 'live' ? view.basket : null;
}

/**
 * The basket while the lane is live and the basket is not CLOSED: what scans, quantities,
 * discounts, Ready and End act on. Null otherwise.
 */
export function editableBasket(view: RegisterView): Basket | null {
  const basket = liveBasket(view);
  return basket !== null && basket.state !== 'CLOSED' ? basket : null;
}
