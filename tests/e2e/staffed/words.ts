/*
 * What a staffed call says and what the register page shows, word for word, as docs/FEATURES.md
 * gives them (sections 3.1, 6.2 to 6.5 and 7.4) and, where it fixes no wording, as the call and the
 * page word them now. They are written out here, not imported, so that a changed line is seen.
 */

/*
 * The call
 */

/** The amounts of these tests as the call says them, by paise. */
const SPOKEN_AMOUNTS: ReadonlyMap<number, string> = new Map([
  [4_000, 'forty rupees'],
  [80_000, 'eight hundred rupees'],
  [86_000, 'eight hundred sixty rupees'],
  [90_000, 'nine hundred rupees'],
  [110_000, 'one thousand one hundred rupees'],
  [114_000, 'one thousand one hundred forty rupees'],
]);

/** An amount of paise as the call says it. Only the amounts written out above have words here. */
export function inWords(paise: number): string {
  const words = SPOKEN_AMOUNTS.get(paise);
  if (words === undefined) throw new Error(`No words are written out for ${String(paise)} paise.`);
  return words;
}

export const WELCOME =
  'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
  'Please do not say personal or payment details on this call. ' +
  'Press 1 for a solo demo, or 2 for a staffed checkout. Press 0 to hear these choices again.';
export const CODE_PROMPT = 'Enter the six-digit code from the cashier. Press star to start again.';
export const WAITING_FOR_CASHIER = 'Waiting for the cashier to accept.';
export const CONNECTED = 'Connected. Ask about your bill or press 0 for help.';

/** The store and lane read back after a correct code. */
export function laneReadback(lane: string): string {
  return `The code is for ${lane} at Hear My Cart Demo Store. Press 1 to connect, or 2 to cancel.`;
}

const SEND_KEYS = 'After this message, press 1 to send it, 2 to cancel, or 7 to hear it again.';

export const COFFEE_READBACK = `Instant coffee, 200 g packet. Ask the cashier to change two packets to one? ${SEND_KEYS}`;
export const BREAD_READBACK = `Bread, 400 g loaf. The bill shows one loaf. Ask the cashier to remove this item from the bill? ${SEND_KEYS}`;
export const RICE_READBACK = `Rice, 5 kg bag. Ask the cashier for a discount review of this item? ${SEND_KEYS}`;

export const TOO_EARLY =
  'That key came before the message finished, so it did not count. Nothing was sent.';
export const SENDING = 'Sending your request.';
export const ON_SCREEN = 'Your request is on the cashier’s screen.';
export const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
export const ALREADY_ONE = 'Your bill already shows one.';
export const NOTHING_HERE = 'That key does nothing here. Press 0 for help.';

const ITEM_KEYS = 'Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';

/** The keypad menu as it opens, at this item: "Instant coffee, two packets". */
export function menuOpened(item: string): string {
  return `Keypad menu. ${item}. ${ITEM_KEYS}`;
}

/** An item of the keypad menu's list. */
export function menuItem(item: string): string {
  return `${item}. ${ITEM_KEYS}`;
}

/** The keypad menu's actions for a chosen item. */
export function menuActions(item: string): string {
  return `You chose ${item}. Press 1 to change the quantity, 2 to remove it, 3 for a price review, 4 for a discount review, or 0 to go back to the item list.`;
}

/*
 * The page
 */

/** A pairing code as the page shows it: "Code: 1 2 3 4 5 6". */
export function shownCode(code: string): string {
  return `Code: ${[...code].join(' ')}`;
}

export const PAIRING_TEXT = Object.freeze({
  confirmed: 'A caller confirmed the store and lane and is waiting for you to accept.',
  linked: 'A call is linked to this lane.',
});

export const CARD_STATUS = Object.freeze({
  queued: 'New, waiting for your decision.',
  delivered: 'Waiting for your decision.',
  approved: 'Approved, waiting for the register to confirm the change.',
  verified: 'Verified: the register shows the approved change.',
  verifiedByHand: 'Verified: the register already showed it after a manual edit.',
});
