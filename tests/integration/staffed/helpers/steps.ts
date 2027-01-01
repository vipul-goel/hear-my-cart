import { isLineBound, isTerminalRequestStatus, type RequestCard } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import { READS_NOTHING } from '../../../../apps/server/test/spec/dialog/reading-support.js';
import { CATALOG } from '../../../e2e/register/demo-data.js';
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
  SPOKEN_AMOUNTS,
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

/* ------------------------------------------------------------------------------------------ *
 * What a call reads of its bill by itself, beside the outcomes of its requests (T08, T09)
 * ------------------------------------------------------------------------------------------ */

/**
 * What happened at a lane and on its call, one after another. `cut` holds the lines that were playing,
 * or waiting to, as the caller did something: none of them has told anything.
 */
export type LaneMoment =
  | { readonly kind: 'opened'; readonly skus: readonly string[]; readonly totalPaise: number }
  | { readonly kind: 'written'; readonly sku: string; readonly totalPaise: number }
  | { readonly kind: 'requested'; readonly sku: string }
  | { readonly kind: 'closed'; readonly sku: string; readonly verified: boolean }
  | { readonly kind: 'said' | 'read'; readonly line: string }
  | { readonly kind: 'cut'; readonly lines: readonly string[] };

/** An outcome that says what the bill holds of the item of the request. */
const TELLS_THE_ITEM =
  /\b(?:on the register|bill (?:now|already) shows|no longer on your bill|already removed from your bill)\b/;
/** An outcome told while the bill could not be read: what it holds is still to be told. */
const TELLS_NO_BILL = /\bbill details are unavailable\b/;
const TOTAL_IN_A_LINE = /\btotal is ((?:[a-z]+ )+rupees)\b/i;
const totalIn = (line: string): number | null => {
  const words = TOTAL_IN_A_LINE.exec(line)?.[1];
  return [...SPOKEN_AMOUNTS].find(([, said]) => said === words)?.[0] ?? null;
};

/** An offer of the store that is not on the bill is no change of it, so it is left out here. */
const names = (line: string, sku: string): boolean => {
  const item = CATALOG.find((known) => known.sku === sku)?.name ?? sku;
  const said = line
    .split(/(?<=[.?!])\s+/u)
    .filter((sentence) => !/ has an offer of /.test(sentence));
  return said.some((sentence) => new RegExp(`\\b${item}\\b`, 'i').test(sentence));
};

/**
 * The lines that the call read by itself and should not have, each with the reason (docs/FEATURES.md,
 * F03, F06 and F07):
 * - the item of a request is read although nothing of it has changed since the caller was last told of
 *   it: a change that the register has not made, or one that the outcome or the reading has told. A
 *   status that the caller asks for later is no outcome: what it leaves out may still be read;
 * - a total is read that is not the one on the register;
 * - a total is read again that was told and has not changed, with no offer beside it.
 * It goes by what the lines say and by what the register wrote, never by what the call meant.
 */
