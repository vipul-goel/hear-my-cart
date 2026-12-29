import { expect } from 'vitest';

import { openShop, type Shop } from '../solo/helpers/index.js';
import {
  APPLIED,
  CONNECTED,
  WAITING_FOR_CASHIER,
  playingMs,
  type Caller,
  type Cashier,
  type OpeningBill,
  type World,
} from './helpers/index.js';

/*
 * What the tests of a call led by speech share: callers who say what others press, and checks of what
 * the call answers. The shop is the one of the solo tests, in which a call can start a demo or pair
 * with a lane, so a simulated cashier could exist in every test here.
 *
 * No line of the welcome, the code entry or the lane question is compared word for word: their
 * wording is not fixed. The checks are of what a line does: the answers it invites, whether it names
 * a key, the digits and the lane it says.
 */

/** The name of the demo store, as the lane question says it. */
export const STORE = 'Hear My Cart Demo Store';

/** What every welcome begins with, word for word (docs/FEATURES.md, section 6.8). */
export const WELCOME_START =
  'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
  'Please do not say personal or payment details on this call.';

/** Speech is answered within this long, and digits that are no whole code within the longer time. */
export const ANSWER_MS = 3_000;
export const PARTIAL_ANSWER_MS = 3_500;
/** Digits that are held are dropped this long after the last of them. */
export const HELD_MS = 10_000;

/** One caller at a lane, with the shop around them. */
export interface AtLane {
  readonly shop: Shop;
  readonly world: World;
  readonly cashier: Cashier;
  readonly caller: Caller;
  /** The code on the cashier's screen. */
  readonly code: string;
}

/* ------------------------------------------------------------------------------------------ *
 * What the caller does
 * ------------------------------------------------------------------------------------------ */

/**
 * One whole sentence, and every line since the last that was asked for. No time passes, but for the
 * first sentence after the link or the start of a demo, which comes as on a phone (`Caller.say`).
 */
export async function speak(world: World, caller: Caller, text: string): Promise<string[]> {
  const before = received(world, caller, 'prompt');
  await caller.sendWords(text);
  await world.settle();
  expect(received(world, caller, 'prompt'), 'the server got the words').toBe(before + 1);
  return caller.heard();
}

/** As `speak`, and what is said within the time in which speech must have had its answer. */
export async function answerTo(
  world: World,
  caller: Caller,
  text: string,
  withinMs = ANSWER_MS,
): Promise<string[]> {
  const lines = await speak(world, caller, text);
  if (lines.length > 0) return lines;
  await world.pass(withinMs);
  return caller.heard();
}

/** The relay messages of one type that the server noted for this call. */
export function received(world: World, caller: Caller, type: string): number {
  return world.capture
    .records()
    .filter(
      ({ msg, call, relayType }) =>
        msg === 'relay message received' && call === caller.handle && relayType === type,
    ).length;
}

/** Time passes until the call says something by itself; fails when it does not within `mostMs`. */
export async function nextLine(world: World, caller: Caller, mostMs: number): Promise<string[]> {
  for (let passed = 0; passed < mostMs; passed += 250) {
    await world.pass(250);
    const lines = caller.heard();
    if (lines.length > 0) return lines;
  }
  throw new Error(`The call said nothing by itself in ${String(mostMs)} ms.`);
}

/* ------------------------------------------------------------------------------------------ *
 * Digits
 * ------------------------------------------------------------------------------------------ */

const DIGIT_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
] as const;

/** Digits as a caller says them one by one: "four eight two". */
export function inWords(digits: string): string {
  return [...digits].map((digit) => DIGIT_WORDS[Number(digit)] ?? '').join(' ');
}

/** The code in groups of these sizes, each in words. */
export function inGroups(code: string, sizes: readonly number[]): string[] {
  let from = 0;
  const groups = sizes.map((size) => {
    const group = inWords(code.slice(from, from + size));
    from += size;
    return group;
  });
  expect(from, 'the groups make up the code').toBe(code.length);
  return groups;
}

