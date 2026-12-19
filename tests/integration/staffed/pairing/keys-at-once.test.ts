import { describe, expect, it, vi } from 'vitest';

import {
  APPLIED,
  NUMBER_A,
  openWorld,
  type Caller,
  type Cashier,
  type RegisterCommand,
  type World,
} from '../helpers/index.js';

/*
 * A caller who keys ahead: the six digits of the code and the next key reach the server before it
 * has said anything about the code (docs/TEST_PLAN.md T01; docs/FEATURES.md F01 criteria 1 and 6 to
 * 8; docs/EDGE_CASES.md EC-PAIR-12 to EC-PAIR-14, EC-PAIR-18, EC-PAIR-24 and EC-PAIR-35). 1 and 2
 * act at once, and no call is connected to a store and lane it was not told.
 *
 * The server's speech goes out on a timer of its clock, and that clock moves only when a test moves
 * it. `keysAtOnce` waits for the server to handle the keys without moving it, and checks that all
 * the keys were handled and nothing was said.
 *
 * Each test ends with the checks of `openWorld`: every line of the call was compared, and none
 * before "Connected." holds anything of a bill.
 */

/* What the caller must hear, written out by hand. */

const CODE_PROMPT = 'Enter the six-digit code from the cashier. Press star to start again.';
const WAITING = 'Waiting for the cashier to accept.';
const CONNECTED = 'Connected. Ask about your bill or press 0 for help.';
const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';
const NOT_COMPLETED = 'Pairing did not complete. Ask the cashier for a new code to try again.';
const CHOICES =
  'Press 1 for a solo demo, or 2 for a staffed checkout. Press 0 to hear these choices again.';
const NOTHING_HERE = 'That key does nothing here.';
/** The sample bill: 114000 paise. */
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

/** The store and lane, said once 1 has been taken: its keys no longer act. */
function place(cashier: Cashier): string {
  return `The code is for ${cashier.lane} at Hear My Cart Demo Store.`;
}

/** The store and lane with the keys that act there. */
function placeWithKeys(cashier: Cashier): string {
  return `The code is for ${cashier.lane} at Hear My Cart Demo Store. Press 1 to connect, or 2 to cancel.`;
}

/* The steps. */

interface CodeEntry {
  readonly world: World;
  readonly cashier: Cashier;
  readonly caller: Caller;
  readonly code: string;
}

/**
 * A lane with the sample bill and a code just issued, and a caller who has heard the prompt for the
 * code to its end, so that a later `hearOut` takes only the time of the lines after it.
 */
async function atCodeEntry(): Promise<CodeEntry> {
  const world = await openWorld();
  const cashier = await world.openLane('sample');
  const caller = await world.dial(NUMBER_A);
  expect(await caller.press('2')).toEqual([CODE_PROMPT]);
  await caller.hearEverythingOut();
  expect(await cashier.issueCode()).toEqual(APPLIED);
  return { world, cashier, caller, code: cashier.code() };
}

/** How many log lines of this call have the message. */
function logged(world: World, caller: Caller, message: string): number {
  return world.capture
    .records()
    .filter(({ msg, call }) => msg === message && call === caller.handle).length;
}

/**
 * Sends the keys in one go and waits until the server has handled each of them, with its clock
 * standing still. Fails if the call said anything meanwhile.
 */
async function keysAtOnce(world: World, caller: Caller, keys: string): Promise<void> {
  const now = world.scheduler.now();
  const received = logged(world, caller, 'relay message received');
  const said = logged(world, caller, 'speech was sent');
  expect(said, 'the log shows what the call has said').toBe(caller.lines().length);
  caller.relay.press(keys);
  await caller.relay.sync();
  expect(logged(world, caller, 'relay message received') - received).toBe(keys.length);
  expectNothingSaidYet(world, caller, said);
  expect(world.scheduler.now()).toBe(now);
}

function expectNothingSaidYet(world: World, caller: Caller, said = caller.lines().length): void {
  expect(logged(world, caller, 'speech was sent'), 'nothing was sent yet').toBe(said);
  expect(caller.unobserved(), 'nothing was said yet').toEqual([]);
}

/** The cashier's command, sent and answered with the server's clock standing still. */
async function actBeforeSpeech(
  world: World,
  { cashier, caller }: CodeEntry,
  command: () => RegisterCommand,
): Promise<void> {
  const posted = cashier.post(command());
  await vi.waitFor(() => {
    expect(posted.result()).toEqual(APPLIED);
  });
  await caller.relay.sync();
  expectNothingSaidYet(world, caller);
}

/** Waits for the pending caller on the register's screen with the server's clock standing still. */
async function offerShown(cashier: Cashier): Promise<void> {
  await vi.waitFor(() => {
    expect(cashier.offer()).not.toBeNull();
  });
}

/** Where the pairing service has the call. */
function standing(world: World, caller: Caller): string {
  return world.services.pairing.callPairing(caller.handle).state;
}

function expectNotLinked(world: World, caller: Caller): void {
  expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
}

/** No call was ever linked to the lane, and none is now. */
function expectNeverLinked(world: World, { cashier, caller }: CodeEntry): void {
  expectNotLinked(world, caller);
  expect(cashier.framesOf('PairingState').map(({ status }) => status)).not.toContain('linked');
}

/** The cashier accepts; the call hears that it is connected, and then its own total. */
async function acceptAndAskTotal(world: World, { cashier, caller }: CodeEntry): Promise<void> {
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CONNECTED]);
  expect(world.services.pairing.linkOf(caller.handle)).toMatchObject({
    lane: cashier.lane,
    basketId: cashier.bill().id,
  });
  expect(await caller.press('3')).toEqual([TOTAL]);
}