export function strayReadings(moments: readonly LaneMoment[]): string[] {
  const findings: string[] = [];
  /** For each item, how often it was written, and how often it had been when it was last told. */
  const written = new Map<string, number>();
  const told = new Map<string, number>();
  let total: number | null = null;
  let toldTotal: number | null = null;
  let requested: string | null = null;
  /** A request was closed, and its outcome is still to be said. */
  let outcomeDue = false;
  /** What each line has told, newest last, with what undoes it. */
  let tellings: { readonly line: string; readonly undo: () => void }[] = [];

  const times = (sku: string): number => written.get(sku) ?? 0;
  const tellItem = (line: string, sku: string, upTo = times(sku)): void => {
    const before = told.get(sku) ?? 0;
    told.set(sku, upTo);
    tellings.push({ line, undo: () => told.set(sku, before) });
  };

  for (const moment of moments) {
    switch (moment.kind) {
      case 'opened':
        for (const sku of moment.skus) written.set(sku, 1);
        total = moment.totalPaise;
        break;
      case 'written':
        written.set(moment.sku, times(moment.sku) + 1);
        if (moment.totalPaise !== total) toldTotal = null;
        total = moment.totalPaise;
        break;
      case 'requested':
        requested = moment.sku;
        break;
      case 'closed':
        outcomeDue = true;
        // The outcome is about to tell what the register has made of it.
        if (moment.verified) told.set(moment.sku, times(moment.sku));
        break;
      case 'cut':
        for (const { line, undo } of tellings.toReversed()) if (moment.lines.includes(line)) undo();
        tellings = tellings.filter(({ line }) => !moment.lines.includes(line));
        break;
      case 'said':
      case 'read': {
        const { kind, line } = moment;
        if (kind === 'said' && requested !== null && outcomeDue) {
          const withoutBill = TELLS_NO_BILL.test(line);
          if (withoutBill) tellItem(line, requested, times(requested) - 1);
          else if (TELLS_THE_ITEM.test(line)) tellItem(line, requested);
          if (withoutBill || TELLS_THE_ITEM.test(line)) outcomeDue = false;
        }
        if (kind === 'read') {
          if (requested !== null && names(line, requested)) {
            if ((told.get(requested) ?? 0) >= times(requested)) {
              findings.push(`nothing of the item had changed since it was told: "${line}"`);
            }
          }
          for (const sku of written.keys()) if (names(line, sku)) tellItem(line, sku);
        }
        const amount = totalIn(line);
        if (amount === null) break;
        if (kind === 'read' && total !== null && amount !== total) {
          findings.push(`the register did not hold this total: "${line}"`);
        }
        if (kind === 'read' && amount === toldTotal && !/ has an offer of /.test(line)) {
          findings.push(`the total had been told and had not changed: "${line}"`);
        }
        toldTotal = amount;
        tellings.push({
          line,
          undo: () => {
            toldTotal = null;
          },
        });
        break;
      }
    }
  }
  return findings;
}

/**
 * From now on every line that this call reads of its bill by itself is held against what its register
 * has written and what the call has told (`strayReadings`): whenever lines are asked for, and at the
 * end of the test. Started before the link, it knows of each write before the call does.
 */
export function watchTheReading(world: World, { cashier, caller }: Party): void {
  const placed: { readonly place: number; readonly moment: LaneMoment }[] = [];
  const note = (moment: LaneMoment): void => {
    placed.push({ place: world.capture.lines.length, moment });
  };
  const { id, generation, lines, totalPaise } = cashier.bill();
  const skuOf = new Map(lines.map(({ lineId, sku }) => [lineId, sku]));
  note({ kind: 'opened', skus: lines.map(({ sku }) => sku), totalPaise });
  world.services.bus.subscribeBasket({ basketId: id, generation }, (event) => {
    if (event.kind === 'lineChanged') {
      const { after, totalPaise: now } = event.payload;
      skuOf.set(after.lineId, after.sku);
      note({ kind: 'written', sku: after.sku, totalPaise: now });
    }
    if (event.kind !== 'requestChanged') return;
    const { previousStatus, request } = event.payload;
    const sku = isLineBound(request) ? skuOf.get(request.lineId) : undefined;
    if (sku === undefined) return;
    if (previousStatus === null) note({ kind: 'requested', sku });
    if (isTerminalRequestStatus(request.status)) {
      note({ kind: 'closed', sku, verified: request.status === 'VERIFIED' });
    }
  });
  caller.watchLines((said, cuts) => {
    // What the register did comes before a line in the same place: the line was sent after it.
    const all = [
      ...placed,
      ...cuts.map(({ place, lines: playing }) => ({
        place,
        moment: { kind: 'cut', lines: playing } as const,
      })),
      ...said.map(({ place, line, read }) => ({
        place,
        moment: { kind: read ? 'read' : 'said', line } as const,
      })),
    ].sort((one, other) => one.place - other.place);
    const findings = strayReadings(all.map(({ moment }) => moment));
    if (findings.length > 0) {
      throw new Error(
        `The call read of its bill by itself what it should not have:\n${findings.join('\n')}`,
      );
    }
  });
}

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
  watchTheReading(world, { cashier, caller });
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
  // A call that was not opened by a step of this file is watched from its first request on.
  if (!caller.watched) watchTheReading(world, party);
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
 * then this line alone, and nothing after it has played. What the call reads of its bill by itself in
 * that time is checked by `watchTheReading`: no line of it may tell the change as well.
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
