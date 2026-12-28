import { describe, expect, it } from 'vitest';

import {
  NOTHING_WAITING,
  SAMPLE,
  expectTotal,
  openShop,
  sendInDemo,
  startDemo,
} from '../solo/helpers/index.js';
import {
  APPLIED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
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
  expectNothingCrossed,
  expectUntouched,
  laneReadback,
  markLane,
  openParty,
  openTwoLanes,
  openWorld,
  totalLine,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import { OPEN_STATES, expectLinked, openRequestIn, type OpenState } from './helpers/after-fault.js';
import { PAIR_AGAIN_ANSWER } from './helpers/platform-answer.js';

/*
 * The service restarts (docs/TEST_PLAN.md, T14; docs/FEATURES.md, F08 and criterion 8;
 * docs/EDGE_CASES.md, EC-CALL-11 and EC-CALL-18) with a request in each state it can be in, with a
 * pairing half done, and under a solo call. The new server is given every value the old one handed
 * out, and every command the old register sent, under the very action ID it had. Nothing of it may
 * be known: no session, lane, code, offer, request, relay token or action ID.
 *
 * tests/integration/staffed/t14-restart.test.ts has the restart with a delivered request seen from
 * both lanes; here the state of the request, the pairing and the old action IDs are what varies.
 */

/** The caller asked, and the readback was heard out: a 1 would send the request. */
type RequestState = OpenState | 'read back';

/** The new server knows neither this lane nor this call, before anything is presented to it. */
function expectUnknown(next: World, { cashier, caller }: Party): void {
  const { store, requests, pairing } = next.services;
  const { id: basketId, generation } = cashier.bill();
  expect(store.hasLane(cashier.lane), 'the lane').toBe(false);
  expect(store.current(cashier.lane), 'its bill').toBeNull();
  expect(store.snapshot({ basketId, generation }), 'its basket').toBeNull();
  expect(requests.openCards(cashier.lane), 'its cards').toEqual([]);
  for (const { requestId } of cashier.cards()) {
    expect(requests.request({ basketId, generation }, requestId), 'its request').toBeNull();
  }
  expect(pairing.laneView(cashier.lane), 'its pairing').toBeNull();
  expect(pairing.linkOf(caller.handle), 'the link of the call').toBeNull();
}

/** The old session cookie and relay token open nothing, and the caller is told to call again. */
async function expectRefused(next: World, { cashier, caller }: Party): Promise<void> {
  expect(caller.relay.closeInfo(), 'the relay socket dropped').not.toBeNull();
  expect(await next.presentCookie(cashier.cookie), 'the old session').toMatchObject({
    accepted: false,
    frames: [],
  });
  expect(await next.presentRelay(caller.credentials), 'the old relay token').toMatchObject({
    close: { code: 1008 },
    lines: [],
  });
  const answer = await caller.reportDropped(next.origin);
  expect(answer.status).toBe(200);
  expect(answer.body).toMatch(PAIR_AGAIN_ANSWER);
  expect(caller.heard(), 'nothing more on the old socket').toEqual([]);
}

describe('[T14] the service restarts with a request in every state', () => {
  it.each<RequestState>(['read back', ...OPEN_STATES])(
    '[T14] a request %s: the new server knows nothing of the lane, the call or the request; every command of the old register is refused under the action ID it had, and those IDs are free for new commands; the change that was on its way reaches no bill, and the next call starts clean [EC-CALL-11]',
    async (state) => {
      const { world, a, b } = await openTwoLanes();
      if (state === 'read back') {
        await askFor(world, a, ONE_COFFEE);
        await a.caller.hearReadbackOut();
      } else {
        await openRequestIn(world, a, state);
      }
      expectLinked(world, a);
      const old = a.cashier.sent().filter(({ type }) => type !== 'Heartbeat');
      expect(old.length).toBeGreaterThan(0);

      const next = await world.restart();
      for (const party of [a, b]) {
        expectUnknown(next, party);
        await expectRefused(next, party);
      }

      const fresh = await openParty(next, NUMBER_C);
      const second = await openParty(next, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
      const other = markLane(next, second);
      const { cashier, caller } = fresh;
      expect(cashier.cards(), 'no card of the time before').toEqual([]);
      const bill = cashier.bill();
      expect(bill.generation, 'so the generation alone refuses nothing').toBe(
        a.cashier.bill().generation,
      );
      for (const { actionId, ...command } of old) {
        const answer = await cashier.post(command, { actionId }).done();
        await next.settle();
        expect(answer.outcome, command.type).toBe('rejected');
      }
      expect(cashier.bill(), 'no old command changed the new bill').toEqual(bill);
      expect(cashier.cards()).toEqual([]);
      expectLinked(next, fresh);

      for (const [key, line] of [
        ['1', NOTHING_HERE],
        ['6', NO_REQUEST_SENT],
        ['3', totalLine(114_000)],
      ] as const) {
        expect(await caller.press(key), `the key ${key}`).toEqual([line]);
        await caller.hearOut();
      }
      // The new server has a clock of its own, so no timer of the old one can fire here. The wait
      // catches what the new server would do later because of an old command, token or code it was
      // given above: a notice, an expiry or a change. A request waits 120 seconds for its approval.
      await next.pass(130_000);
      expect(caller.heard(), 'nothing of the time before is said').toEqual([]);
      expect(cashier.bill()).toEqual(bill);

      expectUntouched(other, fresh);
      expectNothingCrossed(next, second, fresh);

      // No record of these IDs is left: on a lane that has not seen them, each takes a new command.
      const spare = await next.openLane();
      for (const [index, { actionId }] of old.entries()) {
        const command = spare.commands.setQuantity(ITEMS.coffee, index + 3);
        expect(await spare.post(command, { actionId }).done(), 'an ID not in use').toEqual(APPLIED);
        await next.settle();
      }
      expect(spare.quantityOf(ITEMS.coffee)).toBe(old.length + 2);
    },
  );
});

describe('[T14] the service restarts while callers are being paired', () => {
  it('[T14] a code on the screen, one a caller has entered, and a caller who waits to be accepted: the new server takes none of the codes and not the late Accept, and pairs a shopper with a code of its own [EC-CALL-11]', async () => {
    const world = await openWorld();
    const shown = await world.openLane('empty');
    expect(await shown.issueCode()).toEqual(APPLIED);

    const entered = await world.openLane('empty');
    expect(await entered.issueCode()).toEqual(APPLIED);
    const reading = await world.dial(NUMBER_A);
    expect(await reading.press('2')).toEqual([CODE_PROMPT]);
    const enteredCode = entered.code();
    expect(await reading.press(enteredCode)).toEqual([laneReadback(entered.lane)]);

    const waited = await world.openLane('empty');
    expect(await waited.issueCode()).toEqual(APPLIED);
    const waiting = await world.dial(NUMBER_B);
    expect(await waiting.press('2')).toEqual([CODE_PROMPT]);
    const waitedCode = waited.code();
    expect(await waiting.press(waitedCode)).toEqual([laneReadback(waited.lane)]);
    expect(await waiting.press('1')).toEqual([WAITING_FOR_CASHIER]);
    const accept = waited.commands.acceptPair();

    const next = await world.restart();
    for (const party of [
      { cashier: entered, caller: reading },
      { cashier: waited, caller: waiting },
    ]) {
      expectUnknown(next, party);
      await expectRefused(next, party);
    }

    const cashier = await next.openLane();
    expect((await cashier.act(accept)).outcome, 'the old offer').toBe('rejected');
    // Two wrong codes of a call leave it the third.
    const caller = await next.dial(NUMBER_A);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await caller.press(enteredCode)).toEqual([CODE_NOT_ACCEPTED]);
    expect(await caller.press(waitedCode)).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    await caller.hangUp();
    const other = await next.dial(NUMBER_B);
    expect(await other.press('2')).toEqual([CODE_PROMPT]);
    expect(await other.press(shown.code())).toEqual([CODE_NOT_ACCEPTED]);
    expect(cashier.pairing()?.status).not.toBe('linked');
    expect(cashier.offer()).toBeNull();

    const party = await next.pair(cashier, await next.dial(NUMBER_C));
    await party.caller.hearEverythingOut();
    expectLinked(next, party);
    expect(await party.caller.press('3')).toEqual([totalLine(114_000)]);
  });
});

describe('[T14] the service restarts under a solo call', () => {
  it('[T14] with a request sent in the demo: the old relay token opens nothing, the caller is told to call again, and a new demo starts from the sample bill with nothing waiting for the simulated cashier [EC-CALL-11, EC-CALL-18]', async () => {
    const before = await openShop();
    await startDemo(before, NUMBER_A);
    const caller = await startDemo(before, NUMBER_B);
    await sendInDemo(before, caller, ONE_COFFEE);
    const demo = before.demoOf(caller);
    await before.world.close();
    expect(caller.relay.closeInfo(), 'the relay socket dropped').not.toBeNull();
    expect(demo.bill(), 'the demo went with its call').toBeNull();

    const after = await openShop();
    const { world } = after;
    expect(after.demos()).toEqual([]);
    expect(await world.presentRelay(caller.credentials)).toMatchObject({
      close: { code: 1008 },
      lines: [],
    });
    const answer = await caller.reportDropped(world.origin);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatch(PAIR_AGAIN_ANSWER);
    expect(after.demos(), 'no demo was started for the old call').toEqual([]);

    const again = await startDemo(after, NUMBER_C);
    await expectTotal(again, SAMPLE);
    expect(await again.press('9')).toEqual([NOTHING_WAITING]);
    await again.hearOut();
    expect(await again.press('6')).toEqual([NO_REQUEST_SENT]);
    expect(after.demoOf(again).cards).toEqual([]);
    expect(demo.cards.at(-1)?.status, 'the old request was not decided').not.toBe('VERIFIED');
  });
});
