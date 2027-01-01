import type { Event } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  DISCUSS_LINE,
  ITEMS,
  NOTHING_HERE,
  NO_BREAD,
  ONE_COFFEE,
  TOTAL_AFTER_GAP,
  aboutItem,
  askAndSend,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  plainAnswer,
  withdrawOffer,
  type EventTap,
  type LaneMark,
  type ModelAnswer,
  type Party,
  type World,
  type WorldOptions,
} from './helpers/index.js';

/*
 * Order (docs/TEST_PLAN.md, T13; docs/FEATURES.md, F07 criteria 11 and 12; docs/TRD.md, sections 6.4
 * and 9.1): register events that are missed, out of order or delivered again on their way to the
 * call of lane A, and answers of the model that come after newer ones. The bill itself is always the
 * register's own. The call of lane B is linked all the while and must hear and show nothing of it.
 */

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_1000 = 'Your current total is one thousand rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';

/* How many instant coffees the bill shows (docs/FEATURES.md, section 6.1), with the item named. */
const TWO_COFFEES = 'Instant coffee. Two packets are on the register.';
const ONE_COFFEE_LEFT = 'Instant coffee. One packet is on the register.';

const HOW_MANY = 'How many instant coffees are there?';
/* A spoken question, 4 and 5 after missed register events, until a fresh snapshot. As built. */
const BILL_AFTER_GAP = 'I cannot check the bill right now.';
const CHANGES_AFTER_GAP =
  'The latest changes are unavailable right now, because some updates from the register were missed.';
const DISCOUNTS_AFTER_GAP =
  'Discount information is unavailable right now, because some updates from the register were missed.';

/* Following the coffee, and the neutral alert of each change of it. As built. */
const FOLLOWING = 'I am now following instant coffee. I will tell you when it changes.';
const THREE_ALERT = 'Three packets of instant coffee are on the register.';
const ONE_ALERT = 'One packet of instant coffee is on the register.';

/* The same two changes as the call reads them by itself, and the total of the first. As built. */
const THREE_READ = 'Instant coffee again. Three packets now, seven hundred twenty rupees.';
const ONE_READ = 'Instant coffee. One packet left on your bill, two hundred forty rupees.';
const TOTAL_1380 = 'Your current total is one thousand three hundred eighty rupees.';

/** 2 after the offer to withdraw. As built. */
const KEPT_OPEN = 'Your request was not withdrawn and is still open.';

/** Said once when a question has had no answer for this long (docs/FEATURES.md, section 6.8). */
const ONE_MOMENT = 'One moment.';
const ONE_MOMENT_AFTER_MS = 1_500;

const WHAT_TOTAL = 'What does it all come to?';

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
  /** The events of lane A on their way to its call. */
  readonly tap: EventTap;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(shoppers: Pick<WorldOptions, 'readsNothing'> = {}): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes({ app: 'tappedEvents', ...shoppers });
  world.model.whenAsked(HOW_MANY, countOfCoffee());
  return { world, a, other: markLane(world, b), tap: world.eventsOf(a.cashier) };
}

function countOfCoffee(delayMs = 0): ModelAnswer {
  return aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref }), {
    delayMs,
  });
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  await hearUntilSilent(world, caller);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

/** The caller asks for the total and for the coffee, and hears these two answers alone. */
async function expectAnswers(
  world: World,
  party: Party,
  total: string,
  coffee: string,
): Promise<void> {
  expect(await party.caller.press('3')).toEqual([total]);
  await expectSilence(world, party);
  expect(await party.caller.say(HOW_MANY)).toEqual([coffee]);
  await expectSilence(world, party);
}

/** The events the step published, in the order the register published them. */
async function eventsOf(tap: EventTap, step: () => Promise<void>): Promise<readonly Event[]> {
  const before = tap.seen().length;
  await step();
  const events = tap.seen().slice(before);
  expect(events.length, 'the step published something').toBeGreaterThan(0);
  return events;
}

