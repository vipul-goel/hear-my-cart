import type { CardAction, RequestCard, RequestId } from '@hear-my-cart/contracts';

import type { RegisterView } from '../state/view.js';
import { liveBasket } from './basket/access.js';
import { endCommand, readyCommand } from './controls/checkout.js';
import { canOpenLane, showsLaneStart } from './lane/session.js';
import { acceptPairCommand, issueCodeCommand } from './pairing/pairing.js';
import { cardControls, openCards } from './requests/cards.js';

/*
 * The one button drawn solid: what the cashier most likely does next. It is emphasis only: no word,
 * name or role changes with it, and every other button works as before. It is worked out from the
 * view alone, with the same functions that turn the buttons on and off, so a button that is off is
 * never the next step.
 */

/** The button that is the next step. `loadSample` is the one that opens a lane. */
export type NextStep =
  | { readonly control: 'acceptCaller' }
  | { readonly control: 'card'; readonly requestId: RequestId; readonly action: CardAction }
  | { readonly control: 'loadSample' }
  | { readonly control: 'issueCode' }
  | { readonly control: 'end' }
  | { readonly control: 'ready' };

/** The classes of a register button: solid when it is the next step, outlined otherwise. */
export function buttonClass(isNext: boolean): string {
  return isNext ? 'register-button register-button-next' : 'register-button';
}

/**
 * The open cards of the basket shown, oldest first. A card left open from an earlier basket is not
 * among them: it blocks nothing on this one.
 */
function openCardsOfBasket(view: RegisterView): readonly RequestCard[] {
  const generation = view.basket?.generation;
  return openCards(view.cards).filter((card) => card.generation === generation);
}

/** Whether the request was approved and its outcome is not known yet. */
function isSettling(card: RequestCard): boolean {
  return card.status === 'APPROVED_PENDING' || card.status === 'UNCERTAIN';
}

/** The first control of the oldest of these open cards while it is on; null otherwise. */
function cardStep(view: RegisterView, open: readonly RequestCard[]): NextStep | null {
  const [oldest] = open;
  if (oldest === undefined) return null;
  const [first] = cardControls(oldest, view.phase);
  if (first === undefined || first.command === null) return null;
  return { control: 'card', requestId: oldest.requestId, action: first.action };
}

/**
 * The next step, or null when no button stands out. The first that applies: accept the pending
 * caller; the first control of the oldest open request card; open a lane with the sample lines;
 * issue a code; end a READY basket; mark a SCANNING basket ready while a call is linked.
 *
 * A button can be on while the register would refuse it, and is then not the next step. On a CLOSED
 * basket of a live lane there is none at all: the basket closes a moment before its pending caller
 * and its open requests end, so their buttons can still be on. Issuing a code is not the next step
 * while an approved request of the basket is still being settled, nor are the last two while any
 * request of the basket is open. Only the cards of the basket shown count.
 */
export function nextStep(view: RegisterView): NextStep | null {
  if (liveBasket(view)?.state === 'CLOSED') return null;
  if (acceptPairCommand(view) !== null) return { control: 'acceptCaller' };

  const open = openCardsOfBasket(view);
  const card = cardStep(view, open);
  if (card !== null) return card;

  if (showsLaneStart(view.phase) && canOpenLane(view.phase)) return { control: 'loadSample' };
  if (issueCodeCommand(view) !== null && !open.some(isSettling)) return { control: 'issueCode' };

  if (open.length > 0) return null;
  if (view.basket?.state === 'READY' && endCommand(view) !== null) return { control: 'end' };
  if (
    view.basket?.state === 'SCANNING' &&
    view.pairing?.status === 'linked' &&
    readyCommand(view) !== null
  ) {
    return { control: 'ready' };
  }
  return null;
}
