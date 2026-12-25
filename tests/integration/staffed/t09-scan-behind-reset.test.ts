import { describe, expect, it } from 'vitest';

import { commandRefusalText } from '../../../apps/web/src/components/refusals/refusals.js';
import {
  INITIAL_REGISTER_STATE,
  reduceRegister,
  type RegisterInput,
} from '../../../apps/web/src/state/reducer.js';
import { APPLIED, ITEMS, openWorld } from './helpers/index.js';

/*
 * A scan that the server reads while a Reset still waits in the lane's queue, from the register
 * socket to the words on the page: the frames the server sent, in their order, go through the page's
 * own reducer. A slow scan sent first holds the queue while the clock stands still, so the order does
 * not depend on how the network joins the frames.
 */

const BASKET_CLOSED = { outcome: 'rejected', reason: 'basketClosed' } as const;

describe('[F09] a scan that waited behind a Reset', () => {
  it('[F09] is refused after the new basket arrived, and the page says that its basket was replaced, not that the basket is closed', async () => {
    const world = await openWorld();
    const cashier = await world.openLane('sample');
    const before = cashier.received().length;
    const old = cashier.bill();

    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_000 });
    const slow = cashier.post(cashier.commands.scan(ITEMS.coffee));
    await world.settle();
    world.clearFaults(cashier);
    const reset = cashier.post(cashier.commands.reset());
    const scan = cashier.post(cashier.commands.scan(ITEMS.tea));
    // The server has read all three, and none is done: the Reset and the scan wait in the queue.
    await cashier.sync();
    expect(cashier.received().length, 'nothing was sent back yet').toBe(before);

    await world.pass(1_000);
    expect(slow.result()).toEqual(APPLIED);
    expect(reset.result()).toEqual(APPLIED);
    expect(scan.result()).toEqual(BASKET_CLOSED);

    const frames = cashier.received().map(({ frame }) => frame);
    const newBasketAt = frames.findIndex(
      (frame) => frame.type === 'Snapshot' && frame.basket.generation === old.generation + 1,
    );
    const answerAt = frames.findIndex(
      (frame) => frame.type === 'Ack' && frame.actionId === scan.actionId,
    );
    expect(newBasketAt, 'the new basket came').toBeGreaterThanOrEqual(before);
    expect(answerAt, 'the answer to the scan came after it').toBeGreaterThan(newBasketAt);

    // The page: the three commands were sent when the first `before` frames had arrived.
    const receivedAt = world.scheduler.now();
    const events = frames.map((event): RegisterInput => ({ type: 'event', event, receivedAt }));
    const inputs: readonly RegisterInput[] = [
      { type: 'connecting' },
      ...events.slice(0, before),
      ...[slow, reset, scan].map(({ actionId, command }): RegisterInput => ({
        type: 'sent',
        actionId,
        command,
      })),
      ...events.slice(before),
    ];
    const { view } = inputs.reduce(reduceRegister, INITIAL_REGISTER_STATE);

    expect(view.phase).toBe('live');
    expect(view.basket).toMatchObject({ generation: old.generation + 1, state: 'SCANNING' });
    expect(view.recent.map(({ result }) => result)).toEqual([APPLIED, APPLIED, BASKET_CLOSED]);
    const refusal = view.refusals.scan;
    if (refusal === undefined) throw new Error('The page shows no refused scan.');
    expect(refusal).toMatchObject({ actionId: scan.actionId, reason: 'basketClosed' });
    expect(commandRefusalText(view.catalog, refusal, view.basket)).toBe(
      'Scan Tea, 250 g was refused: this basket was already replaced by a new one.',
    );
  });
});