describe('[T13] a register event the call missed', () => {
  it('[T13] while the call has no fresh snapshot, every question about the bill is refused in words and no amount, count or discount is said; once it has one, the answers are the bill’s as it is now [EC-FRESH-04]', async () => {
    const { world, a, other, tap } = await openCheckout();
    const { cashier, caller } = a;
    await expectAnswers(world, a, TOTAL_1140, TWO_COFFEES);
    await world.pass(20_000);

    tap.withholdSnapshots();
    tap.hold();
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    tap.drop();
    tap.release();
    expect(await cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    expect(tap.snapshotsRefused(), 'the call saw the gap').toBeGreaterThan(0);
    await expectSilence(world, a);

    for (const [key, refusal] of [
      ['3', TOTAL_AFTER_GAP],
      ['4', CHANGES_AFTER_GAP],
      ['5', DISCOUNTS_AFTER_GAP],
    ] as const) {
      expect(await caller.press(key)).toEqual([refusal]);
      await expectSilence(world, a);
    }
    // The model is given no item to name while the bill cannot be read, so it can only ask back.
    world.model.whenAsked(WHAT_TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    world.model.whenAsked(HOW_MANY, plainAnswer({ kind: 'clarify' }));
    for (const question of [WHAT_TOTAL, HOW_MANY]) {
      expect(await caller.say(question)).toEqual([BILL_AFTER_GAP]);
      await expectSilence(world, a);
    }

    world.model.whenAsked(HOW_MANY, countOfCoffee());
    tap.giveSnapshots();
    await expectAnswers(world, a, TOTAL_1000, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });

  it('[T13] with a snapshot to be had the call makes a missed event good by itself: the next answer is right at once, and nothing is said of the gap [EC-FRESH-04]', async () => {
    const { world, a, other, tap } = await openCheckout();
    tap.hold();
    expect(await a.cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    tap.drop();
    tap.release();
    expect(await a.cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    await expectSilence(world, a);
    await expectAnswers(world, a, TOTAL_1000, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });
});

describe('[T13] register events out of order or delivered again', () => {
  it('[T13] the newer of two changes arrives first: the total the caller is hearing is corrected once, to the newest, and the older change that follows brings no older amount or count back [EC-FRESH-05, EC-FRESH-07]', async () => {
    const { world, a, other, tap } = await openCheckout();
    const { cashier, caller } = a;
    tap.hold();
    const older = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    });
    const newer = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    });
    expect(await caller.press('3'), 'the call knows of neither change').toEqual([TOTAL_1140]);

    tap.deliver(...newer);
    await world.settle();
    tap.deliver(...older);
    tap.release();
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'one correction').toEqual([TOTAL_1000]);
    await expectSilence(world, a);
    await expectAnswers(world, a, TOTAL_1000, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });

  it('[T13] with no snapshot to be had, the older of two changes arriving after the newer one does not fill the gap with its own total: the total stays refused until a snapshot gives the newest [EC-FRESH-04, EC-FRESH-05]', async () => {
    const { world, a, other, tap } = await openCheckout();
    const { cashier, caller } = a;
    tap.withholdSnapshots();
    tap.hold();
    const older = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    });
    const newer = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    });
    for (const events of [newer, older]) {
      tap.deliver(...events);
      await expectSilence(world, a);
      expect(await caller.press('3')).toEqual([TOTAL_AFTER_GAP]);
      await expectSilence(world, a);
    }
    tap.giveSnapshots();
    await expectAnswers(world, a, TOTAL_1000, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });

  it('[T13] every event of the lane delivered a second time, in its order and then backwards: nothing is said, no alert is repeated and no older total or count comes back [EC-FRESH-06]', async () => {
    const { world, a, other, tap } = await openCheckout({ readsNothing: true });
    const { cashier, caller } = a;
    world.model.whenAsked(
      'Follow the coffee.',
      aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
    );
    expect(await caller.say('Follow the coffee.')).toEqual([FOLLOWING]);
    await expectSilence(world, a);
    const { coalesceMs, alertQuietMs } = world.config.timing;
    for (const [quantity, alert] of [
      [3, THREE_ALERT],
      [1, ONE_ALERT],
    ] as const) {
      expect(await cashier.setQuantity(ITEMS.coffee, quantity)).toEqual(APPLIED);
      await world.pass(coalesceMs + alertQuietMs);
      expect(caller.heard()).toEqual([alert]);
      await expectSilence(world, a);
    }
    expect(await caller.press('3')).toEqual([TOTAL_900]);

    const events = tap.seen();
    expect(events.filter(({ kind }) => kind === 'lineChanged')).toHaveLength(2);
    tap.deliver(...events);
    await expectSilence(world, a);
    tap.deliver(...events.toReversed());
    await expectSilence(world, a);
    await expectAnswers(world, a, TOTAL_900, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });

  it('[T13] the same where every change is read by itself: each is read once, and nothing of the bill is read again [EC-FRESH-06]', async () => {
    const { world, a, other, tap } = await openCheckout();
    const { cashier, caller } = a;
    for (const [quantity, line, total] of [
      [3, THREE_READ, TOTAL_1380],
      [1, ONE_READ, TOTAL_900],
    ] as const) {
      expect(await cashier.setQuantity(ITEMS.coffee, quantity)).toEqual(APPLIED);
      await expectSilence(world, a);
      expect(caller.read()).toEqual([line, total]);
    }

    const events = tap.seen();
    expect(events.filter(({ kind }) => kind === 'lineChanged')).toHaveLength(2);
    for (const again of [events, events.toReversed()]) {
      tap.deliver(...again);
      await expectSilence(world, a);
      expect(caller.read(), 'nothing is read again').toEqual([]);
    }
    await expectAnswers(world, a, TOTAL_900, ONE_COFFEE_LEFT);
    expectUntouched(other, a);
  });

  it('[T13] old changes of the line a request is about come again, alone, while it is open and after its outcome: no older total or count comes back, the request stays open until the cashier approves, and its outcome is heard once [EC-FRESH-06]', async () => {
    const { world, a, other, tap } = await openCheckout();
    const { cashier, caller } = a;
    const toOne = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    });
    const toTwo = await eventsOf(tap, async () => {
      expect(await cashier.setQuantity(ITEMS.coffee, 2)).toEqual(APPLIED);
    });
    await askAndSend(world, a, ONE_COFFEE);
    await expectSilence(world, a);
    expect(await cashier.discuss()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([DISCUSS_LINE]);
    await expectSilence(world, a);
    const card = cashier.card();

    // The coffee was one for a moment, as the request asks. The bill shows two.
    tap.deliver(...toOne);
    await expectSilence(world, a);
    expect(cashier.card()).toEqual(card);
    expect(await caller.press('6')).toEqual([DISCUSS_LINE, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(await caller.press('2')).toEqual([KEPT_OPEN]);
    await expectSilence(world, a);
    await expectAnswers(world, a, TOTAL_1140, TWO_COFFEES);

    expect(await cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    // Now the bill shows one, and the older change says two.
    tap.deliver(...toTwo);
    await expectSilence(world, a);
    await expectAnswers(world, a, TOTAL_900, ONE_COFFEE_LEFT);
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'VERIFIED' });
    expectUntouched(other, a);
  });
});

