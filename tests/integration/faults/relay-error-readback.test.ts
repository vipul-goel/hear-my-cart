import { describe, expect, it } from 'vitest';

import {
  COFFEE_READBACK,
  NOTHING_HERE,
  OFFER_TOO_EARLY,
  ONE_COFFEE,
  ON_SCREEN,
  REQUEST_CANCELLED,
  SENDING,
  TOO_EARLY,
  TWO_PACKETS_SHOWN,
  askAndSend,
  askFor,
  openTwoLanes,
  playingMs,
  withdrawOffer,
  withdrawn,
  type Caller,
  type World,
} from '../staffed/helpers/index.js';

/*
 * The platform refuses the readback of a request (docs/FEATURES.md, F08: "Speech that could not be
 * sent is queued again."; docs/EDGE_CASES.md, EC-CALL-16). A readback is speech like any other, and
 * without it the caller hears nothing and has no key to press. The offer to withdraw is read by the
 * same rules (EC-CONS-19). When the caller did hear the first reading, they hear it twice, and a 1
 * between the two sends nothing.
 */

/** One platform error, and what the call says to it. */
async function errorOn(world: World, caller: Caller): Promise<string[]> {
  caller.relay.platformError();
  await caller.relay.sync();
  await world.settle();
  return caller.heard();
}

describe('[T12] a platform error while a readback is being sent', () => {
  it('[T12] the readback that could not be sent is read again without a key, and a fresh 1 after it sends one card [EC-CALL-16]', async () => {
    const { world, a } = await openTwoLanes();
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    caller.relay.platformError();
    await caller.relay.sync();
    await world.settle();
    expect(caller.heard(), 'the readback again').toEqual([COFFEE_READBACK]);
    expect(cashier.cards()).toEqual([]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
  });

  it('[T12][T06] after a 2 there is no readback to read again: the line that the request was cancelled is said again, as any line, and a 1 then does nothing [EC-CALL-16]', async () => {
    const { world, a } = await openTwoLanes();
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    expect(await errorOn(world, caller)).toEqual([REQUEST_CANCELLED]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    expect(cashier.cards()).toEqual([]);
  });
});

describe('[T06] a readback the caller hears twice after a platform error', () => {
  it('[T06] the first reading was played after all: a 1 between the two sends no card, and the fresh 1 after the second sends one [EC-CALL-16, EC-CONS-01]', async () => {
    const { world, a } = await openTwoLanes();
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    expect(await errorOn(world, caller)).toEqual([COFFEE_READBACK]);
    expect(caller.playing()).toEqual([COFFEE_READBACK, COFFEE_READBACK]);

    const tracker = world.trackers()?.[0];
    const first = tracker?.sent().find(({ text }) => text === COFFEE_READBACK);
    if (tracker === undefined || first === undefined) throw new Error('no first reading');
    await world.pass(playingMs(COFFEE_READBACK));
    tracker.finish(first.id);
    await world.pass(world.config.timing.consentGuardMs);
    expect(caller.playing(), 'the first reading was heard, the second plays').toEqual([
      COFFEE_READBACK,
    ]);
    expect(await caller.press('1')).toEqual([]);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([TOO_EARLY]);
    expect(cashier.cards(), 'the 1 between the two').toEqual([]);

    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
  });

  it('[T06] the offer to withdraw is read again in the same way: a 1 while it plays again withdraws nothing, and the fresh 1 after it withdraws the request [EC-CALL-16, EC-CONS-19]', async () => {
    const { world, a } = await openTwoLanes();
    const { cashier, caller } = a;
    const card = await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const offer = withdrawOffer('instant coffee');
    expect(await caller.press('6')).toEqual([ON_SCREEN, offer]);
    expect(await errorOn(world, caller)).toEqual([offer]);
    expect(await caller.press('1')).toEqual([]);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([OFFER_TOO_EARLY]);
    expect(cashier.card(), 'the 1 while it plays').toEqual(card);

    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'WITHDRAWN' });
    expect(cashier.cards()).toHaveLength(1);
  });
});
