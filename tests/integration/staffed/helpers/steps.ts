import type { RequestCard } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import { aboutItem, type ModelAnswer } from './model.js';
import { openWorld } from './checks.js';
import {
  BREAD_PRICE_READBACK,
  BREAD_READBACK,
  COFFEE_READBACK,
  FILTER_COFFEE_READBACK,
  ON_SCREEN,
  RICE_READBACK,
  SENDING,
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

/** One more lane with one more call linked to it, its lines checked and heard out. */
export async function openParty(
  world: World,
  number: string,
  bill: OpeningBill = 'sample',
): Promise<Party> {
  const cashier = await world.openLane(bill);
  const caller = await world.dial(number);
  const party = await world.pair(cashier, caller);
  await caller.hearEverythingOut();
  expect(caller.heard(), 'nothing is said by itself after the link').toEqual([]);
  return party;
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
