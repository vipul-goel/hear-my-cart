import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  ITEMS,
  NO_REQUEST_SENT,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  askAndSend,
  expectNothingCrossed,
  expectUntouched,
  markLane,
  openParty,
  openTwoLanes,
  type RegisterCommand,
} from './helpers/index.js';

/*
 * The service restarts under two linked calls (docs/TEST_PLAN.md, T14; docs/FEATURES.md, F08 and
 * criterion 8; docs/EDGE_CASES.md, EC-CALL-11 and EC-CALL-18): a second server is given every value
 * the first one handed out, and must know none of them.
 */

/** The platform's answer to its callback, word for word: the line, then the end of the call. */
const PAIR_AGAIN_ANSWER =
  /<Response>\s*<Say>This call lost its connection to the service, so it will end now\. To carry on, call again and ask the cashier for a new code\.<\/Say>\s*<Hangup\s*\/>\s*<\/Response>\s*$/;

const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const TOTAL_520 = 'Your current total is five hundred twenty rupees.';

describe('[T14] the service restarts', () => {
  it('[T14] the new server has no lane and no call: the old cookies, relay tokens, code and card are refused, the dropped callers are told to call again for a new code, and new lanes and calls hear their own bills alone [EC-CALL-11, EC-CALL-18]', async () => {
    const { world, a, b } = await openTwoLanes();
    const card = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    const spare = await world.openLane('empty');
    expect(await spare.issueCode()).toEqual(APPLIED);
    const code = spare.code();
    const { commands } = a.cashier;
    const kept: readonly RegisterCommand[] = [
      commands.applyRequest(card),
      commands.discuss(card),
      commands.decline(card),
      commands.cardRendered(card),
      commands.setQuantity(ITEMS.coffee, 5),
    ];

    const next = await world.restart();
    for (const { cashier, caller } of [a, b]) {
      expect(caller.relay.closeInfo(), 'the relay socket dropped').not.toBeNull();
      expect(next.services.store.current(cashier.lane)).toBeNull();
      expect(next.services.pairing.linkOf(caller.handle)).toBeNull();
      expect(await next.presentCookie(cashier.cookie)).toMatchObject({
        accepted: false,
        frames: [],
      });
      expect(await next.presentRelay(caller.credentials)).toMatchObject({
        refusedStatus: null,
        close: { code: 1008 },
        lines: [],
      });
      const answer = await caller.reportDropped(next.origin);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatch(PAIR_AGAIN_ANSWER);
      expect(caller.heard(), 'nothing more on the old socket').toEqual([]);
    }

    // The same shoppers call again; the old code still opens nothing.
    const again = await next.dial(NUMBER_A);
    expect(await again.press('2')).toEqual([CODE_PROMPT]);
    expect(await again.press(code)).toEqual([CODE_NOT_ACCEPTED]);
    const first = await openParty(next, NUMBER_C);
    const second = await openParty(next, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
    const other = markLane(next, second);
    expect(first.cashier.cards()).toEqual([]);

    const bill = first.cashier.bill();
    expect(bill.generation, 'so the generation alone refuses nothing').toBe(card.generation);
    for (const command of kept) {
      expect((await first.cashier.act(command)).outcome, command.type).toBe('rejected');
    }
    expect(first.cashier.bill()).toEqual(bill);
    expect(await first.caller.press('3')).toEqual([TOTAL_1140]);
    await first.caller.hearOut();
    expect(await first.caller.press('6')).toEqual([NO_REQUEST_SENT]);
    await first.caller.hearOut();
    expect(await first.cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(await first.caller.press('3')).toEqual([TOTAL_900]);
    await next.pass(30_000);
    expect(first.caller.heard()).toEqual([]);
    expectUntouched(other, first);
    expect(await second.caller.press('3')).toEqual([TOTAL_520]);
    expectNothingCrossed(next, second, first);
  });
});
