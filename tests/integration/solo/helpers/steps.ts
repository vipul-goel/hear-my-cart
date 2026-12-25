import { expect } from 'vitest';

import type { Caller } from '../../staffed/helpers/caller.js';
import { aboutItem } from '../../staffed/helpers/model.js';
import type { SpokenRequest } from '../../staffed/helpers/steps.js';
import {
  SENDING,
  TEA_DISCOUNT_READBACK,
  totalLine,
  withdrawOffer,
} from '../../staffed/helpers/words.js';
import type { World } from '../../staffed/helpers/world.js';
import type { Shop } from './shop.js';
import { FIVE_READBACK, RECEIVED, RECEIVED_ALONE, TWO_COFFEES } from './words.js';

/*
 * The steps of a solo call. Each checks what it passes through, so that a test which uses it begins
 * where the step ends.
 */

/** The total of the sample bill, in paise. */
export const SAMPLE = 114_000;

/** The question of the documented path. */
export const HOW_MANY_COFFEES = 'How many coffees?';

/** On the sample bill: five instant coffees instead of two. */
export const FIVE_COFFEES: SpokenRequest = {
  words: 'Ask them to make the instant coffee five.',
  answer: aboutItem('instant coffee', (ref) => ({
    kind: 'quantityDraft',
    ref,
    absoluteQuantity: 5,
  })),
  readback: FIVE_READBACK,
};

/** On the sample bill: a discount review of the tea, which the store has no offer on. */
export const TEA_DISCOUNT: SpokenRequest = {
  words: 'Ask them to check the discount on the tea.',
  answer: aboutItem('tea', (ref) => ({ kind: 'reviewDraft', ref, subject: 'discount' })),
  readback: TEA_DISCOUNT_READBACK,
};

/**
 * The one line that starts a demo says that the cashier is simulated, and offers a question to ask.
 * It asks for no code, sign-in or website. No document fixes its wording.
 */
export function expectDemoStarted(lines: readonly string[]): void {
  expect(lines, 'one line for 1').toHaveLength(1);
  const [line = ''] = lines;
  expect(line, 'the cashier is simulated').toMatch(
    /\bcashier is simulated\b|\bsimulated cashier\b/i,
  );
  expect(line, 'a sample question').toMatch(/\bhow many\b|\bhow much\b|\bwhat\b/i);
  expect(line, 'no pairing, sign-in or website').not.toMatch(
    /\bcode\b|\bsign.?in\b|\bwebsite\b|\blane\b/i,
  );
}

/** A caller dials in and presses 1. The start was heard out, and nothing more is said by itself. */
export async function startDemo({ world }: Pick<Shop, 'world'>, number: string): Promise<Caller> {
  const caller = await world.dial(number);
  expectDemoStarted(await caller.press('1'));
  await caller.hearEverythingOut();
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
  return caller;
}

/** 3: the caller hears this total, to its end. */
export async function expectTotal(caller: Caller, totalPaise: number): Promise<void> {
  expect(await caller.press('3'), 'the total the caller hears').toEqual([totalLine(totalPaise)]);
  await caller.hearOut();
}

/** Scripts the answer to the question of the documented path. */
export function scriptCoffeeQuestion({ model }: World): void {
  model.whenAsked(
    HOW_MANY_COFFEES,
    aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
  );
}

/** The caller asks how many coffees there are and hears, to its end, that there are two packets. */
export async function askAboutCoffee(world: World, caller: Caller): Promise<void> {
  scriptCoffeeQuestion(world);
  expect(await caller.say(HOW_MANY_COFFEES)).toEqual([TWO_COFFEES]);
  await caller.hearOut();
}

/** The caller asks for a change, and it is read back. The readback is still playing. */
export async function askInDemo(
  world: World,
  caller: Caller,
  request: SpokenRequest,
): Promise<void> {
  world.model.whenAsked(request.words, request.answer);
  expect(await caller.say(request.words)).toEqual([request.readback]);
}

/**
 * The caller asks, hears the readback out, presses a fresh 1, and hears to their end that the request
 * is being sent and then, as the time passes, that the simulated cashier received it. Gives the time
 * on the server's clock at which the request was sent.
 */
export async function sendInDemo(
  { world, demoOf }: Shop,
  caller: Caller,
  request: SpokenRequest,
): Promise<number> {
  await askInDemo(world, caller, request);
  await caller.hearReadbackOut();
  expect(caller.heard(), 'nothing is said while the readback waits for its key').toEqual([]);
  const sentAt = world.scheduler.now();
  expect(await caller.press('1'), 'at the key').toEqual([SENDING]);
  await caller.hearEverythingOut();
  expect(caller.heard(), 'the receipt, once').toEqual([RECEIVED]);
  expect(demoOf(caller).cards.at(-1)?.status, 'the request waits for 9').toBe('DELIVERED');
  return sentAt;
}

/**
 * 6 with a request that waits for 9: its status, which does not name 9, then the offer to withdraw
 * it, heard out with its guard.
 */
export async function hearWithdrawOffer(caller: Caller, item: string): Promise<void> {
  expect(await caller.press('6')).toEqual([RECEIVED_ALONE, withdrawOffer(item)]);
  await caller.hearReadbackOut();
  expect(caller.heard()).toEqual([]);
}

/**
 * Everything the call says from here until it is silent by itself, with `first` before it: each line
 * is heard out, and the windows in which a line can be held back pass.
 */
export async function untilSilent(
  world: World,
  caller: Caller,
  first: readonly string[] = [],
): Promise<string[]> {
  const { coalesceMs, alertQuietMs } = world.config.timing;
  const lines = [...first];
  for (let round = 0; round < 20; round += 1) {
    await caller.hearEverythingOut();
    await world.pass(coalesceMs + alertQuietMs);
    const more = caller.heard();
    if (more.length === 0 && caller.playing().length === 0) return lines;
    lines.push(...more);
  }
  throw new Error('The call does not stop talking.');
}

/** Presses keys and gives everything that is said of it, until the call is silent by itself. */
export async function pressUntilSilent(
  world: World,
  caller: Caller,
  keys: string,
): Promise<string[]> {
  return untilSilent(world, caller, await caller.press(keys));
}
