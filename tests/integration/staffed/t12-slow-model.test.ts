import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  BRISK_WORD_MS,
  CANNOT_HELP,
  CANNOT_HELP_WITH_KEY,
  ITEMS,
  LANE_RESET,
  NOTHING_HERE,
  ONE_COFFEE,
  ON_SCREEN,
  RECOVERY_PROMPT,
  SENDING,
  TOO_EARLY,
  TWO_PACKETS_SHOWN,
  aboutItem,
  askAndSend,
  askFor,
  billNowShows,
  declined,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  plainAnswer,
  type LaneMark,
  type ModelAnswer,
  type Party,
  type World,
  type WorldOptions,
} from './helpers/index.js';

/*
 * A slow language model over whole calls (docs/TEST_PLAN.md, T06 and T12; docs/FEATURES.md, section
 * 6.8; docs/TRD.md, sections 11.3 and 16): "One moment." once for a question with no answer after
 * 1.5 seconds, what else is said while the question waits, and an answer the caller's voice cut off
 * before any of it was heard. The call of lane B is linked all the while and must hear and show
 * nothing of it.
 */

const ONE_MOMENT = 'One moment.';
const ONE_MOMENT_AFTER_MS = 1_500;

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';

/* Following the coffee, and the neutral alert of a change of it. As built. */
const FOLLOW = 'Follow the coffee.';
const FOLLOWING = 'I am now following instant coffee. I will tell you when it changes.';
const ONE_ALERT = 'One packet of instant coffee is on the register.';

const RICE_PRICE = 'How much is the rice?';
const RICE_COSTS = 'The unit price of rice is four hundred rupees, for one bag.';
const WHAT_TOTAL = 'What does it all come to?';
/** Words that ask for nothing the call can do. */
const HELLO = 'Hello, are you there?';

/** Longer than the bound, shorter than the model's time limit. */
const SLOW_MS = 2_500;

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(
  env: Readonly<Record<string, string>> = {},
  shoppers: Pick<WorldOptions, 'readsNothing'> = {},
): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes({ env, ...shoppers });
  world.model.whenAsked(WHAT_TOTAL, total(SLOW_MS));
  world.model.whenAsked(
    RICE_PRICE,
    aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref }), { delayMs: SLOW_MS }),
  );
  world.model.whenAsked(HELLO, plainAnswer({ kind: 'unsupported' }));
  return { world, a, other: markLane(world, b) };
}

function total(delayMs: number): ModelAnswer {
  return plainAnswer({ kind: 'query', field: 'total' }, { delayMs });
}

/** Nothing is said for exactly `ms`, but for these lines at its very end. */
async function expectAfter(
  world: World,
  { caller }: Party,
  ms: number,
  lines: readonly string[],
): Promise<void> {
  await world.pass(ms - 1);
  expect(caller.heard(), 'nothing before it').toEqual([]);
  await world.pass(1);
  expect(caller.heard()).toEqual(lines);
}

