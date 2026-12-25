import type { CommandResult } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { CashierAction, CashierCapability } from '../ports.js';
import { COFFEE, LANE_A, LANE_B, TEA, createBench } from './test-support.js';

/*
 * A capability that was not issued for a staffed lane, handed to the staffed register's adapter
 * with that lane's name in it (docs/TEST_PLAN.md, T15 and T02). The types allow no such value, so
 * each one is made by a cast, as a caller that ignores the types would make it.
 */

const APPLIED: CommandResult = { outcome: 'applied' };
const REFUSED: CommandResult = { outcome: 'rejected', reason: 'sessionExpired' };

const asCashier = (value: unknown): CashierCapability => value as CashierCapability;

/** A staffed register with two open lanes, the sample on both and an open request on the first. */
async function staffed() {
  const bench = createBench();
  for (const lane of [LANE_A, LANE_B]) {
    bench.open(lane);
    await bench.loadSample(lane);
  }
  const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
  const { generation, requestId, version: requestVersion } = request;
  const card = { generation, requestId, requestVersion };
  const actions: readonly CashierAction[] = [
    { type: 'Scan', generation, sku: TEA },
    { type: 'ApplyRequest', ...card },
    { type: 'CloseReview', ...card },
    { type: 'CardRendered', ...card },
    { type: 'Ready', generation },
    { type: 'End', generation, state: 'SCANNING' },
    { type: 'Reset', generation },
    { type: 'IssueCode', generation },
    { type: 'Heartbeat' },
  ];
  const seen = (): string =>
    JSON.stringify([LANE_A, LANE_B].map((lane) => [bench.basket(lane), bench.store.current(lane)]));
  return { bench, actions, seen, scope: bench.scope(LANE_A) };
}

describe('[T15] a forged capability at the staffed register', () => {
  it.each([
    ['of the solo kind that names the lane', 'solo'],
    ['of the solo kind, in capitals', 'SOLO'],
    ['of no kind', undefined],
    ['of a kind nobody has', 'manager'],
  ])('[T15] one %s is refused for every action, and nothing changes', async (_name, kind) => {
    const { bench, actions, seen, scope } = await staffed();
    const before = seen();
    const events = bench.eventsOf(LANE_A).length;
    const forged = asCashier({ kind, scope, lane: LANE_A });
    for (const action of actions) {
      expect(await bench.cashier.act(forged, action), action.type).toEqual(REFUSED);
    }
    await bench.settle();
    expect(seen()).toBe(before);
    expect(bench.eventsOf(LANE_A)).toHaveLength(events);
    expect(bench.pairing.calls.filter((call) => call.method === 'issueCode')).toEqual([]);
  });

  it('[T15] the control: the lane’s own capability has each kind of action taken', async () => {
    const { bench, actions } = await staffed();
    for (const type of ['Scan', 'CardRendered', 'ApplyRequest', 'IssueCode', 'Heartbeat']) {
      const action = actions.find((each) => each.type === type);
      if (action === undefined) throw new Error(`expected ${type}`);
      const now = bench.requests.openRequest(bench.scope(LANE_A));
      const asked =
        'requestVersion' in action && now !== null
          ? { ...action, requestVersion: now.version }
          : action;
      expect(await bench.cashier.act({ kind: 'lane', lane: LANE_A }, asked), type).toEqual(APPLIED);
    }
  });
});
