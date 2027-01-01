import { afterEach, describe, expect, it } from 'vitest';

import { cardsIn, decide, laneWithSample, lineOf, statusesOf } from '../inject/test-support.js';
import {
  ASK_COFFEES,
  ASK_ONE_COFFEE,
  DEMO_READ,
  GUARD_MS,
  SCANNED_BY_MS,
  WORDS,
  closeAll,
  dial,
  handlesOf,
  isLinked,
  linkedCall,
  logged,
  newRequestOn,
  pass,
  settle,
  startListening,
  types,
} from './test-support.js';

/*
 * Whole calls typed at a terminal: the real app listens on this computer, the terminal speaks the
 * contract over a real socket, and the cashier's side goes through the register's services.
 */

afterEach(closeAll);

describe('[F10] a staffed call typed at a terminal', () => {
  it('[F10] is paired with a code and accepted, answers, takes a 1 only once the readback was shown and the guard window is over, and says the approved change', async () => {
    const world = await startListening();
    const { terminal, lane } = await linkedCall(world, 'Lane A');
    const total = () => world.services.store.current(lane.label)?.basket.totalPaise;
    const [call] = handlesOf(world);
    if (call === undefined) throw new Error('expected a call');
    expect(world.services.pairing.linkOf(call)).not.toBeNull();
    expect(total()).toBe(114_000);

    await types(world, terminal, ASK_COFFEES);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual(['Instant coffee. Two packets are on the register.']);

    // The readback has been sent, and the terminal has not said that it was shown to its end.
    terminal.say(ASK_ONE_COFFEE);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.coffeeReadback]);
    await pass(world, 2_000, terminal);
    terminal.press('1');
    await pass(world, 2_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.tooEarly]);
    expect(cardsIn(lane.messages)).toEqual([]);

    // Shown to its end, and the guard window is over: only a fresh 1 sends it.
    terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
    await pass(world, GUARD_MS, terminal);
    expect(cardsIn(lane.messages)).toEqual([]);
    terminal.press('1');
    await settle(world, terminal);
    const requestId = newRequestOn(lane);
    expect(terminal.fresh()).toEqual([WORDS.sending]);
    expect(total()).toBe(114_000);

    const applied = { outcome: 'applied' };
    expect(await decide(world, lane.label, 'CardRendered', requestId)).toEqual(applied);
    await pass(world, 1_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.onScreen]);
    expect(await decide(world, lane.label, 'ApplyRequest', requestId)).toEqual(applied);
    await pass(world, 1_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.nowOnePacket]);
    expect(statusesOf(lane.messages, requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'VERIFIED',
    ]);
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(1);
    expect(total()).toBe(90_000);

    terminal.hangUp();
    await logged(world, 'typed call ended');
    await settle(world);
    expect(isLinked(world, lane.label)).toBe(false);
    expect(total()).toBe(90_000);
  });

  it('[F10] every line has the next number, and what the call sets on the platform comes as settings', async () => {
    const world = await startListening();
    const { terminal } = await linkedCall(world, 'Lane A');
    const numbers = terminal.lines().map(({ line }) => line);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    const others = terminal.messages.filter(({ type }) => type !== 'line');
    for (const message of others) expect(message.type).toBe('setting');
  });
});

describe('[F10] a solo demo typed at a terminal', () => {
  it('[F10] starts with 1, has its items scanned while nothing is typed, and a request confirmed there is reviewed with 9 and its result said, with no lane touched', async () => {
    const world = await startListening();
    const lane = await laneWithSample(world, 'Lane A');
    const before = lane.messages.length;
    const terminal = await dial(world);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.welcome]);
    terminal.press('1');
    await pass(world, 1_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.soloStarted]);
    await pass(world, SCANNED_BY_MS, terminal);
    expect(terminal.fresh(), 'each item is read by itself, and the total').toEqual(DEMO_READ);

    await types(world, terminal, ASK_ONE_COFFEE);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.coffeeReadback]);
    terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
    await pass(world, GUARD_MS, terminal);
    terminal.press('1');
    await pass(world, 3_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.sending, WORDS.received]);
    terminal.press('9');
    await pass(world, 5_000, terminal);
    expect(terminal.fresh()[0]).toBe(WORDS.nowOnePacket);

    expect(lane.messages).toHaveLength(before);
    expect(lineOf(world, lane.label, 'COF-I').quantity).toBe(2);
  });
});