/** The caller asks, and hears "One moment." at the bound, not before. */
async function askAndWait(world: World, party: Party, words: string): Promise<void> {
  expect(await party.caller.say(words)).toEqual([]);
  await expectAfter(world, party, ONE_MOMENT_AFTER_MS, [ONE_MOMENT]);
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  await hearUntilSilent(world, caller);
  await world.pass(world.config.timing.modelTimeoutMs);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

describe('[T12] "One moment." while the model is slow', () => {
  it('[T12] each of two slow questions gets it once, at the bound, and then its answer alone', async () => {
    const { world, a, other } = await openCheckout();
    for (const [words, answer] of [
      [WHAT_TOTAL, TOTAL_1140],
      [RICE_PRICE, RICE_COSTS],
    ] as const) {
      await askAndWait(world, a, words);
      await expectAfter(world, a, SLOW_MS - ONE_MOMENT_AFTER_MS, [answer]);
      await expectSilence(world, a);
    }
    expect(a.caller.lines().filter((line) => line === ONE_MOMENT)).toHaveLength(2);
    expectUntouched(other, a);
  });

  it('[T12] with a longer time limit it is still said once, and the recovery prompt comes at the limit [EC-MODEL-01]', async () => {
    const { world, a, other } = await openCheckout({ MODEL_TIMEOUT_MS: '6000' });
    world.model.timesOutWhenAsked(WHAT_TOTAL);
    await askAndWait(world, a, WHAT_TOTAL);
    await expectAfter(world, a, 6_000 - ONE_MOMENT_AFTER_MS, [RECOVERY_PROMPT]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });

  it('[F10] the reply latency is the time to the answer, not to "One moment."', async () => {
    const { world, a } = await openCheckout();
    const replies = (): unknown[] =>
      world.capture
        .records()
        .filter(({ msg, measure }) => msg === 'latency' && measure === 'reply')
        .map(({ durationMs }) => durationMs);
    const before = replies().length;
    await askAndWait(world, a, WHAT_TOTAL);
    expect(replies().slice(before), 'at "One moment."').toEqual([]);
    await expectAfter(world, a, SLOW_MS - ONE_MOMENT_AFTER_MS, [TOTAL_1140]);
    expect(replies().slice(before), 'at the answer').toEqual([SLOW_MS]);
  });

  it('[T12] an alert that comes due while the question waits is said once, and so are "One moment." and the answer', async () => {
    const { world, a, other } = await openCheckout({}, { readsNothing: true });
    const { cashier, caller } = a;
    world.model.whenAsked(
      FOLLOW,
      aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
    );
    expect(await caller.say(FOLLOW)).toEqual([FOLLOWING]);
    await expectSilence(world, a);

    expect(await caller.say(RICE_PRICE)).toEqual([]);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await world.pass(ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(SLOW_MS - ONE_MOMENT_AFTER_MS);
    // The quiet window of the alert and the bound of the question end together. An optional alert goes
    // last (docs/TRD.md, section 9.2).
    expect(caller.heard()).toEqual([ONE_MOMENT, ONE_ALERT]);
    await world.pass(1);
    expect(caller.heard()).toEqual([RICE_COSTS]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });

  it('[T12] the outcome of a request that comes while a question waits is said once, before "One moment." or after it', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const { coalesceMs } = world.config.timing;
    await askAndSend(world, a, ONE_COFFEE);
    await expectSilence(world, a);
    // Declined before the bound.
    expect(await caller.say(RICE_PRICE)).toEqual([]);
    await world.pass(1_000);
    expect(await cashier.decline()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([declined('instant coffee', TWO_PACKETS_SHOWN)]);
    await expectAfter(world, a, ONE_MOMENT_AFTER_MS - 1_000, [ONE_MOMENT]);
    await expectAfter(world, a, SLOW_MS - ONE_MOMENT_AFTER_MS, [RICE_COSTS]);
    await expectSilence(world, a);

    // Approved after it.
    await askAndSend(world, a, ONE_COFFEE);
    await expectSilence(world, a);
    await askAndWait(world, a, RICE_PRICE);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectAfter(world, a, coalesceMs, [billNowShows('one packet', 90_000)]);
    await expectAfter(world, a, SLOW_MS - ONE_MOMENT_AFTER_MS - coalesceMs, [RICE_COSTS]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });

  it('[T12] it is not said once the lane was reset or the call was hung up', async () => {
    const { world, a, other } = await openCheckout();
    expect(await a.caller.say(WHAT_TOTAL)).toEqual([]);
    await world.pass(1_000);
    expect(await a.cashier.reset()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([LANE_RESET]);
    await world.pass(SLOW_MS);
    expect(a.caller.heard()).toEqual([]);
    expectUntouched(other, a);

    const next = await openCheckout();
    expect(await next.a.caller.say(WHAT_TOTAL)).toEqual([]);
    await next.world.pass(1_000);
    await next.a.caller.hangUp();
    await next.world.pass(SLOW_MS);
    expect(next.a.caller.heard()).toEqual([]);
    expectUntouched(next.other, next.a);
  });

  it('[T12] 7 after it says the total that was said before the question, from the bill as it is now', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    expect(await caller.press('3')).toEqual([TOTAL_1140]);
    await expectSilence(world, a);
    await world.pass(20_000);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    await expectSilence(world, a);
    await askAndWait(world, a, RICE_PRICE);
    expect(await caller.press('7')).toEqual([TOTAL_900]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });
});

describe('[T06] [T12] a slow model and a request', () => {
  const slowRequest: ModelAnswer = (context) => ({
    ...ONE_COFFEE.answer(context),
    delayMs: SLOW_MS,
  });

  it('[T06] [T12] a request that takes long to understand: "One moment.", then its readback; ones pressed over both send nothing, and one fresh 1 after the readback puts exactly one card on the lane', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    caller.wordMs = BRISK_WORD_MS;
    world.model.whenAsked(ONE_COFFEE.words, slowRequest);

    // A 1 over "One moment." is a key: it sends nothing and gives the question up.
    await askAndWait(world, a, ONE_COFFEE.words);
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    await expectSilence(world, a);
    expect(cashier.cards()).toEqual([]);

    await askAndWait(world, a, ONE_COFFEE.words);
    await expectAfter(world, a, SLOW_MS - ONE_MOMENT_AFTER_MS, [ONE_COFFEE.readback]);
    expect(caller.playing()).toEqual([ONE_MOMENT, ONE_COFFEE.readback]);
    expect(await caller.press('1'), 'a 1 before the readback was heard').toEqual([]);
    expect(cashier.cards()).toEqual([]);
    await caller.hearReadbackOut();
    expect(caller.heard(), 'what the early 1 gets').toEqual([TOO_EARLY]);
    await caller.hearOut();
    expect(caller.heard(), 'nobody answers after that line: the request again').toEqual([
      ONE_COFFEE.readback,
    ]);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([]);
    expect(cashier.cards()).toEqual([]);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await caller.hearOut();
    await caller.press('1');
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject({ existingQuantity: 2, requestedQuantity: 1 });
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expectUntouched(other, a);
  });

  it('[T06] [T12] a slow question over a readback adds no "One moment.": the readback is read again, and once more after the answer; a 1 before its end sends nothing, and one fresh 1 after it puts exactly one card on the lane', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const { alertQuietMs } = world.config.timing;
    await askFor(world, a, ONE_COFFEE);
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.say(WHAT_TOTAL)).toEqual([]);
    await expectAfter(world, a, alertQuietMs, [ONE_COFFEE.readback]);
    await expectAfter(world, a, SLOW_MS - alertQuietMs, [TOTAL_1140, ONE_COFFEE.readback]);
    expect(await caller.press('1'), 'a 1 while it is read').toEqual([]);
    expect(cashier.cards()).toEqual([]);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard(), 'what the early 1 gets').toEqual([TOO_EARLY]);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([]);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    expect(caller.lines()).not.toContain(ONE_MOMENT);
    expectUntouched(other, a);
  });
});

describe('[T12] an answer cut off by the caller’s voice before any of it was heard', () => {
  it('[T12] it is said again once when the new words ask for nothing, with the total as it is by then, before the line for those words, and not again after that', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const pass = (ms: number): Promise<void> => world.pass(ms);
    // The lines so far were heard without a report. They are reported now.
    await caller.relay.playOut({ pass });
    world.model.whenAsked(WHAT_TOTAL, total(0));
    expect(await caller.say(WHAT_TOTAL)).toEqual([TOTAL_1140]);
    let changed = false;
    await caller.relay.cutByVoice(HELLO, {
      pass: async (ms) => {
        if (!changed) expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
        changed = true;
        await world.pass(ms);
      },
    });
    await world.settle();
    expect(caller.heard()).toEqual([TOTAL_900, CANNOT_HELP]);
    await expectSilence(world, a);
    await caller.relay.playOut({ pass });

    // Heard this time: the same words get their own line alone, which is the second in a row.
    expect(await caller.say(HELLO)).toEqual([CANNOT_HELP_WITH_KEY]);
    expectUntouched(other, a);
  });

  it('[T12] when the model runs out of time for a new question, the lost answer is said again at the limit and the recovery prompt follows it, which names no key at the first failure [EC-MODEL-01]', async () => {
    const { world, a, other } = await openCheckout();
    const { caller } = a;
    const pass = (ms: number): Promise<void> => world.pass(ms);
    await caller.relay.playOut({ pass });
    world.model.whenAsked(WHAT_TOTAL, total(0));
    world.model.timesOutWhenAsked(RICE_PRICE);
    expect(await caller.say(WHAT_TOTAL)).toEqual([TOTAL_1140]);
    await caller.relay.cutByVoice(RICE_PRICE, { pass });
    await world.settle();
    expect(caller.heard()).toEqual([]);
    await expectAfter(world, a, ONE_MOMENT_AFTER_MS, [ONE_MOMENT]);
    const { modelTimeoutMs } = world.config.timing;
    await expectAfter(world, a, modelTimeoutMs - ONE_MOMENT_AFTER_MS, [
      TOTAL_1140,
      RECOVERY_PROMPT,
    ]);
    await expectSilence(world, a);
    expectUntouched(other, a);
  });
});
