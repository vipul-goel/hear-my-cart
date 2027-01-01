import type { RequestCard } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import { READS_NOTHING } from '../../../../apps/server/test/spec/dialog/reading-support.js';
import type { Caller } from './caller.js';
import { aboutItem, type ModelAnswer } from './model.js';
import { openWorld } from './checks.js';
import {
  BILL_B_READ,
  BREAD_PRICE_READBACK,
  BREAD_READBACK,
  COFFEE_READBACK,
  FILTER_COFFEE_READBACK,
  NOTHING_SCANNED,
  ON_SCREEN,
  RICE_READBACK,
  SAMPLE_READ,
  SENDING,
  totalLine,
} from './words.js';
import {
  BILL_B,
  NUMBER_A,
  NUMBER_B,
  type OpeningBill,
  type Party,
  type World,
  type WorldOptions,
} from './world.js';

/*
 * The steps nearly every staffed test starts with. Each checks what it passes through exactly, so
 * the test that uses it begins where the step ends.
 */

/** Two lanes, two calls, each linked to its own lane. */
export interface TwoLanes {
  readonly world: World;
  /** The sample bill, 114000 paise, with the call from NUMBER_A. */
  readonly a: Party;
  /** Two filter coffees, 52000 paise, with the call from NUMBER_B. */
  readonly b: Party;
}

/** What `openTwoLanes` may change: the server, and the bill a lane opens with. */
export interface TwoLanesOptions extends WorldOptions {
  readonly billA?: OpeningBill;
  readonly billB?: OpeningBill;
}

/**
 * The standard start: two lanes with different bills and two calls, each linked to its own lane.
 * Every line so far was checked and heard out, and nothing is playing.
 */
export async function openTwoLanes(options: TwoLanesOptions = {}): Promise<TwoLanes> {
  const { billA = 'sample', billB = BILL_B, ...settings } = options;
  const world = await openWorld(settings);
  const a = await openParty(world, NUMBER_A, billA);
  const b = await openParty(world, NUMBER_B, billB);
  expect(a.cashier.lane).not.toBe(b.cashier.lane);
  return { world, a, b };
}

/**
 * One more lane with one more call linked to it, its lines checked and heard out. In a world whose
 * shoppers do so, the caller has turned the reading off after that.
 */
export async function openParty(
  world: World,
  number: string,
  bill: OpeningBill = 'sample',
): Promise<Party> {
  const cashier = await world.openLane(bill);
  const caller = await world.dial(number);
  const party = await world.pair(cashier, caller);
  const read = await hearBillOut(world, party);
  if (bill === 'sample') expect(read, 'the bill, read by itself').toEqual(SAMPLE_READ);
  if (bill === BILL_B) expect(read, 'the bill, read by itself').toEqual(BILL_B_READ);
  expect(caller.heard(), 'nothing else is said by itself after the link').toEqual([]);
  if (world.readsNothing) {
    expect(await world.readNoMore(caller)).toEqual([READS_NOTHING]);
    await caller.hearOut();
  }
  return party;
}

/** By then the bill of every lane here has been read out, however slowly it is said. */
const BILL_READ_MS = 90_000;

/**
 * The bill is read by itself (F03) until its total was said, or that nothing is on it, and every line
 * is heard to its end as it comes, also what follows the total. Gives what was read since it was
 * last asked for.
 */
export async function hearBillOut(world: World, { cashier, caller }: Party): Promise<string[]> {
  const { lines, totalPaise } = cashier.bill();
  const last = lines.length === 0 ? NOTHING_SCANNED : totalLine(totalPaise);
  const until = world.now() + BILL_READ_MS;
  const read = caller.read();
  while (!read.some((line) => line.startsWith(last))) {
    if (world.now() > until) throw new Error('The bill was not read out.');
    if (caller.playing().length > 0) await caller.hearOut();
    else await world.pass(250);
    read.push(...caller.read());
  }
  await caller.hearEverythingOut();
  read.push(...caller.read());
  return read;
}

/**
 * Hears out what is playing, and everything that the call reads of its bill after it, until no line
 * has come for as long as one can be held back: an alert, or the total that follows the last change.
 * What else the call has said meanwhile is still to be asked for with `heard`.
 */
