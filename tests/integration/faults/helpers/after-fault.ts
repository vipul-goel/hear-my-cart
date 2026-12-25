import type { RequestCard } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  DISCUSS_LINE,
  ONE_COFFEE,
  UNCERTAIN_LINE,
  askAndSend,
  isOpenCard,
  type Caller,
  type Cashier,
  type Party,
  type World,
} from '../../staffed/helpers/index.js';

/*
 * What the fault tests share: a request brought into each state it can be open in, and the checks of
 * what a fault leaves behind. "Half alive" is a call that is over while its lane still counts it as
 * linked, a lane that is free while a card of the caller who left can still be approved, or a timer
 * that goes on for a call that is gone. Each check looks at the call, the lane and the request, and
 * they must tell the same story.
 */

/** Every state in which a request is open. */
export const OPEN_STATES = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
] as const;
export type OpenState = (typeof OPEN_STATES)[number];

/** The states in which the cashier has approved, so that a change may be on its way. */
export function isApproved(state: RequestCard['status']): boolean {
  return state === 'APPROVED_PENDING' || state === 'UNCERTAIN';
}

/**
 * How long after the approval the register makes the change, in `openRequestIn`: long after the ten
 * seconds in which an approved request turns uncertain.
 */
export const COMMIT_DELAY_MS = 20_000;

/** How long after the approval a request with no result turns uncertain (docs/FEATURES.md, F06). */
export const UNCERTAIN_AFTER_MS = 10_000;

/**
 * The caller asks for one coffee instead of two and sends it, and the request is brought into this
 * state. Everything said on the way was checked and heard out. An approved change is held back for
 * `COMMIT_DELAY_MS`. Gives the server's time of the approval, or null when there was none.
 */
export async function openRequestIn(
  world: World,
  party: Party,
  state: OpenState,
): Promise<number | null> {
  const { cashier, caller } = party;
  if (state === 'QUEUED') cashier.receipts = 'manual';
  await askAndSend(world, party, ONE_COFFEE);
  await caller.hearOut();
  if (state === 'DISCUSS') {
    expect(await cashier.discuss()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([DISCUSS_LINE]);
    await caller.hearOut();
  }
  let approvedAt: number | null = null;
  if (isApproved(state)) {
    world.setCommitFault(cashier, { kind: 'delay', delayMs: COMMIT_DELAY_MS });
    approvedAt = world.scheduler.now();
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
  }
  if (state === 'UNCERTAIN' && approvedAt !== null) {
    await world.passUntil(approvedAt + UNCERTAIN_AFTER_MS);
    expect(caller.heard()).toEqual([APPROVED_WAITING, UNCERTAIN_LINE]);
  }
  expect(caller.heard()).toEqual([]);
  expect(cashier.card().status).toBe(state);
  return approvedAt;
}

/** The lines the end of one call leaves in the log: the relay's, the session's and the services'. */
const TEARDOWN_LINES = ['relay call ended', 'the call session ended', 'call torn down'] as const;

/** How often the end of this call was handled, by the relay, by its session and by the services. */
export function teardownsOf(world: World, { handle }: Caller): number[] {
  const records = world.capture.records().filter(({ call }) => call === handle);
  return TEARDOWN_LINES.map((line) => records.filter(({ msg }) => msg === line).length);
}

/** The call is up and linked to this lane, and the services, the lane and its register agree. */
export function expectLinked(world: World, { cashier, caller }: Party): void {
  const { pairing } = world.services;
  expect(caller.relay.closeInfo(), 'the relay socket is open').toBeNull();
  expect(caller.ended(), 'the server has not ended the call').toBe(false);
  expect(teardownsOf(world, caller), 'the end of the call was not handled').toEqual([0, 0, 0]);
  expect(pairing.linkOf(caller.handle)?.lane, 'the lane the call is linked to').toBe(cashier.lane);
  expect(pairing.callPairing(caller.handle).state).toBe('linked');
  expect(pairing.laneView(cashier.lane)?.state.status).toBe('linked');
  expect(cashier.pairing()?.status, 'what the register shows').toBe('linked');
}

/**
 * The call is over, and nothing counts it as up: its socket is closed and its end was handled once;
 * no service links it to a lane; its lane waits for nobody; and no request that the cashier had not
 * approved can still be acted on. A request that was approved may stay open, to be settled.
 */
export function expectOver(world: World, { cashier, caller }: Party): void {
  const { pairing, requests } = world.services;
  expect(caller.relay.closeInfo(), 'the relay socket is closed').not.toBeNull();
  expect(teardownsOf(world, caller), 'the end of the call was handled once').toEqual([1, 1, 1]);
  expect(caller.heard(), 'nothing is said on a call that is over').toEqual([]);
  expect(pairing.linkOf(caller.handle)).toBeNull();
  expect(pairing.callPairing(caller.handle).state).toBe('unpaired');
  const view = pairing.laneView(cashier.lane);
  expect(view?.state.status, 'the lane').not.toBe('linked');
  expect(view?.offer, 'no caller waits to be accepted').toBeNull();

  const open = requests.openCards(cashier.lane);
  for (const card of open) expect(isApproved(card.status), card.status).toBe(true);
  if (!cashier.connected) return;
  expect(cashier.pairing()?.status, 'what the register shows').not.toBe('linked');
  expect(cashier.offer()).toBeNull();
  expect(cashier.cards().filter(isOpenCard), 'the open cards on the register').toEqual(open);
  for (const card of cashier.cards()) {
    if (!isApproved(card.status))
      expect(card.actions, `the controls of ${card.status}`).toEqual([]);
  }
}

/**
 * The longest the server keeps anything of a call that is over: ten minutes, for its identifier, so
 * that a late callback finds it ended, and for the caller's attempts at a code. It also bounds every
 * window in which a line, a notice or the expiry of a request could still be waiting.
 */
const LONGEST_MEMORY_MS = 600_000;

/** Lets everything the server remembers for a while run out, then gives how many timers it has. */
export async function timersAtRest(world: World): Promise<number> {
  await world.pass(LONGEST_MEMORY_MS + 1_000);
  return world.scheduler.pendingCount();
}

/** The changes of this lane's register beyond the ones that made its bill. */
export function writesSince(cashier: Cashier, before: number): number {
  return cashier.writes().length - before;
}
