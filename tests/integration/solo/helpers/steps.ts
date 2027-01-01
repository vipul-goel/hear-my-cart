import { expect } from 'vitest';

import type { Caller } from '../../staffed/helpers/caller.js';
import { aboutItem } from '../../staffed/helpers/model.js';
import type { SpokenRequest } from '../../staffed/helpers/steps.js';
import {
  SAMPLE_TOTAL_READ,
  SENDING,
  TEA_DISCOUNT_READBACK,
  reviewTotal,
  totalLine,
  withdrawOffer,
} from '../../staffed/helpers/words.js';
import type { World } from '../../staffed/helpers/world.js';
import type { WatchedDemo } from './app.js';
import type { Shop } from './shop.js';
import { DEMO_READ, FIVE_READBACK, RECEIVED, TWO_COFFEES } from './words.js';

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
 * The one line that starts a demo says that the cashier is simulated. It asks for no code, sign-in or
 * website, and about no item: the bill is still empty. No document fixes its wording.
 */
export function expectDemoStarted(lines: readonly string[]): void {
  expect(lines, 'one line for 1').toHaveLength(1);
  const [line = ''] = lines;
  expect(line, 'the cashier is simulated').toMatch(
    /\bcashier is simulated\b|\bsimulated cashier\b/i,
  );
  expect(line, 'nothing of an empty bill').not.toMatch(
    /\bhow many\b|\bhow much\b|\bcoffees?\b|\brice\b|\bbread\b|\btea\b|\brupees?\b/i,
  );
  expect(line, 'no pairing, sign-in or website').not.toMatch(
    /\bcode\b|\bsign.?in\b|\bwebsite\b|\blane\b/i,
  );
}

/** What the simulated cashier of a demo scans, in this order: the sample bill, one item at a time. */
export const SCANNED: readonly string[] = ['COF-I', 'RIC', 'COF-I', 'BRD', 'TEA'];

/**
 * By then a caller who stays quiet has the whole bill, each item of it read out, and its total. It is
 * long enough also for a caller who began the demo in the middle of the welcome: the call allows for
 * the time the whole welcome would take.
 */
const SCANNED_BY_MS = 120_000;
/** How closely the end of the scans is found. */
const SCAN_STEP_MS = 250;

/** What is said now is heard to its end; when nothing is, a moment passes. */
async function listen(world: World, caller: Caller): Promise<void> {
  if (caller.playing().length > 0) await caller.hearOut();
  else await world.pass(SCAN_STEP_MS);
}

/**
 * The caller stays quiet while the simulated cashier scans the items one by one, as in a call, and
 * hears them read, until the whole sample is on the bill and its total was read. Nothing is asked and
 * no key is pressed for it. Nothing is playing afterwards. Gives all that was read since it was last
 * asked for (`Caller.read`).
 */
export async function untilScanned(
  { world, demoOf }: Pick<Shop, 'world'> & Partial<Pick<Shop, 'demoOf'>>,
  caller: Caller,
): Promise<string[]> {
  const until = world.now() + SCANNED_BY_MS;
  const read = caller.read();
  while (!read.some((line) => line.startsWith(totalLine(SAMPLE)))) {
    if (world.now() > until) throw new Error('The items were not scanned and read in time.');
    await listen(world, caller);
    read.push(...caller.read());
  }
  await caller.hearEverythingOut();
  read.push(...caller.read());
  if (demoOf !== undefined) {
    const demo = demoOf(caller);
    expect(demo.bill()?.totalPaise, 'the bill').toBe(SAMPLE);
    expect(demo.scans, 'the whole list, in order').toEqual(SCANNED);
  }
  return read;
}

/**
 * The bill of a demo holds what its simulated cashier has scanned so far, in the order of its list,
 * and nothing else has happened to it: no count was changed, nothing taken off and no discount given.
 */
export function expectOnlyScanned(demo: WatchedDemo): void {
  const { scans } = demo;
  expect(scans, 'its own list, in order').toEqual(SCANNED.slice(0, scans.length));
  expect(demo.bill()?.state).toBe('SCANNING');
  const lines = demo.bill()?.lines ?? [];
  expect(lines.map((line) => [line.sku, line.quantity, line.discountPaise])).toEqual(
    [...new Set(scans)].map((sku) => [sku, scans.filter((scanned) => scanned === sku).length, 0]),
  );
}

/**
 * The caller said before the last scan that they are finished, and heard that the rest is scanned
 * first. They stay quiet: the rest is read as it is scanned, and then the review total of the whole
 * bill follows by itself, and nothing else.
 */
export async function untilReviewTotal(world: World, caller: Caller): Promise<void> {
  const until = world.now() + SCANNED_BY_MS;
  const said: string[] = [];
  while (said.length === 0) {
    if (world.now() > until) throw new Error('The review total did not follow in time.');
    await listen(world, caller);
    said.push(...caller.heard());
  }
  expect(said, 'the review total by itself').toEqual([reviewTotal(SAMPLE)]);
}

/** The offer at the review total to read every item is left unanswered for about this long. */
const UNANSWERED_MS = 8_000;

/**
 * The review total of a caller who was finished before the last scan is playing. It ends by asking
 * whether to read every item, and nobody answers. Then what this caller was not told yet is read by
 * itself, once: the store's one offer, with the total. Gives that line, which is playing.
 */
export async function untilOfferRead(world: World, caller: Caller): Promise<string> {
  const offer = SAMPLE_TOTAL_READ;
  caller.read();
  await caller.hearOut();
  for (let passed = 0; passed <= UNANSWERED_MS + 5_000; passed += SCAN_STEP_MS) {
    const read = caller.read();
    if (read.length > 0) {
      expect(read, 'what was not told yet').toEqual([offer]);
      return offer;
    }
    await world.pass(SCAN_STEP_MS);
  }
  throw new Error('The offer of the store was not read.');
}

/**
 * A caller dials in and presses 1. The start was heard out, the simulated cashier has scanned every
 * item, each was read out and the total after them, and nothing more is said by itself.
 */
export async function startDemo(
  shop: Pick<Shop, 'world'> & Partial<Pick<Shop, 'demoOf'>>,
  number: string,
): Promise<Caller> {
  const caller = await shop.world.dial(number);
  expectDemoStarted(await caller.press('1'));
  await caller.hearEverythingOut();
  expect(await untilScanned(shop, caller), 'the bill, read by itself').toEqual(DEMO_READ);
  expect(caller.heard(), 'nothing else by itself').toEqual([]);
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
  expect(demoOf(caller).cards.at(-1)?.status, 'the request waits for its review').toBe('DELIVERED');
  return sentAt;
}

/**
 * 6 with a request that waits for its review: its status, then the offer to withdraw it, heard out
 * with its guard.
 */
export async function hearWithdrawOffer(caller: Caller, item: string): Promise<void> {
  expect(await caller.press('6')).toEqual([RECEIVED, withdrawOffer(item)]);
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
