import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  NUMBER_A,
  RECEIVED,
  SAMPLE,
  expectTotal,
  openShop,
  pressForReview,
  pressUntilSilent,
  startDemo,
  untilSilent,
} from '../solo/helpers/index.js';
import {
  APPLIED,
  COFFEE_READBACK,
  ITEMS,
  JUST_SPOKEN,
  NO_BREAD,
  ONE_COFFEE,
  ON_SCREEN,
  RECOVERY_PROMPT,
  SENDING,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  plainAnswer,
  reviewTotal,
  totalLine,
  unreachableAnswer,
  type Caller,
  type World,
} from '../staffed/helpers/index.js';
import { expectLinked } from './helpers/after-fault.js';

/*
 * The language model is out of reach for a whole call, and in one case comes back
 * (docs/TEST_PLAN.md, T12; docs/FEATURES.md, F08 and criterion 3; docs/EDGE_CASES.md, EC-MODEL-01
 * and EC-MODEL-09). Everything the caller says fails, at every point of the call: before a request,
 * over its readback, with it open and after its outcome. The keypad alone takes the change to the
 * register and back.
 *
 * tests/integration/staffed/t12-recovery.test.ts has each way a single answer can fail, and every
 * key once.
 */

/** Said while a readback is about to be read again: the readback gives the keys (EC-MODEL-01). */
const RECOVERY_ALONE = "Sorry, I didn't catch that.";

/** Said once when a question has had no answer for this long (docs/FEATURES.md, section 6.8). */
const ONE_MOMENT = 'One moment.';
const ONE_MOMENT_AFTER_MS = 1_500;

/** The keypad menu asks for the new quantity. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';

/** Everything the callers of these tests say, one thing for each point of the call. */
const WORDS = {
  first: 'Ask them to make the instant coffee one.',
  overReadback: 'Is it the big packet?',
  whileOpen: 'Did they see it yet?',
  afterwards: 'So what do I pay now?',
} as const;

/** No word any caller says reaches a model that answers. */
function modelIsGone(world: World): void {
  for (const words of Object.values(WORDS)) world.model.whenAsked(words, unreachableAnswer());
}

/** The hash key, 1, 1, 1#: one instant coffee instead of two. The readback was sent, not heard out. */
async function askByKeypad(caller: Caller): Promise<void> {
  for (const [key, line] of [
    ['#', menuOpened('Instant coffee, two packets')],
    ['1', menuActions('instant coffee')],
    ['1', NEW_QUANTITY],
  ] as const) {
    expect(await caller.press(key)).toEqual([line]);
    await caller.hearOut();
  }
  expect(await caller.press('1#')).toEqual([COFFEE_READBACK]);
}

describe('[T12] the language model is out of reach', () => {
  it('[T12] through a whole staffed call: every spoken word gets the recovery line, over a readback too, where it names no key and the next 1 does not count; the keypad takes one correction to one card, the outcome is heard once and 3 and Ready give the fresh total [EC-MODEL-01, EC-MODEL-09]', async () => {
    const { world, a, b } = await openTwoLanes();
    const other = markLane(world, b);
    const { cashier, caller } = a;
    modelIsGone(world);

    expect(await caller.say(WORDS.first)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    await askByKeypad(caller);
    // Words over the readback cut it off; it is read again, and only a 1 after that counts.
    expect(await caller.interrupt()).toEqual([]);
    const said = await caller.say(WORDS.overReadback);
    await world.pass(world.config.timing.alertQuietMs);
    said.push(...caller.heard());
    expect(said).toEqual([RECOVERY_ALONE, COFFEE_READBACK]);
    expect(cashier.cards(), 'words send nothing').toEqual([]);
    await caller.hearReadbackOut();
    // The words were never worked out, so the first 1 after them does not count.
    const held = await caller.press('1');
    await world.pass(world.config.timing.alertQuietMs);
    held.push(...caller.heard());
    expect(held).toHaveLength(1);
    expect(held[0]?.startsWith(JUST_SPOKEN), held[0]).toBe(true);
    expect(cashier.cards()).toEqual([]);
    await caller.hearOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    await caller.hearOut();

    expect(await caller.say(WORDS.whileOpen)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    expect(cashier.card().status, 'words change nothing').toBe('DELIVERED');
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(await caller.say(WORDS.afterwards)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    expect(await caller.press('3')).toEqual([totalLine(90_000)]);
    await caller.hearOut();
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([reviewTotal(90_000)]);

    expect(world.model.asked(), 'the words, and no key').toEqual(Object.values(WORDS));
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(cashier.cards()).toHaveLength(1);
    expectLinked(world, a);
    expectUntouched(other, a);
  });

  // No answer comes after the recovery line here: a question gets one result, and at the time limit
  // that is the timeout. apps/server/src/ai/proposal/proposal.test.ts has an answer that comes later.
  it('[T12] and comes back in the middle of the call: words that fail get the recovery line and nothing more, and the next words are answered and prepare a request as ever [EC-MODEL-01]', async () => {
    const { world, a, b } = await openTwoLanes();
    const other = markLane(world, b);
    const { cashier, caller } = a;
    world.model.whenAsked(NO_BREAD.words, unreachableAnswer());
    world.model.timesOutWhenAsked(WORDS.afterwards);
    expect(await caller.say(NO_BREAD.words)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    expect(await caller.say(WORDS.afterwards)).toEqual([]);
    await world.pass(ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([ONE_MOMENT]);
    await world.pass(world.config.timing.modelTimeoutMs - ONE_MOMENT_AFTER_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard()).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    await world.pass(20_000);
    expect(caller.heard(), 'nothing more is said').toEqual([]);

    world.model.whenAsked(WORDS.afterwards, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await caller.say(WORDS.afterwards)).toEqual([totalLine(114_000)]);
    await caller.hearOut();
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    expect(await caller.say(ONE_COFFEE.words)).toEqual([COFFEE_READBACK]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject({ existingQuantity: 2, requestedQuantity: 1 });
    expect(cashier.quantityOf(ITEMS.bread), 'the bread is still on the bill').toBe(1);
    expectLinked(world, a);
    expectUntouched(other, a);
  });

  it('[T12] through a whole solo call: the keypad alone takes one correction to the simulated cashier, 9 has it applied, and 8 gives the review total [EC-MODEL-09]', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await startDemo(shop, NUMBER_A);
    modelIsGone(world);
    expect(await caller.say(WORDS.first)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    await expectTotal(caller, SAMPLE);
    await askByKeypad(caller);
    await caller.hearReadbackOut();
    expect(await untilSilent(world, caller, await caller.press('1'))).toEqual([SENDING, RECEIVED]);
    expect(await caller.say(WORDS.whileOpen)).toEqual([RECOVERY_PROMPT]);
    await caller.hearOut();
    expect(await pressUntilSilent(world, caller, '9')).toEqual([
      billNowShows('one packet', 90_000),
      ASK_ANOTHER,
    ]);
    await pressForReview(caller, '8', 90_000);
    expect(shop.demoOf(caller).bill()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
    expect(world.model.asked()).toEqual([WORDS.first, WORDS.whileOpen]);
  });
});
