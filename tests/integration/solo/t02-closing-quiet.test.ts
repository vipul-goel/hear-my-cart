import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  HOW_MANY_COFFEES,
  NOTHING_HERE,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  REVIEW_WITHDRAWN,
  SAMPLE,
  SPEECH_PAUSED,
  STEP_MS,
  TWO_COFFEES,
  TWO_PACKETS_SHOWN,
  billNowShows,
  expectClosingWords,
  expectNoEnd,
  expectQuietEnd,
  expectTotal,
  hearWithdrawOffer,
  openShop,
  playingMs,
  pressForReview,
  pressUntilSilent,
  scriptCoffeeQuestion,
  sendInDemo,
  startDemo,
  totalLine,
  withdrawn,
  type Caller,
  type Shop,
} from './helpers/index.js';

/*
 * The end of a solo call by itself (docs/FEATURES.md, F06 "Solo mode" and criterion 25, and section
 * 7.5; docs/TEST_PLAN.md, T02; docs/EDGE_CASES.md, EC-SOLO-18 and -24): after the review total and
 * its repeat offer, about ten seconds of quiet, and anything the caller does in that quiet keeps the
 * call up.
 *
 * Each test first has another caller stay quiet after the same line, which shows when a quiet call
 * ends. The caller of the test then acts at the last moment at which that call was still up.
 */

/** A review total that was cut off comes again once the caller is answered and quiet, by this time. */
const AGAIN_WITHIN_MS = 5_000;

/** Something a caller does in the quiet. */
interface Sign {
  readonly what: string;
  /** What the caller does before 8, so that the quiet is that of a paused call, for one. */
  readonly before?: (caller: Caller) => Promise<void>;
  readonly act: (caller: Caller, shop: Shop) => Promise<string[]>;
  /** Every line said for it, at once. None: the call says nothing. */
  readonly answers: readonly string[];
}

const pressing =
  (key: string): Sign['act'] =>
  (caller) =>
    caller.press(key);

/**
 * The platform's event about the caller's speech. Its form is not documented. Live calls have shown
 * its name, and wherever the log tells its value, `on` or `off`.
 */
const clientSpeaking =
  (value: string): Sign['act'] =>
  async (caller, { world }) => {
    caller.relay.sendInfo({ name: 'clientSpeaking', value });
    await world.settle();
    return caller.heard();
  };

async function pause(caller: Caller): Promise<void> {
  expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
  await caller.hearOut();
}

const SIGNS: readonly Sign[] = [
  { what: 'a key that does something, 3', act: pressing('3'), answers: [totalLine(SAMPLE)] },
  { what: 'a key that does nothing, 2', act: pressing('2'), answers: [NOTHING_HERE] },
  {
    what: 'a whole sentence',
    act: (caller) => caller.say(HOW_MANY_COFFEES),
    answers: [TWO_COFFEES],
  },
  {
    what: 'speech that has begun, as an unfinished prompt',
    act: (caller) => caller.sayUnfinished('And could you'),
    answers: [],
  },
  {
    what: 'speech that has begun, as the event clientSpeaking',
    act: clientSpeaking('on'),
    answers: [],
  },
  { what: 'the event clientSpeaking once more', act: clientSpeaking('off'), answers: [] },
  {
    what: 'a whole sentence while speech is paused',
    before: pause,
    act: (caller) => caller.say(HOW_MANY_COFFEES),
    answers: [],
  },
  {
    what: 'speech that has begun while speech is paused',
    before: pause,
    act: (caller) => caller.sayUnfinished('And could you'),
    answers: [],
  },
  { what: 'an interruption', act: (caller) => caller.interrupt(), answers: [] },
];

/** Another caller hears the review total and stays quiet: how long after the line the call ends. */
async function timeOfAQuietEnd(shop: Shop): Promise<number> {
  const quiet = await startDemo(shop, NUMBER_B);
  const line = await pressForReview(quiet, '8', SAMPLE);
  const end = await expectQuietEnd(shop.world, quiet, line);
  await expectClosingWords(shop.world, quiet);
  return end;
}

/** 8, the review total heard out, and the quiet after it up to its last moment. */
async function toTheLastMoment(
  { world }: Shop,
  caller: Caller,
  end: number,
  speech: 'on' | 'paused' = 'on',
): Promise<string> {
  const line = await pressForReview(caller, '8', SAMPLE, speech);
  await caller.hearOut();
  await world.pass(end - STEP_MS - playingMs(line));
  expect(caller.ended(), 'the last moment before the end').toBe(false);
  expect(caller.heard()).toEqual([]);
  return line;
}