describe('[T13] an answer of the model that comes late', () => {
  it('[T13] a question still with the model when the bill changes is answered from the bill as it then is, never with the old amount [F07]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    world.model.whenAsked(
      WHAT_TOTAL,
      plainAnswer({ kind: 'query', field: 'total' }, { delayMs: 2_000 }),
    );
    expect(await caller.say(WHAT_TOTAL)).toEqual([]);
    await world.pass(1_000);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await world.pass(ONE_MOMENT_AFTER_MS - 1_000 - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([ONE_MOMENT]);
    await world.pass(2_000 - ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([TOTAL_900]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });

  /** An answer from a service that goes on after the call has given the question up. */
  const LATE = { delayMs: 2_500, evenIfAbandoned: true } as const;
  it.each([
    {
      old: 'a question for the total',
      words: WHAT_TOTAL,
      answer: plainAnswer({ kind: 'query', field: 'total' }, LATE),
    },
    {
      old: 'a request to remove the bread',
      words: NO_BREAD.words,
      answer: aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref }), LATE),
    },
  ])(
    '[T13] $old is overtaken by a newer question and a change of the bill: its answer arrives after the newer one was heard, and nothing comes of it [EC-MODEL-11]',
    async ({ words, answer }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const { modelTimeoutMs } = world.config.timing;
      expect(await caller.press('3')).toEqual([TOTAL_1140]);
      await expectSilence(world, a);
      await world.pass(20_000);

      world.model.whenAsked(words, answer);
      world.model.whenAsked(HOW_MANY, countOfCoffee(1_000));
      expect(await caller.say(words)).toEqual([]);
      await world.pass(500);
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
      expect(await caller.say(HOW_MANY)).toEqual([]);
      await world.pass(999);
      expect(caller.heard()).toEqual([]);
      await world.pass(1);
      expect(caller.heard()).toEqual([ONE_COFFEE_LEFT]);
      expect(world.model.asked()).toEqual([words, HOW_MANY]);

      // The old answer comes a second after the newer one, while that one is still playing.
      await world.pass(999);
      expect(world.model.lateAnswers()).toEqual([]);
      await world.pass(1);
      expect(world.model.lateAnswers(), 'the old answer has arrived').toEqual([words]);
      expect(caller.heard(), 'nothing is said of it').toEqual([]);
      expect(caller.playing(), 'the newer answer goes on').toEqual([ONE_COFFEE_LEFT]);
      await world.pass(modelTimeoutMs);
      await expectSilence(world, a);
      expect(await caller.press('1'), 'nothing waits for a 1').toEqual([NOTHING_HERE]);
      await expectSilence(world, a);
      expect(cashier.cards()).toEqual([]);
      expect(caller.lines()).not.toContain(NO_BREAD.readback);
      expect(await caller.press('3')).toEqual([TOTAL_900]);
      expect(caller.lines().filter((line) => line === TOTAL_1140)).toHaveLength(1);
      expectUntouched(other, a);
    },
  );
});
