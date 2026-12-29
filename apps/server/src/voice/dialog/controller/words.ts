import type { SoloSignalRefusal } from '../../../services/facade.js';
import { helpWords } from '../help/words.js';
import type { CallMode, KeyTable } from '../types.js';

/*
 * The conversation's fixed lines (docs/FEATURES.md, F01, F03 and section 6.2), said by the
 * controller or by a dialog it routes to. Every amount, item and request status is said by the
 * templates of the other modules; these lines state no fact about the bill. Keys are said as
 * digits, `star` and `the hash key`. Nothing the model or the caller said is ever part of them.
 */

/** The first sentence of the line when a staffed call is linked, said in every case. */
const CONNECTED_ALONE = 'Connected.';

/** When a staffed call is linked to its lane (docs/FEATURES.md, section 3.1, step 8). */
export const CONNECTED = `${CONNECTED_ALONE} Ask about your bill or press 0 for help.`;

/** The first sentence of the solo start line: the cashier is simulated. Said in every case. */
const SOLO_DISCLOSURE = 'This is a solo demo, and the cashier is simulated.';

/**
 * When a solo demo starts: the cashier is simulated, and a sample question to begin with
 * (docs/FEATURES.md, section 3.2, step 2).
 */
export const SOLO_STARTED = `${SOLO_DISCLOSURE} Ask about your bill, for example, how many coffees, or press 0 for help.`;

/**
 * The first line of the linked call of a mode: the solo start line or the connected line, whole,
 * or without its last sentence, which names 0 for help, when `namesKeys` is false: "This is a solo
 * demo, and the cashier is simulated." or "Connected.".
 */
export function linkedLine(mode: CallMode, namesKeys: boolean): string {
  if (mode === 'solo') return namesKeys ? SOLO_STARTED : SOLO_DISCLOSURE;
  return namesKeys ? CONNECTED : CONNECTED_ALONE;
}

/** When 1 at the welcome did not start a solo demo. The choices follow. */
export const SOLO_NOT_STARTED = 'The solo demo could not start on this call.';

/** The notice two seconds after an approval with no register result yet (section 7.4). */
export const APPROVED_WAITING = 'Approved. I’m waiting for the register.';

/** 9 in a solo demo with nothing waiting for the simulated cashier. */
export const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';

/** 8, or a caller who says that they are finished, in a solo demo while a request is open. */
export const REVIEW_TOTAL_WAITS =
  'A request is still open, so the review total cannot start yet. Press 6 for its status.';

/** 8 or 9 in a solo demo whose checkout is closed. */
export const DEMO_CHECKOUT_CLOSED = 'The demo checkout is closed.';

/** A caller on a staffed call says that they are finished. Nothing changes for it. */
export const CASHIER_FINISHES = 'The cashier finishes the checkout.';

/**
 * Said to words that the caller began before the call reached its basket: they were for the part
 * of the call before, so none of them is used. Said too when the caller's voice ended a question and
 * no words came after it. It names no key.
 */
export const SAY_AGAIN = 'I did not catch that. Please say it again.';

/** The start of the line for a no that came right after the yes that sent a request. */
export const ALREADY_SENT = 'Your request was already sent.';

/** The whole of that line while the request can still be withdrawn: its status comes with the offer. */
export const ALREADY_SENT_MAY_WITHDRAW = `${ALREADY_SENT} To withdraw it, ask for its status.`;

/** Said to caller speech in the keypad menu, before the menu's keys. */
export const USE_THE_KEYS = 'In the keypad menu, please use the keys.';

/** The start of the prompt for a key with no action. */
export const NOTHING_HERE = 'That key does nothing here.';

/** What a solo signal the simulated cashier refused says; null when there is nothing to say. */
export function soloRefusalText(reason: SoloSignalRefusal): string | null {
  switch (reason) {
    case 'nothingWaiting':
      return NOTHING_WAITING;
    case 'requestOpen':
      return REVIEW_TOTAL_WAITS;
    case 'basketClosed':
      return DEMO_CHECKOUT_CLOSED;
    case 'alreadyReady':
      // The review total is said again, in the words it was announced with.
      return null;
    case 'notSolo':
      // Only a call in its solo demo sends the simulated cashier a signal.
      return null;
  }
}

/**
 * The one short fixed prompt for a key with no action, from the key table of the context, so that
 * what it says about 0 is true there: 0 for help in the linked call, 0 to hear the choices again at
 * the welcome, 0 to leave the keypad menu or go back to its item list in the guided menu. Where 0
 * does nothing, the prompt names no key.
 */
export function noActionWords(table: KeyTable): string {
  const zero = table.keys['0'];
  switch (zero?.kind) {
    case 'help':
      return `${NOTHING_HERE} Press 0 for help.`;
    case 'repeatChoices':
      return `${NOTHING_HERE} Press 0 to hear the choices again.`;
    case 'back':
      return table.context === 'guidedItems'
        ? `${NOTHING_HERE} Press 0 to leave the keypad menu.`
        : `${NOTHING_HERE} Press 0 to go back to the item list.`;
    default:
      return NOTHING_HERE;
  }
}

/**
 * The fixed prompt for caller speech in the keypad menu, which is a menu of keys: speech there never
 * reaches the model. It says the keys of the menu where the caller is. `canCheckBill` says whether
 * the call can check the bill now, for what 7 does in a draft's confirmation: "7 to try again"
 * while it cannot (`helpWords`).
 */
export function keypadMenuSpeech(table: KeyTable, paused: boolean, canCheckBill = true): string {
  return `${USE_THE_KEYS} ${helpWords(table, paused, canCheckBill)}`;
}
