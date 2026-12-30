import { describe, expect, it } from 'vitest';

import {
  KINDS,
  askForOne,
  askToWithdraw,
  asksAgain,
  type Kind,
} from '../staffed/t06-spoken-support.js';
import {
  FRAMES,
  YES_COUNTS_MS,
  YES_MS,
  play,
  questionSent,
  type At,
} from '../staffed/t06-yes-by-time-support.js';
import {
  BRISK_WORD_MS,
  NUMBER_A,
  RECEIVED,
  SENDING,
  openShop,
  startDemo,
  type Caller,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * When a spoken yes counts in a solo demo, which is the call that a judge makes (docs/TEST_PLAN.md,
 * T06; docs/FEATURES.md, sections 6.5 and 6.8). First with the cards that the simulated cashier was
 * shown, on calls whose playback tracker the test tells: it reports no pieces, so the time counts
 * from the end of the whole message. Then on the app the server runs with the event tracker, by what
 * the caller hears.
 */

interface Asked {
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  readonly kind: Kind;
}

/** The question was heard to its end, and its guard window is over just now. */
async function atTheMoment(kind: Kind): Promise<Asked> {
  const shop = await openShop();
  const { world } = shop;
  const caller = await startDemo(shop, NUMBER_A);
  caller.wordMs = BRISK_WORD_MS;
  await askForOne(world, caller);
  await caller.hearReadbackOut();
  if (kind === 'withdrawal') {
    expect(await caller.press('1')).toEqual([SENDING]);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([RECEIVED]);
    await askToWithdraw(caller);
    await caller.hearReadbackOut();
  }
  expect(caller.heard()).toEqual([]);
  return { world, caller, demo: shop.demoOf(caller), kind };
}

const statusesOf = ({ demo }: Asked): string[] => demo.cards.map(({ status }) => status);
const requestsOf = ({ demo }: Asked): number =>
  new Set(demo.cards.map(({ requestId }) => requestId)).size;

describe.each(KINDS)('[T06] a %s in a solo demo: a yes with no sign of its beginning', (kind) => {
  it('[T06] 3,119 ms after the guard window it does nothing, and the question comes again', async () => {
    const asked = await atTheMoment(kind);
    const before = statusesOf(asked);
    await asked.world.pass(YES_MS - 1);
    expect(asksAgain(await asked.caller.say('Yes.'), kind)).toBe(true);
    expect(statusesOf(asked)).toEqual(before);
    // A yes to the new reading counts by the same time.
    await asked.caller.hearReadbackOut();
    await asked.world.pass(YES_MS);
    await asked.caller.say('Yes.');
    expect(requestsOf(asked)).toBe(1);
    expect(statusesOf(asked).filter((status) => status === 'WITHDRAWN')).toHaveLength(
      kind === 'draft' ? 0 : 1,
    );
  });

  it('[T06] 3,120 ms after the guard window it counts once', async () => {
    const asked = await atTheMoment(kind);
    await asked.world.pass(YES_MS);
    await asked.caller.say('Yes.');
    await asked.caller.say('Yes.');
    expect(requestsOf(asked)).toBe(1);
    expect(statusesOf(asked).filter((status) => status === 'WITHDRAWN')).toHaveLength(
      kind === 'draft' ? 0 : 1,
    );
  });
});

describe('[T06] a request in a solo demo on the real app with the event tracker', () => {
  const counts = YES_COUNTS_MS['every sentence'];
  const yes = (at: number): At => ({ at, frame: FRAMES.yes });

  it.each([1_550, 2_000, 2_250])(
    '[T06] a yes %i ms after the end of the message, with its only sign 2 ms before its words or with none, sends it once',
    async (after) => {
      for (const signs of [[], [{ at: after - 2, frame: FRAMES.callerBegins }]]) {
        const call = await questionSent('draft', { demo: true });
        await play(call, [...signs, yes(after)]);
        expect(call.caller.lines().filter((line) => line === SENDING)).toHaveLength(1);
      }
    },
  );

  it('[T06] a yes one millisecond too early sends nothing, and the question comes again', async () => {
    const early = await questionSent('draft', { demo: true });
    expect(asksAgain(await play(early, [yes(counts - 1)]), 'draft')).toBe(true);
    expect(early.caller.lines()).not.toContain(SENDING);

    const inTime = await questionSent('draft', { demo: true });
    expect(await play(inTime, [yes(counts)])).toContain(SENDING);
  });
});
