import type { SoloSignalRefusal } from '../../../services/facade.js';
import { STATUS_KEY, STATUS_WORDS } from '../draft/spoken.js';
import { helpWords } from '../help/words.js';
import { KEYPAD_OPTIONS, SAY_IT_AGAIN } from '../resolve/spoken.js';
import { SCANS_FIRST } from '../solo/words.js';
import type { CallMode, KeyTable } from '../types.js';

/*
 * The conversation's fixed lines (docs/FEATURES.md, F01, F03 and sections 6.2 and 6.8), said by the
 * controller or by a dialog it routes to. Every amount, item and request status is said by the
 * templates of the other modules; these lines state no fact about the bill. Keys are said as
 * digits, `star` and `the hash key`. Nothing the model or the caller said is ever part of them.
 */

/**
 * When a staffed call is linked to its lane (docs/FEATURES.md, section 3.1, step 8). The reading of
 * the bill follows.
 */
export const CONNECTED_ALONE = 'Connected.';

/**
 * The same on a call that does not read the bill by itself: with a sample question to begin with. It
 * names no key.
 */
export const CONNECTED = `${CONNECTED_ALONE} Ask about your bill, for example, what is my total.`;

/**
 * When a solo demo starts: the cashier is simulated (docs/FEATURES.md, section 3.2, step 2). The
 * reading of the bill follows, which is still empty: the simulated cashier begins to scan. It names no
 * key.
 */
export const SOLO_STARTED = 'This is a solo demo, and the cashier is simulated.';

/**
 * The first line of the linked call of a mode: the solo start line, or the connected line, whole or
 * without its last sentence, which says what to ask, when `whole` is false: "Connected.".
 */
export function linkedLine(mode: CallMode, whole: boolean): string {
  if (mode === 'solo') return SOLO_STARTED;
  return whole ? CONNECTED : CONNECTED_ALONE;
}

/** When 1 at the welcome did not start a solo demo. The choices follow. */
export const SOLO_NOT_STARTED = 'The solo demo could not start on this call.';

/** The notice two seconds after an approval with no register result yet (section 7.4). */
export const APPROVED_WAITING = 'Approved. I’m waiting for the register.';

/** 9 in a solo demo with nothing waiting for the simulated cashier. */
export const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';

const REVIEW_TOTAL_CANNOT_START = 'A request is still open, so the review total cannot start yet.';

/** 8 in a solo demo while a request is open, and every form of the line while speech is paused. */
export const REVIEW_TOTAL_WAITS = `${REVIEW_TOTAL_CANNOT_START} ${STATUS_KEY}`;

/** The same for a caller who says that they are finished. It names no key. */
export const REVIEW_TOTAL_WAITS_SPOKEN = `${REVIEW_TOTAL_CANNOT_START} ${STATUS_WORDS}`;

/** The line for a review total that cannot start, by whether it names the key or what to say. */
export function reviewTotalWaits(inWords: boolean): string {
  return inWords ? REVIEW_TOTAL_WAITS_SPOKEN : REVIEW_TOTAL_WAITS;
}

/** 8 or 9 in a solo demo whose checkout is closed. */
export const DEMO_CHECKOUT_CLOSED = 'The demo checkout is closed.';

/** A caller on a staffed call says that they are finished. Nothing changes for it. */
export const CASHIER_FINISHES = 'The cashier finishes the checkout.';

const DID_NOT_CATCH = 'I did not catch that.';

/**
 * Said to words that the caller began before the call reached its basket: they were for the part
 * of the call before, so none of them is used. Said too when the caller's voice ended a question and
 * no words came after it. It names no key: it is the form for the first failure in a row.
 */
export const SAY_AGAIN = `${DID_NOT_CATCH} ${SAY_IT_AGAIN}`;

/** The same from the second failure in a row on, and while speech is paused: with the keys. */
export const SAY_AGAIN_WITH_KEYS = `${DID_NOT_CATCH} ${KEYPAD_OPTIONS}`;

/** The line for words or a sound the call did not catch, by whether it names the keys. */
export function didNotCatch(withKeys: boolean): string {
  return withKeys ? SAY_AGAIN_WITH_KEYS : SAY_AGAIN;
}

/** The start of the line for a no that came right after the yes that sent a request. */
export const ALREADY_SENT = 'Your request was already sent.';

/** The whole of that line while the request can still be withdrawn: its status comes with the offer. */
export const ALREADY_SENT_MAY_WITHDRAW = `${ALREADY_SENT} To withdraw it, ask for its status.`;

/** Said to caller speech in the keypad menu, before the menu's keys. */
export const USE_THE_KEYS = 'In the keypad menu, please use the keys.';

/** The start of the prompt for a key with no action. */
export const NOTHING_HERE = 'That key does nothing here.';

/**
 * What a solo signal the simulated cashier refused says; null when there is nothing to say.
 * `inWords` says whether the line for a review total that cannot start names what to say, for a
 * caller who said that they are finished, or the key (the key when left out).
 */
export function soloRefusalText(reason: SoloSignalRefusal, inWords = false): string | null {
  switch (reason) {
    case 'nothingWaiting':
      return NOTHING_WAITING;
    case 'requestOpen':
      return reviewTotalWaits(inWords);
    case 'basketClosed':
      return DEMO_CHECKOUT_CLOSED;
    case 'stillScanning':
      // The rest is then scanned, and the review total comes by itself (`solo/scans.ts`).
      return SCANS_FIRST;
    case 'alreadyReady':
      // The review total is said again, in the words it was announced with.
      return null;
    case 'allScanned':
      // Only the solo dialog asks for the next scan, by itself, and it says nothing for a refusal.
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
