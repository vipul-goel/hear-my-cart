import { toPaise } from '@hear-my-cart/domain/money';
import { expect } from 'vitest';

import { amountInWords } from '../../../../src/voice/templates/amount.js';

/*
 * Checks of what the call says that hold whatever the exact wording. An amount is looked for as
 * the amount formatter writes it, and an answer that cannot give a fact must state no amount and
 * no zero. Exact wording is checked only for the lines the public documents give.
 */

/** The line said only when discount data are fresh and complete. */
export const NO_ITEM_DISCOUNT = /no item discount is listed/i;

/** The form of a repeated quantity: "Two packets are on the register". */
export const TWO_PACKETS_ON_THE_REGISTER = /\btwo packets\b.*\bon the register\b/i;

/** Words that would diagnose a mistake instead of stating what the register shows. */
export const DIAGNOSIS =
  /\b(?:mistakes?|mistaken|errors?|wrong|duplicates?|duplicated|double|twice|accident\w*)\b/i;

/** The size of the rice bag as the catalog gives it, written or in words. */
export const RICE_SIZE = /\b(?:5\s*kg|5\s*kilo\w*|five\s+(?:kg|kilo\w*))\b/i;

/** The size of the tea box as the catalog gives it, written or in words. */
export const TEA_SIZE = /\b(?:250\s*g|250\s*gram\w*|two hundred (?:and )?fifty\s+(?:g|gram\w*))\b/i;

/** Words that state an amount of money. */
const MONEY = /\b(?:rupees?|paise|paisa|rs|inr)\b|₹/i;

/** Words that speak a value as zero. */
const ZERO = /\b(?:zero|nil|nought|naught)\b/i;

/** An amount in paise as the call speaks it. */
export function inWords(paise: number): string {
  const amount = toPaise(paise);
  if (!amount.ok) throw new RangeError(`Not an amount of paise: ${String(paise)}.`);
  return amountInWords(amount.value);
}

/** The text in lower case with every run of spaces made one space. */
export function normalised(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The text without the amounts given, so that the words around them can be checked. */
export function withoutAmounts(text: string, amounts: readonly number[]): string {
  let rest = normalised(text);
  for (const paise of amounts) rest = rest.split(inWords(paise)).join(' ');
  return rest;
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A pattern that finds a phrase as whole words, ignoring case and spacing. */
export function wholeWords(phrase: string): RegExp {
  const words = phrase.trim().split(/\s+/).map(escapeForPattern);
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
}

/** True when the text names the phrase as whole words. */
export function names(text: string, phrase: string): boolean {
  return wholeWords(phrase).test(text);
}

/**
 * Fails unless something is said and it states no amount of money and nothing as zero: the words
 * of an answer whose fact is unknown.
 */
export function expectNoAmount(text: string, what: string): void {
  expect(text.trim(), `${what}: something is said`).not.toBe('');
  expect(text, `${what}: no amount is spoken`).not.toMatch(MONEY);
  expect(text, `${what}: nothing is spoken as zero`).not.toMatch(ZERO);
}

/**
 * Fails unless the two answers are the unit price and the line price of two packets of instant
 * coffee at 24000 paise each: distinct, each with its own amount, the first identified as the
 * price of one packet and the second as the price for two.
 */
export function expectInstantCoffeePrices(unit: string, line: string): void {
  expect(unit, 'the unit price and the line price are two different answers').not.toBe(line);

  expect(normalised(unit), 'the unit price states the price of one packet').toContain(
    inWords(24_000),
  );
  expect(normalised(unit), 'the unit price does not state the price of two').not.toContain(
    inWords(48_000),
  );
  expect(withoutAmounts(unit, [24_000]), 'the unit price says that it is for one packet').toMatch(
    /\b(?:one|packet|each|per)\b/,
  );

  expect(normalised(line), 'the line price states the price of two packets').toContain(
    inWords(48_000),
  );
  expect(withoutAmounts(line, [24_000, 48_000]), 'the line price says that it is for two').toMatch(
    /\b(?:two|2)\b/,
  );
}