/** Another code: the last digit moved on by `step`. */
export function otherCode(code: string, step = 1): string {
  return code.slice(0, -1) + String((Number(code.at(-1)) + step) % 10);
}

const DIGIT_WORD = `(?:${DIGIT_WORDS.join('|')})`;
/** Two or more digits said one after another. */
const DIGITS_SAID = new RegExp(`\\b${DIGIT_WORD}(?:[\\s,]+${DIGIT_WORD})+\\b`, 'gi');

/** Every run of digits a text says one by one, as digits. */
export function digitsSaid(text: string): string[] {
  return (text.match(DIGITS_SAID) ?? []).map((run) =>
    run
      .toLowerCase()
      .split(/[\s,]+/u)
      .map((word) => String((DIGIT_WORDS as readonly string[]).indexOf(word)))
      .join(''),
  );
}

/** The same text with each run of digits said one by one replaced by a mark. */
export function withoutDigitsSaid(text: string): string {
  return text.replace(DIGITS_SAID, '<digits>');
}

/* ------------------------------------------------------------------------------------------ *
 * What a line does
 * ------------------------------------------------------------------------------------------ */

const KEY_NAMED = /\b(?:press|keypad|star|hash)\b/i;

/** No line names a key: nothing to press, and not the keypad. */
export function expectNoKey(lines: readonly string[], what = 'no key is named'): void {
  expect(lines.length, 'something was said').toBeGreaterThan(0);
  for (const line of lines) expect(line, what).not.toMatch(KEY_NAMED);
}

/** The lines name each of these keys. */
export function expectKeys(lines: readonly string[], keys: readonly string[]): void {
  const text = lines.join(' ');
  expect(text, 'keys are named').toMatch(KEY_NAMED);
  for (const key of keys)
    expect(text, `the key ${key} is named`).toMatch(new RegExp(`\\b${key}\\b`));
}

/** The lines invite both answers of the welcome. */
export function expectChoices(lines: readonly string[]): void {
  const text = lines.join(' ');
  expect(text, 'the demo is offered').toMatch(/\bdemo\b/i);
  expect(text, 'the code is offered').toMatch(/\bcode\b/i);
}

/** True when the lines ask for the whole code, and are not the choices of the welcome. */
export function asksForCode(lines: readonly string[]): boolean {
  const text = lines.join(' ');
  return /\b(?:six|code)\b/i.test(text) && !/\bdemo\b/i.test(text);
}

/** The one line that asks whether to connect to this lane. The question comes last. */
export function expectLaneQuestion(lines: readonly string[], lane: string): void {
  expect(lines, 'the lane question alone').toHaveLength(1);
  const [line = ''] = lines;
  expect(line).toContain(lane);
  expect(line).toContain(STORE);
  expect(line.trim(), 'the question is last').toMatch(/\?$/);
}

/** The lane question as it is asked first: with no key in it. */
export function expectFirstLaneQuestion(lines: readonly string[], lane: string): void {
  expectLaneQuestion(lines, lane);
  expectNoKey(lines);
}

/** A refused spoken code: that it was not accepted, and the digits heard. Neither a store nor a lane. */
export function expectRefusal(world: World, lines: readonly string[], digits: string): void {
  const text = lines.join(' ');
  expect(text).toMatch(/\bnot accepted\b/i);
  expect(digitsSaid(text), 'the digits heard, one by one').toEqual([digits]);
  expect(text.search(/\bnot accepted\b/i), 'first that it was refused').toBeLessThan(
    text.search(DIGITS_SAID),
  );
  expectNoLane(world, lines);
}

/** No line names the store, a lane or the digits of one. */
export function expectNoLane(world: World, lines: readonly string[]): void {
  for (const line of lines) {
    expect(line).not.toContain(STORE);
    expect(line).not.toMatch(/\blane\b/i);
    for (const { lane } of world.cashiers()) expect(line).not.toContain(lane.replace(/\D/g, ''));
  }
}

const BILL_WORDS =
  /₹|\b(?:rupees?|paise|paisa|totals?|prices?|discounts?|quantity|quantities|items?)\b/i;

