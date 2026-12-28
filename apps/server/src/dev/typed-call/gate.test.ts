import { afterEach, describe, expect, it } from 'vitest';

import { cardsIn, type WatchedLane } from '../inject/test-support.js';
import {
  ASK_COFFEES,
  ASK_ONE_COFFEE,
  GUARD_MS,
  WORDS,
  closeAll,
  linkedCall,
  newRequestOn,
  pass,
  settle,
  startListening,
  types,
  type LiveWorld,
  type Terminal,
} from './test-support.js';

/*
 * The consent gate on a typed call, over the real app and a real socket: the terminal's report
 * that a readback was shown to its end opens it, after the guard window, and nothing else does.
 * Each case ends with the one way that works, so it is seen that the gate was closed for the
 * reason the case names and for no other.
 */

afterEach(closeAll);

interface Asked {
  readonly world: LiveWorld;
  readonly terminal: Terminal;
  readonly lane: WatchedLane;
  /** The number of the readback's line. */
  readonly readback: number;
}

/** A linked call that has just been read "change two packets to one", not reported as shown. */
async function askedForOne(): Promise<Asked> {
  const world = await startListening();
  const { terminal, lane } = await linkedCall(world, 'Lane A');
  // An answer first, so that there is an earlier line that was never reported.
  await types(world, terminal, ASK_COFFEES);
  await settle(world, terminal);
  terminal.say(ASK_ONE_COFFEE);
  await settle(world, terminal);
  expect(terminal.fresh().at(-1)).toBe(WORDS.coffeeReadback);
  const readback = terminal.numberOf(WORDS.coffeeReadback);
  expect(readback).toBe(terminal.lines().length);
  return { world, terminal, lane, readback };
}

/** Presses 1 and gives it all the time it could need, short of the draft's own expiry. */
async function pressOne({ world, terminal }: Asked): Promise<void> {
  terminal.press('1');
  await pass(world, 1_000, terminal);
}

function expectNothingSent({ terminal, lane }: Asked): void {
  expect(cardsIn(lane.messages)).toEqual([]);
  const said = terminal.lines().map(({ text }) => text);
  expect(said).toContain(WORDS.tooEarly);
  expect(said).not.toContain(WORDS.sending);
}

/** The readback is reported as shown, the guard window passes, and a fresh 1 sends the request. */
async function expectItStillCan(asked: Asked): Promise<void> {
  const { world, terminal, lane, readback } = asked;
  terminal.shown(readback);
  await pass(world, GUARD_MS, terminal);
  expect(cardsIn(lane.messages)).toEqual([]);
  await pressOne(asked);
  newRequestOn(lane);
  expect(terminal.lines().map(({ text }) => text)).toContain(WORDS.sending);
}

describe('[T06] a 1 sends nothing on a typed call', () => {
  it('[T06] when the readback was never reported as shown, however long ago it was sent', async () => {
    const asked = await askedForOne();
    await pass(asked.world, 20_000, asked.terminal);
    await pressOne(asked);
    expectNothingSent(asked);
    await expectItStillCan(asked);
  });

  it.each([
    ['a number far past the last line', (readback: number) => readback + 100],
    ['the next line, not sent yet', (readback: number) => readback + 1],
    ['the line before the readback', (readback: number) => readback - 1],
    ['the first line of the call', () => 1],
    ['the largest number there is', () => Number.MAX_SAFE_INTEGER],
  ])('[T06] when the report was for %s', async (_, numberFor) => {
    const asked = await askedForOne();
    asked.terminal.shown(numberFor(asked.readback));
    await pass(asked.world, 2_000, asked.terminal);
    await pressOne(asked);
    expectNothingSent(asked);
    await expectItStillCan(asked);
  });

  it('[T06] when an earlier line was reported, and reported again', async () => {
    const asked = await askedForOne();
    const { world, terminal, readback } = asked;
    for (let count = 0; count < 3; count += 1) terminal.shown(readback - 1);
    await pass(world, 2_000, terminal);
    await pressOne(asked);
    expectNothingSent(asked);
    await expectItStillCan(asked);
  });

  it('[T06] when the line after the readback was shown, and the readback was not', async () => {
    const asked = await askedForOne();
    const { world, terminal, readback } = asked;
    // The early key has the call say a line of its own after the readback.
    await pressOne(asked);
    const later = terminal.numberOf(WORDS.tooEarly);
    expect(later).toBeGreaterThan(readback);
    terminal.shown(later);
    await pass(world, 2_000, terminal);
    await pressOne(asked);
    expectNothingSent(asked);
    await expectItStillCan(asked);
  });

  it('[T06] when it comes inside the guard window, right after the report or at its last moment', async () => {
    const asked = await askedForOne();
    const { world, terminal, lane, readback } = asked;
    terminal.shown(readback);
    terminal.press('1');
    await settle(world, terminal);
    expect(cardsIn(lane.messages)).toEqual([]);
    await pass(world, GUARD_MS - 1, terminal);
    terminal.press('1');
    await settle(world, terminal);
    // Neither key is kept: the window ends, and nothing is sent until a fresh 1 comes.
    await pass(world, 1_000, terminal);
    expectNothingSent(asked);
    await pressOne(asked);
    newRequestOn(lane);
  });

  it('[T06] when the readback was read again with 7, and only its first reading was reported', async () => {
    const asked = await askedForOne();
    const { world, terminal, readback } = asked;
    terminal.shown(readback);
    await pass(world, GUARD_MS, terminal);
    terminal.press('7');
    await pass(world, 1_000, terminal);
    const again = terminal.numberOf(WORDS.coffeeReadback);
    expect(again).toBeGreaterThan(readback);
    terminal.shown(readback);
    await pass(world, 2_000, terminal);
    await pressOne(asked);
    expectNothingSent(asked);
    await expectItStillCan({ ...asked, readback: again });
  });

  it('[T06] when it is spoken, and not pressed', async () => {
    const asked = await askedForOne();
    const { world, terminal, lane, readback } = asked;
    terminal.shown(readback);
    await pass(world, GUARD_MS, terminal);
    for (const words of ['1', 'one', 'yes send it']) {
      terminal.say(words);
      await pass(world, 1_000, terminal);
    }
    expect(cardsIn(lane.messages)).toEqual([]);
    expect(terminal.lines().map(({ text }) => text)).not.toContain(WORDS.sending);
  });
});

describe('[T15] a typed call keeps its session through a report it cannot use', () => {
  it('[T15] a report that means nothing ends no call and is answered with nothing', async () => {
    const { world, terminal } = await askedForOne();
    const before = terminal.messages.length;
    for (const line of [99, 1, 1, 98]) terminal.shown(line);
    await pass(world, 1_000, terminal);
    expect(terminal.isOpen()).toBe(true);
    expect(terminal.messages).toHaveLength(before);
  });
});
