import type { CashierAction, CashierCapability, LaneMessage } from '@hear-my-cart/server/services';
import { afterEach, describe, expect, it } from 'vitest';

import {
  basketOf,
  finish,
  lineOf,
  seamRequest,
  startWorld,
  type RegisterWorld,
} from '../../../apps/server/src/register/ws/test-support.js';
import { laneState, laneWithSample } from './t15-support.js';

/*
 * A right that was made up. The simulated cashier of a solo demo has a right of its own kind, for its
 * own basket, and it never names a lane. Here one is forged that does, and is handed to the adapter
 * that writes to staffed lanes. That a real solo right, which names no lane, is refused there is
 * tested beside the solo module.
 */

afterEach(finish);

/** Every kind of action, on a lane that has the sample bill and one delivered card. */
async function target(world: RegisterWorld) {
  const { lane } = await laneWithSample(world);
  const { requestId, generation, requestVersion } = await seamRequest(world, lane, {
    sku: 'COF-I',
    proposal: { kind: 'remove' },
  });
  const { lineId, version } = lineOf(world, lane, 'RIC');
  const card = { generation, requestId, requestVersion };
  const line = { generation, lineId, expectedLineVersion: version };
  const actions: readonly CashierAction[] = [
    { type: 'Heartbeat' },
    { type: 'Scan', generation, sku: 'TEA' },
    { type: 'SetQuantity', ...line, absoluteQuantity: 7 },
    { type: 'ApplyRiceOffer', ...line },
    { type: 'IssueCode', generation },
    { type: 'CardRendered', ...card },
    { type: 'ApplyRequest', ...card },
    { type: 'Discuss', ...card },
    { type: 'Decline', ...card },
    { type: 'End', generation, state: 'SCANNING' },
    { type: 'Reset', generation },
  ];
  return { lane, actions };
}

describe('[T15] a forged right to act on a staffed lane', () => {
  it('[T15] a right of the solo kind that names the lane is refused for every action, and the lane is unchanged; the lane’s own right is taken', async () => {
    // A lane for each control below.
    const world = await startWorld({ env: { LANES_PER_IP_PER_WINDOW: '50' } });
    const { lane, actions } = await target(world);
    const { id: basketId, generation } = basketOf(world, lane);
    const forged = [
      { kind: 'solo', lane },
      { kind: 'solo', lane, scope: { basketId, generation } },
    ] as unknown as CashierCapability[];

    const before = laneState(world, lane);
    const messages: LaneMessage[] = [];
    world.services.bus.subscribeLane(lane, (message) => messages.push(message));
    const taken: string[] = [];
    for (const capability of forged) {
      for (const action of actions) {
        const { outcome } = await world.services.cashier.act(capability, action);
        await world.scheduler.advanceByAsync(0);
        if (outcome !== 'rejected') taken.push(`${action.type}: ${outcome}`);
      }
    }
    expect(taken).toEqual([]);
    expect(laneState(world, lane)).toBe(before);
    expect(messages).toEqual([]);

    // The control: with the lane's own right each kind of action is taken on such a lane.
    const refused: string[] = [];
    for (const index of actions.keys()) {
      const own = await target(world);
      const action = own.actions[index];
      if (action === undefined) throw new Error('expected the action');
      const result = await world.services.cashier.act({ kind: 'lane', lane: own.lane }, action);
      if (result.outcome !== 'applied') refused.push(`${action.type}: ${JSON.stringify(result)}`);
    }
    expect(refused).toEqual([]);
  });
});