describe('[T01] the code and the next key in one go', () => {
  it('[T01] the code and 1: the caller is told the store and lane, then to wait, and nothing more until the cashier accepts; only then is the call linked, and it hears its total [EC-PAIR-13, EC-PAIR-18, EC-PAIR-35]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    const delivered: unknown[] = [];
    world.services.bus.subscribeCall(caller.handle, (message) => delivered.push(message));

    await keysAtOnce(world, caller, `${code}1`);
    expect(standing(world, caller), 'the 1 was taken').toBe('confirmed');
    expectNotLinked(world, caller);
    await world.settle();
    expect(caller.heard()).toEqual([place(cashier), WAITING]);

    // Both lines play to their end: nothing follows them, and nothing is linked.
    await caller.hearOut();
    expect(caller.heard()).toEqual([]);
    expect(cashier.framesOf('PairingOffer')).toHaveLength(1);
    expect(cashier.pairing()?.status).toBe('confirmed');
    expect(delivered, 'delivered to the call before the accept').toEqual([]);
    expectNeverLinked(world, entry);

    await acceptAndAskTotal(world, entry);
  });

  it('[T01] the code and 1, and the cashier accepts before anything was said: the caller is still told the store and lane, before "Connected." [EC-PAIR-18, EC-PAIR-35]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    await keysAtOnce(world, caller, `${code}1`);
    expect(standing(world, caller)).toBe('confirmed');
    expectNotLinked(world, caller);
    await offerShown(cashier);
    await actBeforeSpeech(world, entry, cashier.commands.acceptPair);
    expect(standing(world, caller)).toBe('linked');

    // There is nothing left to wait for, so the line about waiting is not said.
    await world.settle();
    expect(caller.heard()).toEqual([place(cashier), CONNECTED]);
    expect(await caller.press('3')).toEqual([TOTAL]);
  });

  it('[T01] the code and 1, then the cashier rejects: the caller has been told the store, the lane and to wait, then hears that pairing did not complete and the choices; nothing is linked [EC-PAIR-14]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    await keysAtOnce(world, caller, `${code}1`);
    expect(standing(world, caller)).toBe('confirmed');
    await world.settle();
    expect(caller.heard()).toEqual([place(cashier), WAITING]);

    expect(await cashier.rejectPair()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([NOT_COMPLETED, CHOICES]);
    expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'cashierRejected' });
    expect(cashier.offer()).toBeNull();
    expectNeverLinked(world, entry);
  });

  it('[T01] the code and 1, and the cashier rejects before anything was said: no store or lane is named, only that pairing did not complete, then the choices; nothing is linked [EC-PAIR-14]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    await keysAtOnce(world, caller, `${code}1`);
    expect(standing(world, caller)).toBe('confirmed');
    await offerShown(cashier);
    await actBeforeSpeech(world, entry, cashier.commands.rejectPair);

    await world.settle();
    expect(caller.heard()).toEqual([NOT_COMPLETED, CHOICES]);
    expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'cashierRejected' });
    expectNeverLinked(world, entry);
  });

  it('[T01] the code and 2: no store or lane is named, the caller hears "Not connected." and the choices, the cashier is offered nobody and nothing is linked [EC-PAIR-12]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    await keysAtOnce(world, caller, `${code}2`);
    expect(standing(world, caller), 'the 2 was taken').toBe('unpaired');

    await world.settle();
    expect(caller.heard()).toEqual([NOT_CONNECTED, CHOICES]);
    expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'shopperRejected' });
    expect(cashier.framesOf('PairingOffer')).toEqual([]);
    expectNeverLinked(world, entry);
  });

  it('[T01] the code and 1, with the lane reset between the two: the 1 is refused, no store or lane is named, the caller hears that pairing did not complete and the choices, the cashier is offered nobody and nothing is linked [EC-PAIR-24]', async () => {
    const entry = await atCodeEntry();
    const { world, cashier, caller, code } = entry;
    await keysAtOnce(world, caller, code);
    expect(standing(world, caller), 'the code was taken').toBe('reserved');
    await actBeforeSpeech(world, entry, cashier.commands.reset);
    expect(standing(world, caller), 'the code has ended').toBe('unpaired');
    await keysAtOnce(world, caller, '1');

    await world.settle();
    expect(caller.heard()).toEqual([NOT_COMPLETED, CHOICES]);
    expect(cashier.framesOf('PairingOffer')).toEqual([]);
    expectNeverLinked(world, entry);
  });

  it.each([
    { key: '8', answer: 'is silent', after: [] },
    { key: '9', answer: 'is silent', after: [] },
    { key: '5', answer: 'gets the prompt for a key with no action', after: [NOTHING_HERE] },
  ])(
    '[T01] the code and $key, which does nothing there and $answer: the store and lane are said once, with their keys, and a 1 after that connects without saying them again [EC-PAIR-13, EC-PAIR-18]',
    async ({ key, after }) => {
      const entry = await atCodeEntry();
      const { world, cashier, caller, code } = entry;
      await keysAtOnce(world, caller, `${code}${key}`);
      expect(standing(world, caller)).toBe('reserved');
      await world.settle();
      expect(caller.heard()).toEqual([placeWithKeys(cashier), ...after]);
      expect(cashier.framesOf('PairingOffer')).toEqual([]);

      expect(await caller.press('1')).toEqual([WAITING]);
      expect(cashier.framesOf('PairingOffer')).toHaveLength(1);
      expectNeverLinked(world, entry);
      await acceptAndAskTotal(world, entry);
    },
  );
});
