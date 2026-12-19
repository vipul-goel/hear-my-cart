import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  NO_BREAD,
  ONE_COFFEE,
  UNCERTAIN_LINE,
  askAndSend,
  expectUntouched,
  expired,
  markLane,
  openTwoLanes,
} from './helpers/index.js';

/*
 * A cashier who does nothing while a call is linked to the lane (docs/TEST_PLAN.md T01;
 * docs/FEATURES.md sections 7.5 and 8, "Sessions and lanes"; docs/EDGE_CASES.md EC-PAIR-28 and
 * EC-PAIR-29). An idle session ends after 30 minutes, with a warning 2 minutes before, but the idle
 * timer does not run while a call is linked.
 */

const MINUTE = 60_000;
const WARNING_AFTER_MS = 28 * MINUTE;
const IDLE_MS = 30 * MINUTE;
/** A request nobody decides on expires this long after it was sent (section 7.5). */
const REQUEST_EXPIRY_MS = 120_000;

const TOTAL_OF_A = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_OF_B = 'Your current total is five hundred twenty rupees.';

describe('[T01] an idle cashier with a linked call', () => {
  it('[T01] past 30 idle minutes a linked lane has no warning and keeps its session, its link and an open request, which still expires two minutes after it was sent; a lane with no call is warned at 28 minutes and ends at 30; the other linked lane stays as it was [EC-PAIR-28, EC-PAIR-29]', async () => {
    const { world, a, b } = await openTwoLanes();
    const markOfB = markLane(world, b);
    const link = world.services.pairing.linkOf(a.caller.handle);
    expect(link).toMatchObject({ lane: a.cashier.lane });
    const alone = await world.openLane('empty');
    const idleSince = world.scheduler.now();

    await world.passUntil(idleSince + WARNING_AFTER_MS - 1);
    expect(alone.sessionExpiresAt()).toBeNull();
    await world.pass(1);
    expect(alone.sessionExpiresAt()).toBe(idleSince + IDLE_MS);

    // The caller sends a request after 29 minutes. The cashier does nothing about it.
    await world.passUntil(idleSince + 29 * MINUTE);
    const card = await askAndSend(world, a, ONE_COFFEE);
    const sentAt = world.scheduler.now();
    await a.caller.hearOut();
    expect(card.status).toBe('DELIVERED');

    // The lane with no call is there one millisecond before the 30 minutes and gone at them.
    await world.passUntil(idleSince + IDLE_MS - 1);
    expect(world.scheduler.now()).toBe(idleSince + IDLE_MS - 1);
    expect(alone.connected).toBe(true);
    expect(world.services.store.hasLane(alone.lane)).toBe(true);
    await world.pass(1);
    expect(alone.connected).toBe(false);
    expect(alone.closed).toMatchObject({ code: 4001 });
    expect(world.services.store.hasLane(alone.lane)).toBe(false);
    expect(a.cashier.connected).toBe(true);
    expect(a.cashier.card()).toEqual(card);

    // Past the 30 minutes the request and its card are as they were.
    await world.passUntil(sentAt + REQUEST_EXPIRY_MS - 1);
    expect(world.scheduler.now()).toBeGreaterThan(idleSince + IDLE_MS);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card()).toEqual(card);

    // Then its own rule applies, which has nothing to do with the session.
    await world.pass(1);
    expect(a.caller.heard()).toEqual([expired('instant coffee')]);
    await a.caller.hearOut();
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'EXPIRED',
      expiredReason: 'timeout',
      actions: [],
    });

    expect(a.cashier.framesOf('SessionWarning')).toEqual([]);
    expect(a.cashier.connected).toBe(true);
    expect(world.services.pairing.linkOf(a.caller.handle)).toEqual(link);
    expect(a.cashier.pairing()?.status).toBe('linked');
    expect(await a.caller.press('3')).toEqual([TOTAL_OF_A]);
    // The session still lets the same browser in, and the cashier can work on.
    const tab = await a.cashier.openTab();
    expect(tab.bill().totalPaise).toBe(114_000);

    expectUntouched(markOfB, a);
    expect(await b.caller.press('3')).toEqual([TOTAL_OF_B]);
  });

  it('[T01] a request that waits for the register for more than 30 idle minutes keeps its card, and the lane keeps its session and its call, with no warning [EC-PAIR-29]', async () => {
    const { world, a, b } = await openTwoLanes();
    const markOfB = markLane(world, b);
    const link = world.services.pairing.linkOf(a.caller.handle);
    expect(link).toMatchObject({ lane: a.cashier.lane });

    // Approved, and the register never answers: the one open state that has no time limit.
    world.setCommitFault(a.cashier, { kind: 'lost' });
    await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    expect(await a.cashier.approve()).toEqual(APPLIED);
    const idleSince = world.scheduler.now();
    await world.pass(10_000);
    expect(a.caller.heard()).toEqual([APPROVED_WAITING, UNCERTAIN_LINE]);
    await a.caller.hearEverythingOut();
    const open = a.cashier.card();
    expect(open.status).toBe('UNCERTAIN');

    await world.passUntil(idleSince + IDLE_MS + MINUTE);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card()).toEqual(open);
    expect(a.cashier.framesOf('SessionWarning')).toEqual([]);
    expect(a.cashier.connected).toBe(true);
    expect(world.services.pairing.linkOf(a.caller.handle)).toEqual(link);
    expect(a.cashier.pairing()?.status).toBe('linked');
    expect(await a.caller.press('3')).toEqual([TOTAL_OF_A]);

    expectUntouched(markOfB, a);
    expect(await b.caller.press('3')).toEqual([TOTAL_OF_B]);
  });
});