describe('[T02] the closing quiet of a solo call', () => {
  it('[T02] after 8 the call does not end while the review total can still be playing, and ends about ten seconds of quiet later, with closing words that never say paid and nothing after them (EC-SOLO-18)', async () => {
    const shop = await openShop();
    expect(shop.world.config.timing.soloEndQuietMs, 'the default').toBe(10_000);
    const caller = await startDemo(shop, NUMBER_A);
    const line = await pressForReview(caller, '8', SAMPLE);
    expect(shop.demoOf(caller).bill()?.state).toBe('READY');
    await expectQuietEnd(shop.world, caller, line);
    await expectClosingWords(shop.world, caller);
  });

  it('[T02] the quiet is as long as it is set: with 40 seconds the call ends 30 seconds later after the same line than with the default 10 (EC-SOLO-18)', async () => {
    const byDefault = await timeOfAQuietEnd(await openShop());
    const shop = await openShop({ SOLO_END_QUIET_MS: '40000' });
    expect(await timeOfAQuietEnd(shop)).toBe(byDefault + 30_000);
  });

  it('[T02] a caller who never pressed 8 is not hung up on by the quiet', async () => {
    const shop = await openShop();
    const caller = await startDemo(shop, NUMBER_A);
    await expectNoEnd(shop.world, caller, '');
    await expectTotal(caller, SAMPLE);
  });

  it.each(SIGNS)(
    '[T02] $what in the last moment of the quiet: the call does not end and goes on as any call, and a later 8 starts the quiet again (EC-SOLO-24)',
    async ({ before, act, answers }) => {
      const shop = await openShop();
      const { world } = shop;
      scriptCoffeeQuestion(world);
      const caller = await startDemo(shop, NUMBER_A);
      await before?.(caller);
      const speech = before === pause ? 'paused' : 'on';
      const end = await timeOfAQuietEnd(shop);

      const line = await toTheLastMoment(shop, caller, end, speech);
      expect(await act(caller, shop), 'what the call says to it').toEqual(answers);
      await expectNoEnd(world, caller, line);
      expect(caller.heard(), 'nothing more in the long silence after it').toEqual([]);

      await caller.hearEverythingOut();
      await expectTotal(caller, SAMPLE);
      await expectNoEnd(world, caller, line);
      expect(caller.heard()).toEqual([]);

      const again = await pressForReview(caller, '8', SAMPLE, speech);
      await expectQuietEnd(world, caller, again);
      await expectClosingWords(world, caller);
    },
  );

  it.each(['7', '8'] as const)(
    '[T02] %s in the last moment of the quiet says the review total again, and the quiet counts afresh from the end of that',
    async (key) => {
      const shop = await openShop();
      const { world } = shop;
      const caller = await startDemo(shop, NUMBER_A);
      const end = await timeOfAQuietEnd(shop);
      await toTheLastMoment(shop, caller, end);
      const again = await pressForReview(caller, key, SAMPLE);
      await expectQuietEnd(world, caller, again);
      await expectClosingWords(world, caller);
    },
  );

  it('[T02] a caller who speaks over the review total has not heard it, or the offer to read every item, to its end: the call answers them, says it once more by itself, and ends after the quiet that follows that one', async () => {
    const shop = await openShop();
    const { world } = shop;
    scriptCoffeeQuestion(world);
    const caller = await startDemo(shop, NUMBER_A);
    const line = await pressForReview(caller, '8', SAMPLE);
    await world.pass(2_000);
    // As on a phone: the platform reports that the caller begins, and then that this cut the line off.
    expect(await clientSpeaking('on')(caller, shop)).toEqual([]);
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.say(HOW_MANY_COFFEES)).toEqual([TWO_COFFEES]);
    await caller.hearOut();
    const said = caller.heard();
    for (let waited = 0; said.length === 0 && waited < AGAIN_WITHIN_MS; waited += STEP_MS) {
      await world.pass(STEP_MS);
      said.push(...caller.heard());
    }
    expect(said, 'the same line, whole, and nothing else').toEqual([line]);
    await expectQuietEnd(world, caller, line);
    await expectClosingWords(world, caller);
  });

  it('[T02][F06] after the quiet was cancelled the caller can still have the bill corrected: the review total is withdrawn, the outcome gives the new total, and 8 gives the new review total and ends the call after the quiet', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await startDemo(shop, NUMBER_A);
    const line = await pressForReview(caller, '8', SAMPLE);
    await caller.hearOut();
    await expectTotal(caller, SAMPLE);
    await sendInDemo(shop, caller, ONE_COFFEE);
    expect(shop.demoOf(caller).bill()?.state, 'a request alone changes no state').toBe('READY');
    const said = await pressUntilSilent(world, caller, '9');
    expect(said.join(' ')).toBe(
      `${REVIEW_WITHDRAWN} ${billNowShows('one packet', 90_000)} ${ASK_ANOTHER}`,
    );
    expect(shop.demoOf(caller).bill()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    await expectNoEnd(world, caller, line);
    expect(caller.heard()).toEqual([]);

    const again = await pressForReview(caller, '8', 90_000);
    await expectQuietEnd(world, caller, again);
    await expectClosingWords(world, caller);
  });

  it('[T02][F06] a request asked for in the last moment of the quiet, sent while the checkout is ready and then withdrawn with 6 and a fresh 1: the caller hears so and what to do next, the call does not end however long the silence, and 8 gives the review total again and ends the call after the quiet', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await startDemo(shop, NUMBER_A);
    const demo = shop.demoOf(caller);
    const end = await timeOfAQuietEnd(shop);
    const line = await toTheLastMoment(shop, caller, end);
    const bill = JSON.stringify(demo.bill());

    await sendInDemo(shop, caller, ONE_COFFEE);
    expect(demo.bill()?.state, 'sent while the checkout is ready').toBe('READY');
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await pressUntilSilent(world, caller, '1')).toEqual([
      withdrawn('instant coffee', TWO_PACKETS_SHOWN),
      ASK_ANOTHER,
    ]);
    expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
    expect(demo.actions, 'the simulated cashier decided nothing').toEqual([
      'Ready',
      'CardRendered',
    ]);
    expect(JSON.stringify(demo.bill()), 'the bill is as it was, and ready').toBe(bill);
    await expectNoEnd(world, caller, line);
    expect(caller.heard(), 'nothing is said in the silence').toEqual([]);

    const again = await pressForReview(caller, '8', SAMPLE);
    await expectQuietEnd(world, caller, again);
    await expectClosingWords(world, caller);
  });
});
