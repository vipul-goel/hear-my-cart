import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  FEED_LOST,
  ITEMS,
  ONE_COFFEE,
  ON_SCREEN,
  SENDING,
  askAndSend,
  askFor,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  totalLine,
  withdrawOffer,
  type Caller,
  type LaneMark,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import { expectLinked, writesSince } from './helpers/after-fault.js';

/*
 * The platform reports errors during a call (docs/TEST_PLAN.md, T12; docs/FEATURES.md, F08 and
 * criterion 14; docs/EDGE_CASES.md, EC-CALL-16 and EC-CALL-17), over whole staffed calls: speech that
 * could not be sent is queued again, three errors in a row give the feed-loss notice, and neither
 * touches the request, the lane or the link. The call of lane B is linked all the while.
 */

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, other: markLane(world, b) };
}

/** 2 after the offer to withdraw. As built. */
const KEPT_OPEN = 'Nothing was sent. Your request was not withdrawn and is still open.';

/** What the platform says went wrong. No word of it may reach the log. */
const DESCRIPTION = 'a marmalade of refused syllables';

/** So many error messages one straight after another, and what the call says to them. */
async function errorsOf(world: World, caller: Caller, count: number): Promise<string[]> {
  for (let sent = 0; sent < count; sent += 1) caller.relay.platformError(DESCRIPTION);
  await caller.relay.sync();
  await world.settle();
  return caller.heard();
}

/** Every error was noted, and none of its words. */
function expectNotedWithoutWords(world: World, { handle }: Caller, count: number): void {
  const noted = world.capture
    .records()
    .filter(({ msg, call }) => msg === 'the platform reported an error' && call === handle);
  expect(noted, 'one log line for each error').toHaveLength(count);
  const log = world.capture.lines.join('');
  for (const word of ['marmalade', 'syllables']) expect(log).not.toContain(word);
}

/** What is playing is heard out, and nothing follows it by itself. */
async function expectSilence(world: World, caller: Caller): Promise<void> {
  const { coalesceMs, alertQuietMs } = world.config.timing;
  await caller.hearEverythingOut();
  await world.pass(coalesceMs + alertQuietMs);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

describe('[T12] one platform error', () => {
  it('[T12] an answer that could not be sent is said once more, and not a third time; an answer that was heard to its end is not said again [EC-CALL-16]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    expect(await caller.press('3')).toEqual([totalLine(114_000)]);
    expect(await errorsOf(world, caller, 1)).toEqual([totalLine(114_000)]);
    // As built: a line that was queued again is not queued a second time.
    expect(await errorsOf(world, caller, 1), 'the copy is not copied').toEqual([]);
    await expectSilence(world, caller);

    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await expectSilence(world, caller);
    expect(await caller.press('3')).toEqual([totalLine(90_000)]);
    await caller.hearOut();
    expect(await errorsOf(world, caller, 1), 'it was heard').toEqual([]);
    await expectSilence(world, caller);

    expectNotedWithoutWords(world, caller, 3);
    expectLinked(world, a);
    expectUntouched(other, a);
  });

  it('[T12] while an approved change is awaited and at its outcome: each line that could not be sent is said once more, and the request is approved, written and verified once [EC-CALL-16]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const writes = cashier.writes().length;
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 8_000 });
    const at = world.scheduler.now();
    expect(await cashier.approve()).toEqual(APPLIED);
    world.clearFaults(cashier);
    await world.passUntil(at + 2_000);
    expect(caller.heard()).toEqual([APPROVED_WAITING]);
    expect(await errorsOf(world, caller, 1)).toEqual([APPROVED_WAITING]);
    expect(cashier.card().status, 'an error decides nothing').toBe('APPROVED_PENDING');

    const outcome = billNowShows('one packet', 90_000);
    await world.passUntil(at + 8_000 + world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([outcome]);
    expect(await errorsOf(world, caller, 1)).toEqual([outcome]);
    await expectSilence(world, caller);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(writesSince(cashier, writes), 'one write').toBe(1);

    expectNotedWithoutWords(world, caller, 2);
    expectLinked(world, a);
    expectUntouched(other, a);
  });

  it('[T12] over a readback that was heard: nothing is sent by it, the readback still waits for its key, and a fresh 1 sends one card [EC-CALL-16]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    await caller.hearReadbackOut();
    expect(await errorsOf(world, caller, 1), 'it was heard').toEqual([]);
    expect(cashier.cards(), 'an error is no consent').toEqual([]);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    expectNotedWithoutWords(world, caller, 1);
    expectLinked(world, a);
    expectUntouched(other, a);
  });
});

describe('[T12] platform errors in a row', () => {
  it('[T12] three in a row with a request on the cashier’s screen: the notice is said once, and the request, its card and the link are as they were; once the errors stop the caller hears the total and the status, and the approval is heard once [EC-CALL-17]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const card = cashier.card();
    const frames = cashier.received().length;

    expect(await errorsOf(world, caller, 3)).toEqual([FEED_LOST]);
    await expectSilence(world, caller);
    expect(cashier.card(), 'the card').toEqual(card);
    const shown = cashier
      .received()
      .slice(frames)
      .filter(({ frame }) => frame.type !== 'Ack');
    expect(shown, 'the register is told nothing').toEqual([]);
    expectLinked(world, a);

    // The register was never away: the bill can be read at once.
    expect(await caller.press('3')).toEqual([totalLine(114_000)]);
    await caller.hearOut();
    expect(await caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(await caller.press('2')).toEqual([KEPT_OPEN]);
    await caller.hearOut();
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(cashier.cards()).toHaveLength(1);
    expectNotedWithoutWords(world, caller, 3);
    expectUntouched(other, a);
  });

  // As built: a key between two errors starts the count again.
  it('[T12] two, a key and two more are not three in a row: no notice; the third after them gives it [EC-CALL-17]', async () => {
    const { world, a, other } = await openCheckout();
    const { caller } = a;
    expect(await errorsOf(world, caller, 2)).toEqual([]);
    expect(await caller.press('3')).toEqual([totalLine(114_000)]);
    await caller.hearOut();
    expect(await errorsOf(world, caller, 2)).toEqual([]);
    await expectSilence(world, caller);
    expect(await errorsOf(world, caller, 1), 'the third in a row').toEqual([FEED_LOST]);
    await expectSilence(world, caller);
    expectNotedWithoutWords(world, caller, 5);
    expectLinked(world, a);
    expectUntouched(other, a);
  });
});
