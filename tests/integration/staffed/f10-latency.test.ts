import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPLIED,
  COFFEE_READBACK,
  NO_BREAD,
  ONE_COFFEE,
  aboutItem,
  askAndSend,
  expectOutcomeOnce,
  openTwoLanes,
} from './helpers/index.js';

/*
 * The two latencies of docs/TRD.md, section 16, over whole calls: what the app's one recorder is
 * given, and that it is given the measure and the milliseconds alone.
 */

const recorder = vi.hoisted(() => ({
  made: 0,
  /** The arguments of every call of `latency`, in order. */
  given: [] as unknown[][],
}));

vi.mock('@hear-my-cart/server/metrics', async (original) => ({
  ...(await original<object>()),
  createMetricsRecorder: () => {
    recorder.made += 1;
    return {
      latency: (...given: unknown[]) => {
        recorder.given.push(given);
      },
    };
  },
}));

beforeEach(() => {
  recorder.made = 0;
  recorder.given = [];
});

afterEach(() => {
  expect(recorder.made, 'one recorder for the app').toBe(1);
});

const ONE_PACKET_NOW = 'Your bill now shows one packet. Your current total is nine hundred rupees.';

describe('[F10] the latencies of a staffed call', () => {
  it('[F10] a spoken request read back after 400 ms gives one reply of 400 ms', async () => {
    const { world, a } = await openTwoLanes();
    recorder.given = [];
    world.model.whenAsked(
      ONE_COFFEE.words,
      aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }), {
        delayMs: 400,
      }),
    );
    expect(await a.caller.say(ONE_COFFEE.words)).toEqual([]);
    await world.pass(399);
    expect(recorder.given).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([COFFEE_READBACK]);
    expect(recorder.given).toEqual([['reply', 400]]);
  });

  it('[F10] an approved request gives one correction, from the register change to the line that tells of it; a declined one gives none', async () => {
    const { world, a } = await openTwoLanes();
    const card = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    recorder.given = [];
    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, ONE_PACKET_NOW);
    expect(recorder.given).toEqual([['correction', world.config.timing.coalesceMs]]);

    const other = await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    recorder.given = [];
    expect(await a.cashier.decline(other)).toEqual(APPLIED);
    expect(a.caller.heard(), 'the decision is told').toHaveLength(1);
    expect(recorder.given).toEqual([]);
  });
});

describe('[F10] the latencies on the app the server runs', () => {
  it('[F10] its phone line gives its recorder the reply to a spoken question', async () => {
    const { world, a } = await openTwoLanes({ app: 'failClosed' });
    recorder.given = [];
    // The model of this app cannot be reached, so the reply comes with the time standing still.
    expect(await a.caller.say('What is my total?'), 'what is said in reply').toHaveLength(1);
    await world.pass(world.config.timing.modelTimeoutMs);
    expect(a.caller.heard()).toEqual([]);
    expect(recorder.given).toEqual([['reply', 0]]);
  });
});