/**
 * Nothing the call said before "Connected." names an item, an amount or another word of a bill, nor a
 * number of more than one digit other than the digits of the caller's own lane.
 */
export function expectNoProductBeforeLink(
  world: World,
  caller: Caller,
  own: Cashier | null = null,
): void {
  const words = world.services.catalog.items.flatMap((item) =>
    `${item.name} ${item.spokenName} ${item.unit} ${item.unitPlural}`.toLowerCase().split(/\s+/u),
  );
  const itemWord = new RegExp(`\\b(?:${[...new Set(words)].join('|')})(?:s|es)?\\b`, 'i');
  const lines = caller.lines();
  const linked = lines.indexOf(CONNECTED);
  for (const line of linked < 0 ? lines : lines.slice(0, linked)) {
    expect(line, 'an item before the link').not.toMatch(itemWord);
    expect(line, 'a word of a bill before the link').not.toMatch(BILL_WORDS);
    for (const run of line.match(/\d{2,}/g) ?? []) {
      expect(own?.lane.replace(/\D/g, ''), `a number in "${line}"`).toBe(run);
    }
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Where a call stands
 * ------------------------------------------------------------------------------------------ */

/** The call's pairing, as the pairing service holds it. */
export function pairingOf(world: World, caller: Caller) {
  return world.services.pairing.callPairing(caller.handle);
}

/** The call is linked to nothing and has used so many of its three attempts. */
export function expectAttempts(world: World, caller: Caller, used: number): void {
  expect(pairingOf(world, caller), 'the attempts used').toMatchObject({
    state: 'unpaired',
    lane: null,
    failedAttempts: used,
  });
}

/** The lane was read out to the caller, who has not answered: no cashier sees a pending caller. */
export function expectUnanswered(world: World, cashier: Cashier, caller: Caller): void {
  expect(pairingOf(world, caller)).toMatchObject({ state: 'reserved', lane: cashier.lane });
  expect(world.services.pairing.laneView(cashier.lane)?.offer ?? null).toBeNull();
  expect(cashier.offer(), 'the screen shows no pending caller').toBeNull();
}

/** The caller said yes, and only the cashier's accept is missing. */
export function expectWaiting(world: World, cashier: Cashier, caller: Caller): void {
  expect(pairingOf(world, caller)).toMatchObject({ state: 'confirmed', lane: cashier.lane });
  expect(world.services.pairing.linkOf(caller.handle), 'not linked yet').toBeNull();
  expect(cashier.offer(), 'the cashier is asked').not.toBeNull();
}

/* ------------------------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------------------------ */

/** A lane with a code on its screen, and a caller who has heard the welcome out. */
export async function atWelcome(
  number: string,
  { bill = 'sample', shop }: { readonly bill?: OpeningBill; readonly shop?: Shop } = {},
): Promise<AtLane> {
  const open = shop ?? (await openShop());
  const { world } = open;
  const cashier = await world.openLane(bill);
  const caller = await world.dial(number);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([]);
  expect(await cashier.issueCode()).toEqual(APPLIED);
  return { shop: open, world, cashier, caller, code: cashier.code() };
}

/**
 * Several callers hear everything out at the same time. The clock runs for every call of a world, so
 * callers who listened one after another would each be silent while the others listen, and at the
 * welcome a silent caller is sent away. Here the time passes once, for the longest of them.
 */
export async function hearOutTogether(world: World, callers: readonly Caller[]): Promise<void> {
  for (let turns = 0; callers.some((caller) => caller.playing().length > 0); turns += 1) {
    if (turns > 20) throw new Error('The calls do not stop talking.');
    const playing = callers.map((caller) => {
      const tracker = world.trackers()?.[world.callers().indexOf(caller)];
      if (tracker === undefined) throw new Error('The call has no scripted tracker.');
      const lines = tracker.sent().filter(({ id }) => tracker.answer(id) === 'not-finished');
      return { tracker, lines };
    });
    await world.pass(
      Math.max(
        ...playing.map(({ lines }) => lines.reduce((sum, { text }) => sum + playingMs(text), 0)),
      ),
    );
    for (const { tracker, lines } of playing) for (const { id } of lines) tracker.finish(id);
    await world.settle();
  }
}

/** Two callers at two lanes, both on the phone at once: each has just heard the welcome out. */
export async function bothAtWelcome(
  shop: Shop,
  numbers: readonly [string, string],
  bills: readonly [OpeningBill, OpeningBill],
): Promise<readonly [AtLane, AtLane]> {
  const { world } = shop;
  const cashiers = [await world.openLane(bills[0]), await world.openLane(bills[1])] as const;
  const callers = [await world.dial(numbers[0]), await world.dial(numbers[1])] as const;
  await hearOutTogether(world, callers);
  for (const caller of callers) expect(caller.heard()).toEqual([]);
  for (const cashier of cashiers) expect(await cashier.issueCode()).toEqual(APPLIED);
  const at = (index: 0 | 1): AtLane => ({
    shop,
    world,
    cashier: cashiers[index],
    caller: callers[index],
    code: cashiers[index].code(),
  });
  return [at(0), at(1)];
}

/** As `atWelcome`, and then "code": the prompt for the code was heard out. */
export async function inCodeEntry(
  number: string,
  options: Parameters<typeof atWelcome>[1] = {},
): Promise<AtLane> {
  const at = await atWelcome(number, options);
  await askToGiveCode(at);
  return at;
}

/** "Code" at the welcome: the call asks for the six digits and names no key. */
export async function askToGiveCode({
  world,
  caller,
}: Pick<AtLane, 'world' | 'caller'>): Promise<void> {
  const prompt = await speak(world, caller, 'code');
  expect(asksForCode(prompt), 'the call asks for the code').toBe(true);
  expectNoKey(prompt);
  await caller.hearEverythingOut();
}

/** As `inCodeEntry`, and then the code, said at once: the lane question was heard out. */
export async function atLaneQuestion(
  number: string,
  options: Parameters<typeof atWelcome>[1] = {},
): Promise<AtLane & { readonly question: string }> {
  const at = await inCodeEntry(number, options);
  const lines = await speak(at.world, at.caller, inWords(at.code));
  expectFirstLaneQuestion(lines, at.cashier.lane);
  await at.caller.hearEverythingOut();
  return { ...at, question: lines[0] ?? '' };
}

/** "Yes" to the lane question, the cashier's accept, and "Connected.", each checked. */
export async function sayYesAndLink({ world, cashier, caller }: AtLane): Promise<void> {
  expect(await speak(world, caller, 'Yes.')).toEqual([WAITING_FOR_CASHIER]);
  expectWaiting(world, cashier, caller);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([]);
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CONNECTED]);
  expect(world.services.pairing.linkOf(caller.handle)?.lane).toBe(cashier.lane);
  expectNoProductBeforeLink(world, caller, cashier);
  await caller.hearEverythingOut();
}

/** A staffed call linked with no key pressed. Nothing is playing. */
export async function linkedBySpeech(
  number: string,
  options: Parameters<typeof atWelcome>[1] = {},
): Promise<AtLane> {
  const at = await atLaneQuestion(number, options);
  await sayYesAndLink(at);
  return at;
}

/** The right code links, with every attempt but `used` still there: what came before cost nothing. */
export async function expectCodeStillLinks(at: AtLane, used = 0): Promise<void> {
  expectAttempts(at.world, at.caller, used);
  const lines = await speak(at.world, at.caller, inWords(at.code));
  expectFirstLaneQuestion(lines, at.cashier.lane);
  // The caller spoke over what was said before, so only the question is still to be heard; were the
  // lines before it waited for too, the call would take the wait for a silence after its question.
  await at.world.pass(lines.reduce((ms, line) => ms + playingMs(line), 0));
  expect(at.caller.heard(), 'nothing is said while the question plays').toEqual([]);
  await sayYesAndLink(at);
}
