import { afterEach, describe, expect, it } from 'vitest';

import { SOCKET_MAX_PAYLOAD_BYTES } from '../../app.js';
import { REDACTED } from '../../logging/index.js';
import { ENDED_CALL_MEMORY_MS } from '../../voice/twilio/pending-calls.js';
import { cardsIn, laneWithSample, localConfig } from '../inject/test-support.js';
import { TYPED_CALL_CLOSES } from './protocol.js';
import {
  ASK_COFFEES,
  ASK_ONE_COFFEE,
  BILL_READ_MS,
  GUARD_MS,
  WORDS,
  closeAll,
  dial,
  handlesOf,
  isLinked,
  linkedCall,
  logged,
  newRequestOn,
  pass,
  recordsOf,
  sentenceMs,
  settle,
  startListening,
  types,
  type LiveWorld,
  type Terminal,
} from './test-support.js';

/*
 * How a typed call ends, over the real app: each way unlinks the lane, ends the call once, closes
 * the socket with the code that says why, and leaves nothing of the call behind.
 */

afterEach(closeAll);

interface Ending {
  readonly name: string;
  readonly end: (world: LiveWorld, terminal: Terminal) => Promise<void> | void;
  /** What the log says ended the call. */
  readonly reason: string;
  /** The close the terminal sees, or null for one it made itself. */
  readonly close: { readonly code: number; readonly reason: string } | null;
}

const { unreadable, goingAway } = TYPED_CALL_CLOSES;

const ENDINGS: readonly Ending[] = [
  {
    name: 'the terminal hangs up',
    end: (_, terminal) => {
      terminal.hangUp();
    },
    reason: 'hungUp',
    close: null,
  },
  {
    name: 'the connection is lost',
    end: (_, terminal) => {
      terminal.drop();
    },
    reason: 'hungUp',
    close: null,
  },
  {
    name: 'a frame is not JSON',
    end: (_, terminal) => {
      terminal.sendRaw('press 1');
    },
    reason: 'unreadable',
    close: unreadable,
  },
  {
    name: 'a frame is a message of the platform',
    end: (_, terminal) => {
      terminal.sendRaw('{"type":"info","name":"tokensPlayed"}');
    },
    reason: 'unreadable',
    close: unreadable,
  },
  {
    name: 'a frame is binary, whatever it holds',
    end: (_, terminal) => {
      terminal.sendRaw(Buffer.from('{"type":"shown","line":1}'));
    },
    reason: 'unreadable',
    close: unreadable,
  },
  {
    name: 'the app closes',
    end: (world) => world.app.close(),
    reason: 'goingAway',
    close: goingAway,
  },
];

