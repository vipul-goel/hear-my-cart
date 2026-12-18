import type { Quantity } from '@hear-my-cart/contracts';

import type { SpokenItem } from '../../../services/facade.js';
import { countInWords } from '../resolve/spoken.js';

/*
 * The words of the guided request menu (docs/FEATURES.md, section 6.4). Each menu says its keys
 * aloud, as digits, the way the call's other lines do. An item is named by the catalog's spoken
 * name, and a quantity is said in words only from the bill as it is when the line is said. No
 * line holds a price, a key the caller pressed or digits the caller typed.
 */

/** The item list's keys, said after every item it offers. */
export const ITEM_KEYS = 'Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';

/** The action menu's keys. */
export const ACTION_KEYS =
  'Press 1 to change the quantity, 2 to remove it, 3 for a price review, 4 for a discount review, or 0 to go back to the item list.';

/** Said when the menu opens, before the first item. */
export const MENU_OPENED = 'Keypad menu.';

/** Said when 2 at the last item goes back to the first. */
export const LAST_ITEM = 'That was the last item. Back to the first item.';

/**
 * Said when the item the menu stood on has left the bill, before the list starts again; never while
 * the bill cannot be read.
 */
export const ITEM_GONE = 'That item is no longer on the bill. Back to the first item.';

/**
 * Said in its place when that item was scanned again: it is on the bill as a new line, which the
 * menu does not take for the old one, so the list starts again all the same.
 */
export const ITEM_ADDED_AGAIN = 'That item was removed and added again. Back to the first item.';

/** The menu cannot work without the bill: it closes. */
export const BILL_UNAVAILABLE = 'I cannot read the bill right now.';

/** Nothing is on the bill to offer: the menu closes. */
export const NO_ITEMS = 'There are no items on the bill.';

/** 0 in the item list: the caller has left the menu. */
export const MENU_LEFT = 'You have left the keypad menu.';

/** Said before the quantity prompt when an entry was not a quantity from 0 to 99. */
export const QUANTITY_RANGE = 'A quantity must be from zero to ninety-nine.';

export const ITEM_LEADS = ['opened', 'plain', 'wrapped', 'gone', 'addedAgain'] as const;
/**
 * What comes before an item in the list:
 * - `opened`: the menu has just opened;
 * - `plain`: nothing, for the next item, or the same item again after 0 in the action menu, and in
 *   place of a lead below that cannot be said as the line is sent (`offer` in `index.ts`);
 * - `wrapped`: 2 at the last item went back to the first;
 * - `gone`: the item the menu stood on left the bill, so the list starts again;
 * - `addedAgain`: the same, and the item is on the bill again as another line.
 */
export type ItemLead = (typeof ITEM_LEADS)[number];

const LEADS: Readonly<Record<ItemLead, string | null>> = Object.freeze({
  opened: MENU_OPENED,
  plain: null,
  wrapped: LAST_ITEM,
  gone: ITEM_GONE,
  addedAgain: ITEM_ADDED_AGAIN,
});

/** The text with its first letter in capitals, for the start of a sentence. */
function sentenceStart(text: string): string {
  return `${text.charAt(0).toLocaleUpperCase('en')}${text.slice(1)}`;
}

/**
 * "two packets", as an item line says the quantity; null when the line says the name alone, as the
 * bill shows no quantity (null) or one that cannot be said.
 */
export function countSaid(item: SpokenItem, quantity: Quantity | null): string | null {
  if (quantity === null || quantity < 1) return null;
  const count = countInWords(quantity);
  if (count === null) return null;
  return `${count} ${quantity === 1 ? item.unit : item.unitPlural}`;
}

/**
 * One item of the list and the list's keys: "Rice, one bag. Press 1 to choose it, 2 for the next
 * item, or 0 to leave the menu." The quantity is the line's on the bill now; when the bill does not
 * show the line now (null), or the quantity cannot be said, only the name is said (`countSaid`).
 */
export function itemLine(lead: ItemLead, item: SpokenItem, quantity: Quantity | null): string {
  const count = countSaid(item, quantity);
  const name = sentenceStart(item.spokenName);
  const said = count === null ? `${name}.` : `${name}, ${count}.`;
  const before = LEADS[lead];
  return before === null ? `${said} ${ITEM_KEYS}` : `${before} ${said} ${ITEM_KEYS}`;
}

/** The chosen item and the action menu's keys. */
export function actionLine(item: SpokenItem): string {
  return `You chose ${item.spokenName}. ${ACTION_KEYS}`;
}

/** The quantity entry's prompt: digits, then the hash key. */
export function quantityPrompt(item: SpokenItem): string {
  return `Enter the new quantity for ${item.spokenName}, then press the hash key.`;
}

/** The prompt again, after an entry that was not a quantity from 0 to 99. */
export function quantityRangePrompt(item: SpokenItem): string {
  return `${QUANTITY_RANGE} ${quantityPrompt(item)}`;
}
