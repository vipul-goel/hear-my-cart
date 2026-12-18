import { SkuSchema, VariantSchema, SizeLabelSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import {
  ACTION_KEYS,
  BILL_UNAVAILABLE,
  ITEM_ADDED_AGAIN,
  ITEM_GONE,
  ITEM_KEYS,
  ITEM_LEADS,
  LAST_ITEM,
  MENU_LEFT,
  MENU_OPENED,
  NO_ITEMS,
  QUANTITY_RANGE,
  actionLine,
  itemLine,
  quantityPrompt,
  quantityRangePrompt,
} from './spoken.js';

function spokenItem(spokenName: string, unit: string, unitPlural: string): SpokenItem {
  return Object.freeze({
    sku: SkuSchema.parse('COF-I'),
    variant: VariantSchema.parse('std'),
    name: 'Instant coffee',
    spokenName,
    size: SizeLabelSchema.parse('200 g'),
    unit,
    unitPlural,
  });
}

const COFFEE = spokenItem('instant coffee', 'packet', 'packets');
const BREAD = spokenItem('bread', 'loaf', 'loaves');

const EVERY_FIXED_LINE = [
  ITEM_KEYS,
  ACTION_KEYS,
  MENU_OPENED,
  LAST_ITEM,
  ITEM_GONE,
  BILL_UNAVAILABLE,
  NO_ITEMS,
  MENU_LEFT,
  QUANTITY_RANGE,
];

function everyLineFor(item: SpokenItem): string[] {
  return [
    ...ITEM_LEADS.flatMap((lead) => [1, 2, 35, 99].map((count) => itemLine(lead, item, count))),
    actionLine(item),
    quantityPrompt(item),
    quantityRangePrompt(item),
  ];
}

describe('[T12] guided menu: the words', () => {
  it('[T12] the item list says its keys aloud, as digits: 1 chooses, 2 the next item, 0 leaves (EC-PAUSE-21)', () => {
    expect(ITEM_KEYS).toBe('Press 1 to choose it, 2 for the next item, or 0 to leave the menu.');
  });

  it('[T12] the action menu says its keys aloud: 1 quantity, 2 remove, 3 price review, 4 discount review, 0 back (EC-PAUSE-21)', () => {
    expect(ACTION_KEYS).toBe(
      'Press 1 to change the quantity, 2 to remove it, 3 for a price review, 4 for a discount review, or 0 to go back to the item list.',
    );
  });

  it('[T12] an item is offered by its spoken name and its count in words, then the keys', () => {
    expect(itemLine('plain', COFFEE, 2)).toBe(`Instant coffee, two packets. ${ITEM_KEYS}`);
    expect(itemLine('plain', BREAD, 1)).toBe(`Bread, one loaf. ${ITEM_KEYS}`);
    expect(itemLine('plain', COFFEE, 35)).toBe(`Instant coffee, thirty five packets. ${ITEM_KEYS}`);
    expect(itemLine('plain', COFFEE, 99)).toBe(`Instant coffee, ninety nine packets. ${ITEM_KEYS}`);
  });

  it('[T12] the first item after # follows the name of the menu', () => {
    expect(itemLine('opened', COFFEE, 2)).toBe(
      `Keypad menu. Instant coffee, two packets. ${ITEM_KEYS}`,
    );
  });

  it('[T12] 2 at the last item says that the list starts again at the first item (EC-PAUSE-24)', () => {
    expect(itemLine('wrapped', COFFEE, 2)).toBe(
      `That was the last item. Back to the first item. Instant coffee, two packets. ${ITEM_KEYS}`,
    );
  });

  it('[T12] an item that left the bill is said to be gone before the list starts again', () => {
    expect(itemLine('gone', BREAD, 1)).toBe(
      `That item is no longer on the bill. Back to the first item. Bread, one loaf. ${ITEM_KEYS}`,
    );
  });

  it('[T12] an item that was removed and scanned again is said to have been added again, not to be gone, before the list starts again', () => {
    expect(ITEM_ADDED_AGAIN).toBe('That item was removed and added again. Back to the first item.');
    expect(itemLine('addedAgain', BREAD, 1)).toBe(
      `That item was removed and added again. Back to the first item. Bread, one loaf. ${ITEM_KEYS}`,
    );
    expect(itemLine('addedAgain', BREAD, null)).toBe(
      `That item was removed and added again. Back to the first item. Bread. ${ITEM_KEYS}`,
    );
  });

  it('[T12] with no count on the bill to state, only the name is said: no count is guessed', () => {
    expect(itemLine('plain', COFFEE, null)).toBe(`Instant coffee. ${ITEM_KEYS}`);
    expect(itemLine('plain', COFFEE, 0)).toBe(`Instant coffee. ${ITEM_KEYS}`);
    expect(itemLine('plain', COFFEE, 100)).toBe(`Instant coffee. ${ITEM_KEYS}`);
    expect(itemLine('plain', COFFEE, 1.5)).toBe(`Instant coffee. ${ITEM_KEYS}`);
  });

  it('[T12] choosing an item names it and says the action keys', () => {
    expect(actionLine(COFFEE)).toBe(`You chose instant coffee. ${ACTION_KEYS}`);
  });

  it('[T12] the quantity prompt asks for the new quantity followed by the hash key', () => {
    expect(quantityPrompt(BREAD)).toBe(
      'Enter the new quantity for bread, then press the hash key.',
    );
  });

  it('[T12] an entry that is not a quantity from 0 to 99 is answered with the range, then the prompt again (EC-PAUSE-16)', () => {
    expect(quantityRangePrompt(BREAD)).toBe(
      'A quantity must be from zero to ninety-nine. Enter the new quantity for bread, then press the hash key.',
    );
  });

  it('[T12] the menu closes with a plain line when the bill cannot be read, has no items, or the caller leaves', () => {
    expect(BILL_UNAVAILABLE).toBe('I cannot read the bill right now.');
    expect(NO_ITEMS).toBe('There are no items on the bill.');
    expect(MENU_LEFT).toBe('You have left the keypad menu.');
  });

  it('[F04] no line holds a price, an amount or a number other than a key said as one digit', () => {
    for (const line of [...EVERY_FIXED_LINE, ...everyLineFor(COFFEE), ...everyLineFor(BREAD)]) {
      expect(line).not.toMatch(/rupee|paise|price of|total/i);
      expect(line).not.toMatch(/\d\d/);
      expect(line).not.toMatch(/[*#]/);
      for (const digits of line.match(/\d+/g) ?? [])
        expect(['0', '1', '2', '3', '4']).toContain(digits);
    }
  });

  it('[T12] every line is short: at most four short sentences, the keys included', () => {
    for (const line of [...everyLineFor(COFFEE), ...everyLineFor(BREAD)]) {
      const sentences = line.split(/(?<=\.)\s+/u);
      expect(sentences.length).toBeLessThanOrEqual(4);
      expect(line.length).toBeLessThanOrEqual(200);
    }
  });
});