export async function hearUntilSilent(world: World, caller: Caller): Promise<void> {
  const { coalesceMs, alertQuietMs, billTotalPauseMs } = world.config.timing;
  for (let turns = 0; turns < 20; turns += 1) {
    const before = caller.lines().length;
    await caller.hearOut();
    await world.pass(Math.max(coalesceMs + alertQuietMs, billTotalPauseMs));
    if (caller.lines().length === before) return;
  }
  throw new Error('The call does not stop talking.');
}

/** A request by speech: the caller's words, what the model makes of them, and the readback. */
export interface SpokenRequest {
  readonly words: string;
  readonly answer: ModelAnswer;
  readonly readback: string;
}

/** On the sample bill: one instant coffee instead of two. */
export const ONE_COFFEE: SpokenRequest = {
  words: 'Ask them to make the instant coffee one.',
  answer: aboutItem('instant coffee', (ref) => ({
    kind: 'quantityDraft',
    ref,
    absoluteQuantity: 1,
  })),
  readback: COFFEE_READBACK,
};

/** On the sample bill: the bread removed. */
export const NO_BREAD: SpokenRequest = {
  words: 'Ask them to remove the bread.',
  answer: aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
  readback: BREAD_READBACK,
};

/** On the sample bill: a price review of the bread. */
export const BREAD_PRICE: SpokenRequest = {
  words: 'Ask them to check the bread price.',
  answer: aboutItem('bread', (ref) => ({ kind: 'reviewDraft', ref, subject: 'price' })),
  readback: BREAD_PRICE_READBACK,
};

/** On the sample bill: a discount review of the rice, which has the store's one offer. */
export const RICE_DISCOUNT: SpokenRequest = {
  words: 'Ask them to check the discount on the rice.',
  answer: aboutItem('rice', (ref) => ({ kind: 'reviewDraft', ref, subject: 'discount' })),
  readback: RICE_READBACK,
};

/** On lane B's bill: one filter coffee instead of two. */
export const ONE_FILTER_COFFEE: SpokenRequest = {
  words: 'Ask them to make the filter coffee one.',
  answer: aboutItem('filter coffee', (ref) => ({
    kind: 'quantityDraft',
    ref,
    absoluteQuantity: 1,
  })),
  readback: FILTER_COFFEE_READBACK,
};

/** The caller asks, and the request is read back. The readback is still playing: nothing was sent. */
export async function askFor(world: World, party: Party, request: SpokenRequest): Promise<void> {
  world.model.whenAsked(request.words, request.answer);
  expect(await party.caller.say(request.words)).toEqual([request.readback]);
}

/**
 * The caller asks, hears the readback out and presses a fresh 1: one card reaches the lane, and the
 * call says that the request is being sent. Gives the card as the screen shows it first. With
 * receipts sent by hand, or held by a fault, nothing is said about the screen yet; otherwise the
 * call must say at once that the request is on the screen, and the card must be marked delivered.
 */
export async function askAndSend(
  world: World,
  party: Party,
  request: SpokenRequest,
): Promise<RequestCard> {
  const { cashier, caller } = party;
  const before = new Set(cashier.cards().map(({ requestId }) => requestId));
  await askFor(world, party, request);
  await caller.hearReadbackOut();
  expect(caller.heard(), 'nothing is said while the readback waits for its key').toEqual([]);
  const lines = await caller.press('1');
  expect(lines[0]).toBe(SENDING);
  const added = cashier.cards().filter(({ requestId }) => !before.has(requestId));
  expect(added, 'one fresh 1, one card').toHaveLength(1);
  const painted = world.receiptsComeThrough(cashier);
  expect(lines.slice(1), 'what is said of the screen').toEqual(painted ? [ON_SCREEN] : []);
  expect(cashier.card().status, 'the card').toBe(painted ? 'DELIVERED' : 'QUEUED');
  return cashier.card();
}

/**
 * The call says an outcome once: nothing until the coalescing window after the change has passed,
 * then this line alone, and nothing after it has played.
 */
export async function expectOutcomeOnce(world: World, party: Party, line: string): Promise<void> {
  const { caller } = party;
  const { coalesceMs, alertQuietMs } = world.config.timing;
  expect(caller.heard(), 'nothing before the coalescing window has passed').toEqual([]);
  await world.pass(coalesceMs);
  expect(caller.heard()).toEqual([line]);
  await caller.hearOut();
  await world.pass(coalesceMs + alertQuietMs);
  expect(caller.heard(), 'nothing after the outcome').toEqual([]);
}
