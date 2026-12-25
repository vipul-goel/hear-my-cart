import type { BasketState, CommandRejectReason } from '@hear-my-cart/contracts';

import type { CommandDraft, RegisterView } from '../../state/view.js';
import { editableBasket, liveBasket } from '../basket/access.js';

/*
 * Ready, End and Reset (docs/TRD.md 6.8). Ready and End act only on a basket that is not CLOSED;
 * Reset acts in any state and starts the next generation. End from READY completes the simulated
 * checkout; End from SCANNING cancels the lane and is never a completed checkout. End names the state
 * it was pressed in, and the register refuses it once the basket is in the other one.
 */

export type CheckoutCommandType = 'Ready' | 'End' | 'Reset';

export type CheckoutDraft<T extends CheckoutCommandType = CheckoutCommandType> = Extract<
  CommandDraft,
  { type: T }
>;

/** What Ready sends. Null while it is off: the lane is not live, or the basket is CLOSED. */
export function readyCommand(view: RegisterView): CheckoutDraft<'Ready'> | null {
  const basket = editableBasket(view);
  return basket === null ? null : { type: 'Ready', generation: basket.generation };
}

/**
 * What End sends: the state it names is the one its button's text is chosen from. Null while it is
 * off: the lane is not live, or the basket is CLOSED.
 */
export function endCommand(view: RegisterView): CheckoutDraft<'End'> | null {
  const basket = editableBasket(view);
  if (basket === null || basket.state === 'CLOSED') return null;
  return { type: 'End', generation: basket.generation, state: basket.state };
}

/** What Reset sends. Null while it is off: the lane is not live. */
export function resetCommand(view: RegisterView): CheckoutDraft<'Reset'> | null {
  const basket = liveBasket(view);
  return basket === null ? null : { type: 'Reset', generation: basket.generation };
}

/** The Ready button's text. */
export const READY_TEXT = 'Ready for review';

/** The End button's text, which says what End does in each state. */
export const END_TEXT: Readonly<Record<BasketState, string>> = {
  SCANNING: 'End: cancel the lane',
  READY: 'End: complete the simulated checkout',
  CLOSED: 'End',
};

/** The Reset button's text, which says what Reset does in each state. */
export const RESET_TEXT: Readonly<Record<BasketState, string>> = {
  SCANNING: 'Reset: cancel this basket and start a new one',
  READY: 'Reset: cancel this basket and start a new one',
  CLOSED: 'Reset: start a new basket',
};

/** Why the register refused a command, in words. */
export const REASON_WORDS: Readonly<Record<CommandRejectReason, string>> = {
  requestOpen: 'a request is still open, so the basket cannot be marked ready or ended',
  basketClosed: 'the basket is closed, and Reset starts a new one',
  staleGeneration: 'this basket was already replaced by a new one',
  sessionExpired: 'the session has expired',
  staleVersion: 'the basket changed before the register received it',
  notFound: 'the register could not find what it named',
  notAllowed: 'the register does not allow it now',
  outOfRange: 'a quantity would be outside 0 to 99',
  unknownItem: 'the item is not in the catalog',
  alreadyApplied: 'it was already applied',
  callLinked: 'a call is linked to this lane',
  rateLimited: 'too many actions came in a short time; wait a moment and try again',
  requestSettling: 'an approved request is still being settled',
};

/** A refused Ready, End or Reset, with the register's reason. */
export interface CheckoutRefusal {
  readonly command: CheckoutCommandType;
  readonly reason: CommandRejectReason;
}

function isCheckoutType(type: CommandDraft['type']): type is CheckoutCommandType {
  return type === 'Ready' || type === 'End' || type === 'Reset';
}

/**
 * The refusal of the latest Ready, End or Reset this browser sent, or null when that command was
 * applied, has no answer yet, or none was sent.
 */
export function latestCheckoutRefusal(view: RegisterView): CheckoutRefusal | null {
  for (let index = view.recent.length - 1; index >= 0; index -= 1) {
    const sent = view.recent[index];
    if (sent === undefined || !isCheckoutType(sent.command.type)) continue;
    const { result } = sent;
    if (result === null || result.outcome !== 'rejected') return null;
    return { command: sent.command.type, reason: result.reason };
  }
  return null;
}

/** A refusal in words, for example "Ready was refused: the session has expired." */
export function refusalText(refusal: CheckoutRefusal): string {
  return `${refusal.command} was refused: ${REASON_WORDS[refusal.reason]}.`;
}
