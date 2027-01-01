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
  'To try the demo, say demo. If you have a code from the cashier, say code.';
export const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
export const WAITING_FOR_CASHIER = 'Waiting for the cashier to accept.';
export const CONNECTED = 'Connected.';

/**
 * The sample bill as a call reads it by itself after the link (F03): every item, the total with the
 * store's one offer, and, once in a call, how to hear less.
 */
export const SAMPLE_READ: readonly string[] = [
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
  'Tea, one box, one hundred sixty rupees.',
  'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
  'You can ask me anything about it, or say only totals, or stop reading.',
];

/** The store and lane read back after a correct code. */
export function laneReadback(lane: string): string {
  return `That is ${lane} at Hear My Cart Demo Store. Shall I connect you?`;
}

/** Each request as it is read back: the question, and then how to answer it. */
export const COFFEE_READBACK =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
export const BREAD_READBACK =
  'Bread, 400 g loaf. The bill shows one loaf. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
export const RICE_READBACK =
  'Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it.';

export const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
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