describe('[F10] the end of a typed call', () => {
  it.each(ENDINGS)(
    '[F10] when $name, the lane is unlinked, the call ends once and no timer of it is left',
    async ({ end, reason, close }) => {
      // The register counts a code entry for as long as the store remembers an ended call, and for the
      // time that the reading of the bill and the sentence below take besides, so that the timers of
      // both run out together.
      const config = localConfig();
      const windowMs = ENDED_CALL_MEMORY_MS + BILL_READ_MS + sentenceMs(ASK_ONE_COFFEE);
      const world = await startListening({
        ...config,
        rateLimit: { ...config.rateLimit, windowMs },
      });
      // The timers of the app and of a register lane, with no call there.
      await laneWithSample(world, 'Lane B');
      const before = world.scheduler.pendingCount();
      const { terminal, lane } = await linkedCall(world, 'Lane A');
      // In the middle of a readback, so the gate and the draft have timers of their own.
      await types(world, terminal, ASK_ONE_COFFEE);
      await settle(world, terminal);
      expect(terminal.fresh()).toEqual([WORDS.coffeeReadback]);
      terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
      await settle(world, terminal);
      expect(world.scheduler.pendingCount()).toBeGreaterThan(before + 1);

      await end(world, terminal);
      await logged(world, 'typed call ended');
      const closed = await terminal.closed;
      if (close !== null) expect(closed).toEqual(close);
      await settle(world);

      expect(isLinked(world, lane.label)).toBe(false);
      expect(recordsOf(world, 'typed call ended')).toHaveLength(1);
      const [call] = handlesOf(world);
      expect(recordsOf(world, 'typed call ended')[0]).toMatchObject({ call, reason });
      if (call === undefined) throw new Error('expected a call');
      expect(world.services.pairing.linkOf(call)).toBeNull();

      // Two timers are left, as after a phone call, and neither is the call's: the register counts
      // code entries over a window, and the store remembers for a while that this call is over.
      // The app cancels both when it closes.
      const left = reason === 'goingAway' ? 0 : 2;
      expect(world.scheduler.pendingCount()).toBe(before + left);
      if (left > 0) {
        expect(world.scheduler.nextDeadline()).toBe(world.scheduler.now() + ENDED_CALL_MEMORY_MS);
      }
      await pass(world, ENDED_CALL_MEMORY_MS);
      expect(world.scheduler.pendingCount()).toBe(before);
      expect(cardsIn(lane.messages)).toEqual([]);
      expect(recordsOf(world, 'typed call ended')).toHaveLength(1);
      // The server's end of the socket goes just after the terminal's, on a network event of its own.
      await expect.poll(() => world.app.fastify.websocketServer.clients.size).toBe(0);
    },
  );

  it('[F10] when nobody presses anything, the call says goodbye, sends its end and closes the socket', async () => {
    const world = await startListening();
    const before = world.scheduler.pendingCount();
    const terminal = await dial(world);
    await settle(world, terminal);
    await pass(world, 300_000, terminal);
    expect(await terminal.closed).toEqual(TYPED_CALL_CLOSES.ended);
    expect(terminal.messages.at(-1)).toEqual({ type: 'end' });
    expect(terminal.messages.at(-2)?.type).toBe('line');
    expect(recordsOf(world, 'typed call ended')).toMatchObject([{ reason: 'ended' }]);
    expect(world.scheduler.pendingCount()).toBe(before + 1);
  });

  it('[F10] a frame over the app’s limit is a socket error: one line that says so, and the call ends', async () => {
    const world = await startListening();
    const { terminal, lane } = await linkedCall(world, 'Lane A');
    terminal.sendRaw('x'.repeat(SOCKET_MAX_PAYLOAD_BYTES + 1));
    await logged(world, 'typed call ended');
    await settle(world);
    expect(isLinked(world, lane.label)).toBe(false);
    // The logger writes a word as long as this error's type as redacted, on the phone's line too.
    expect(recordsOf(world, 'typed call socket error')).toMatchObject([
      { outcome: 'failed', errorType: REDACTED },
    ]);
    expect(recordsOf(world, 'typed call ended')).toMatchObject([{ reason: 'hungUp' }]);
    expect(recordsOf(world, 'socket error')).toEqual([]);
  });

  it('[F10] an ended solo demo leaves no timer either', async () => {
    const world = await startListening();
    const before = world.scheduler.pendingCount();
    const terminal = await dial(world);
    await settle(world, terminal);
    terminal.press('1');
    await pass(world, 1_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.welcome, WORDS.soloStarted]);
    terminal.drop();
    await logged(world, 'typed call ended');
    await settle(world);
    expect(world.scheduler.pendingCount()).toBe(before + 1);
  });

  it('[T15] nothing that comes after an unreadable frame is handled', async () => {
    const world = await startListening();
    const { terminal, lane } = await linkedCall(world, 'Lane A');
    await types(world, terminal, ASK_ONE_COFFEE);
    await settle(world, terminal);
    terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
    await pass(world, GUARD_MS, terminal);
    // Armed: a 1 alone would send the request.
    terminal.sendRaw('{"type":"keys","keys":["1"],"note":"x"}');
    terminal.press('1');
    expect(await terminal.closed).toEqual(unreadable);
    await settle(world);
    expect(cardsIn(lane.messages)).toEqual([]);
  });

  it('[F10] a call can be dialled again after one ended, and gets a number and a handle of its own', async () => {
    const world = await startListening();
    for (let count = 1; count <= 3; count += 1) {
      const terminal = await dial(world);
      await settle(world, terminal);
      expect(terminal.lines()[0]).toEqual({ line: 1, text: WORDS.welcome });
      terminal.hangUp();
      await logged(world, 'typed call ended', count);
    }
    expect(new Set(handlesOf(world)).size).toBe(3);
  });
});

describe('[F10] two typed calls side by side', () => {
  it('[F10] each reaches its own lane alone, and the end of one leaves the other as it was', async () => {
    const world = await startListening();
    const one = await linkedCall(world, 'Lane A');
    const two = await linkedCall(world, 'Lane B');
    const [callOne, callTwo] = handlesOf(world);
    if (callOne === undefined || callTwo === undefined) throw new Error('expected two calls');
    expect(callOne).not.toBe(callTwo);
    expect(world.services.pairing.linkOf(callOne)).not.toEqual(
      world.services.pairing.linkOf(callTwo),
    );

    // Both are read a request; only the second terminal reports it as shown.
    for (const { terminal } of [one, two]) await types(world, terminal, ASK_ONE_COFFEE);
    await settle(world, one.terminal, two.terminal);
    const readback = two.terminal.numberOf(WORDS.coffeeReadback);
    expect(one.terminal.numberOf(WORDS.coffeeReadback)).toBe(readback);
    two.terminal.shown(readback);
    await pass(world, GUARD_MS, one.terminal, two.terminal);
    one.terminal.press('1');
    two.terminal.press('1');
    await settle(world, one.terminal, two.terminal);
    expect(cardsIn(one.lane.messages)).toEqual([]);
    newRequestOn(two.lane);

    one.terminal.drop();
    await logged(world, 'typed call ended');
    await settle(world, two.terminal);
    expect(isLinked(world, one.lane.label)).toBe(false);
    expect(isLinked(world, two.lane.label)).toBe(true);
    two.terminal.fresh();
    two.terminal.say(ASK_COFFEES);
    await settle(world, two.terminal);
    expect(two.terminal.fresh()).toEqual(['Instant coffee. Two packets are on the register.']);
    expect(recordsOf(world, 'typed call ended')).toHaveLength(1);
  });
});
