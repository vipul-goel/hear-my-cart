import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CODE_PROMPT,
  ITEMS,
  NOTHING_HERE,
  NO_REQUEST_SENT,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  WAITING_FOR_CASHIER,
  askFor,
  expectUntouched,
  laneReadback,
  markLane,
  openParty,
  openWorld,
  totalLine,
} from '../staffed/helpers/index.js';
import {
  COMMIT_DELAY_MS,
  OPEN_STATES,
  expectLinked,
  expectOver,
  isApproved,
  openRequestIn,
  teardownsOf,
  timersAtRest,
  writesSince,
  type OpenState,
} from './helpers/after-fault.js';
import { PAIR_AGAIN_ANSWER } from './helpers/platform-answer.js';

/*
 * The call's own socket drops while the phone call is up (docs/TEST_PLAN.md, T14; docs/FEATURES.md,
 * F08; docs/EDGE_CASES.md, EC-CALL-15 and EC-CALL-18), in every state a request can be in and while
 * the caller is being paired. The caller is told so by the platform; the call, the lane and the
 * request then agree that the call is over, and no timer of the call is left.
 *
 * tests/integration/staffed/t14-hang-up.test.ts has the same states with the caller hanging up, and
 * a dropped socket with an approved request alone.
 */

describe('[T14] the call’s socket drops while the phone call is up', () => {
  it.each<OpenState | 'read back'>(['read back', ...OPEN_STATES])(
    '[T14] with a request %s: the caller is told to call again for a new code, the call, the lane and the request agree that the call is over, what was approved is settled with one write, no timer is left, and the next shopper on the lane starts clean [EC-CALL-15, EC-CALL-18]',
    async (state) => {
      const world = await openWorld();
      const other = markLane(
        world,
        await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]),
      );
      const cashier = await world.openLane();
      const timersBefore = await timersAtRest(world);
      const a = await world.pair(cashier, await world.dial(NUMBER_A));
      const { caller } = a;
      await caller.hearEverythingOut();
      const writes = cashier.writes().length;

      let approvedAt: number | null = null;
      if (state === 'read back') {
        await askFor(world, a, ONE_COFFEE);
        await caller.hearReadbackOut();
      } else {
        approvedAt = await openRequestIn(world, a, state);
      }
      expectLinked(world, a);
      const card = cashier.cards().at(-1);
      expect(card?.status).toBe(state === 'read back' ? undefined : state);

      const answer = await caller.hangUp('dropped');
      expect(answer?.status).toBe(200);
      expect(answer?.body).toMatch(PAIR_AGAIN_ANSWER);
      expectOver(world, a);
      if (approvedAt === null) {
        expect(cashier.cards().map(({ status }) => status)).toEqual(card ? ['EXPIRED'] : []);
        if (card) expect(cashier.card()).toMatchObject({ expiredReason: 'callEnded', actions: [] });
      } else {
        expect(cashier.card().status, 'approved: it is settled, not expired').toBe(state);
        await world.passUntil(approvedAt + COMMIT_DELAY_MS);
        expect(cashier.card()).toMatchObject({
          status: 'VERIFIED',
          origin: 'COMMAND',
          actions: [],
        });
      }
      const verified = state !== 'read back' && isApproved(state);
      expect(cashier.quantityOf(ITEMS.coffee)).toBe(verified ? 1 : 2);
      expect(writesSince(cashier, writes)).toBe(verified ? 1 : 0);

      expect(await timersAtRest(world), 'the timers of a lane with no call').toBe(timersBefore);
      expectOver(world, a);
      expect(cashier.cards()).toHaveLength(card ? 1 : 0);

      const next = await world.pair(cashier, await world.dial(NUMBER_C));
      await next.caller.hearEverythingOut();
      for (const [key, line] of [
        ['1', NOTHING_HERE],
        ['6', NO_REQUEST_SENT],
        ['3', totalLine(verified ? 90_000 : 114_000)],
      ] as const) {
        expect(await next.caller.press(key), `the key ${key}`).toEqual([line]);
        await next.caller.hearOut();
      }
      expectLinked(world, next);
      expectUntouched(other, a);
    },
  );

  it('[T14] while the cashier is asked to accept the caller: the offer leaves the register, a late Accept links nobody, and the lane pairs the same shopper anew [EC-CALL-18]', async () => {
    const world = await openWorld();
    const cashier = await world.openLane();
    const timersBefore = await timersAtRest(world);
    const caller = await world.dial(NUMBER_A);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    expect(cashier.offer(), 'the register shows the caller').not.toBeNull();
    const accept = cashier.commands.acceptPair();

    const answer = await caller.hangUp('dropped');
    expect(answer?.body).toMatch(PAIR_AGAIN_ANSWER);
    expectOver(world, { cashier, caller });
    expect((await cashier.act(accept)).outcome, 'a late Accept').toBe('rejected');
    expectOver(world, { cashier, caller });
    expect(await timersAtRest(world), 'the timers of a lane with no call').toBe(timersBefore);

    const again = await world.pair(cashier, await world.dial(NUMBER_A));
    await again.caller.hearEverythingOut();
    expectLinked(world, again);
    expect(teardownsOf(world, caller), 'still once').toEqual([1, 1, 1]);
  });
});
