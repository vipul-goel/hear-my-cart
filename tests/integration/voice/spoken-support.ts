import { expect } from 'vitest';

import { openShop, type Shop } from '../solo/helpers/index.js';
import {
  APPLIED,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  WAITING_FOR_CASHIER,
  type Caller,
  type World,
} from '../staffed/helpers/index.js';

/*
 * One sentence said at every place before the link, and what the server's log then holds. The places
 * are reached with keys, so that the sentence under test is the only thing said in the whole log.
 */

const NUMBER_D = '+14155550104';

/** The places before the link at which a caller can speak. */
export const PLACES = ['welcome', 'codeEntry', 'laneQuestion', 'wait'] as const;
export type PlaceName = (typeof PLACES)[number];

/** Long enough for every line and timer that a sentence can bring: digits are dropped after 10 s. */
const AFTER_MS = 15_000;

/** A new call at this place, with every line so far heard. */
async function callAt(world: World, place: PlaceName, number: string): Promise<Caller> {
  const needsLane = place === 'laneQuestion' || place === 'wait';
  const cashier = needsLane ? await world.openLane() : null;
  const caller = await world.dial(number);
  if (place !== 'welcome') await caller.press('2');
  if (cashier !== null) {
    expect(await cashier.issueCode()).toEqual(APPLIED);
    await caller.press(cashier.code());
    expect(world.services.pairing.callPairing(caller.handle).state).toBe('reserved');
  }
  if (place === 'wait') expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
  return caller;
}

/** Says the sentence to the call, lets the time pass and hangs up. The caller got an answer. */
async function sayAndLeave(world: World, caller: Caller, sentence: string): Promise<void> {
  caller.relay.say(sentence);
  await world.settle();
  const lines = caller.heard();
  await world.pass(AFTER_MS);
  lines.push(...caller.heard());
  expect(lines.length, 'the caller is answered').toBeGreaterThan(0);
  await caller.hangUp();
}

/** One shop with one call at each of the places, in which the sentence was said to each. */
export async function saidEverywhere(
  sentence: string,
  places: readonly PlaceName[] = PLACES,
): Promise<Shop> {
  const shop = await openShop();
  const { world } = shop;
  const numbers = [NUMBER_A, NUMBER_B, NUMBER_C, NUMBER_D];
  for (const [index, place] of places.entries()) {
    const caller = await callAt(world, place, numbers[index] ?? NUMBER_A);
    await sayAndLeave(world, caller, sentence);
  }
  return shop;
}

/** One shop with one call, in which 1 at the welcome started a demo. Nothing was said. */
export async function demoByKey(): Promise<Shop> {
  const shop = await openShop();
  const caller = await shop.world.dial(NUMBER_A);
  await caller.press('1');
  await shop.world.pass(AFTER_MS);
  caller.heard();
  await caller.hangUp();
  return shop;
}

/* ------------------------------------------------------------------------------------------ *
 * The log
 * ------------------------------------------------------------------------------------------ */

type LogRecord = Readonly<Record<string, unknown>>;

/** Fields that hold a random handle or a time, and nothing a caller said. */
const HANDLES = ['call', 'sentId', 'reqId', 'lane', 'session', 'basket'];
const TIMES = ['time', 'durationMs'];

/**
 * The records without their times, and with every handle as the order in which it first came. Two
 * calls in which the same happened give the same records.
 */
export function shapeOf({ capture }: World): LogRecord[] {
  const names = new Map<string, string>();
  const nameOf = (field: string, value: unknown): string => {
    const key = `${field} ${JSON.stringify(value)}`;
    const known = names.get(key);
    if (known !== undefined) return known;
    const name = `${field} number ${String(names.size + 1)}`;
    names.set(key, name);
    return name;
  };
  return capture.records().map((record) =>
    Object.fromEntries(
      Object.entries(record)
        .filter(([field]) => !TIMES.includes(field))
        .map(([field, value]) => [field, HANDLES.includes(field) ? nameOf(field, value) : value]),
    ),
  );
}

/** What kinds of lines the log holds: the message and the event of each. */
export function kindsOf({ capture }: World): Set<string> {
  return new Set(capture.records().map(({ msg, event }) => JSON.stringify([msg, event])));
}

/** Every word in the log, in lower case, field names included and random handles left out. */
export function wordsIn({ capture }: World): Set<string> {
  const text = capture
    .records()
    .map((record) =>
      JSON.stringify(
        Object.fromEntries(Object.entries(record).filter(([field]) => !HANDLES.includes(field))),
      ),
    )
    // The names of events and fields are written in one word: they are read in parts too.
    .map((line) => `${line} ${line.replace(/([a-z])([A-Z])/g, '$1 $2')}`)
    .join(' ');
  return wordsOf(text);
}

/** The words of a text of at least three letters, in lower case. */
export function wordsOf(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/\p{L}[\p{L}\p{M}]{2,}/gu) ?? []);
}

/** The provider was never asked, by its own count and by the log. */
export function expectModelNeverAsked({ model, capture }: World): void {
  expect(model.asked(), 'questions to the model').toEqual([]);
  const proposals = capture.records().filter(({ msg }) => /intent|proposal/i.test(String(msg)));
  expect(proposals, 'log lines about a question to the model').toEqual([]);
}
