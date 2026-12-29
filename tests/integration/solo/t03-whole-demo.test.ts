import { describe, expect, it } from 'vitest';

import { expectNoKey, received } from '../staffed/spoken-support.js';
import { REFUSED, answer, speakUp } from '../staffed/t06-spoken-support.js';
import {
  ASK_ANOTHER,
  DID_NOT_CATCH,
  ITEMS,
  NO_BREAD,
  NUMBER_A,
  ONE_COFFEE,
  RECEIVED,
  RECOVERY_PROMPT,
  RICE_DISCOUNT,
  SAMPLE,
  SENDING,
  TEA_DISCOUNT,
  TEA_REVIEWED,
  aboutItem,
  billNowShows,
  expectClosingWords,
  expectDemoStarted,
  expectQuietEnd,
  menuActions,
  menuItem,
  menuOpened,
  openShop,
  plainAnswer,
  reviewTotal,
  riceDiscountApplied,
  startDemo,
  totalLine,
  unreachableAnswer,
  untilSilent,
  withdrawOffer,
  withdrawn,
  type Caller,
  type SpokenRequest,
  type WatchedDemo,
  type World,
} from './helpers/index.js';
import { Listener, demoBySpeech } from './spoken-support.js';

/*
 * A whole solo demo, from the welcome to its quiet end (docs/TEST_PLAN.md, T02, T03 and T12;
 * docs/FEATURES.md, F06 "Solo mode" and sections 6.5 and 6.8): once by voice, with no key pressed and
 * none named, and once with keys alone, also with the language model out of reach. The totals are
 * 1,140 rupees, 900 after the coffee and 860 after the rice offer. The simulated cashier declines
 * nothing, so here the caller says no to one request, and one review ends with no change.
 *
 * The playback tracker is the scripted one. Nothing here is evidence for a phone call.
 */

const TOTAL = 'What is my total?';
const STATUS = 'What is the status of my request?';
const UNCLEAR = 'What about that one?';
const TEA = 'How much is the tea?';
const ONE_LOAF_SHOWN = 'One loaf is on the register.';
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';
/** The review comes by itself within this long. */
const REVIEW_WITHIN_MS = 35_000;

async function hearAll(world: World, caller: Caller): Promise<void> {
  expect(await untilSilent(world, caller), 'nothing more by itself').toEqual([]);
}

/** What the caller asked for and what became of it, and the bill at the end. */
function expectFourRequests(demo: WatchedDemo): void {
  const { cards, actions } = demo;
  const lines = demo.bill()?.lines;
  const last = new Map(cards.map(({ requestId, status }) => [requestId, status]));
  expect([...last.values()].filter((status) => status === 'WITHDRAWN')).toHaveLength(1);
  expect([...last.values()].filter((status) => status === 'VERIFIED')).toHaveLength(2);
  expect(last.size, 'requests sent').toBe(4);
  expect(actions.filter((action) => action === 'ApplyRequest')).toHaveLength(2);
  expect(lines?.find(({ sku }) => sku === ITEMS.coffee.sku)?.quantity).toBe(1);
  expect(lines?.find(({ sku }) => sku === ITEMS.bread.sku)?.quantity).toBe(1);
}

/** The review total was said just now. The caller stays quiet, and the demo ends. */
async function endsQuietly(world: World, caller: Caller, demo: WatchedDemo): Promise<void> {
  expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
  await expectQuietEnd(world, caller, reviewTotal(86_000));
  await expectClosingWords(world, caller);
}

describe('[T02] a whole demo by voice', () => {
  it('[T02][T03] welcome to end with no key pressed and none named: a correction, a no, a withdrawal, a question back, one failure of the model, one cough and one repeat; the caller hears 1,140, 900 and 860 rupees', async () => {
    const shop = await openShop();
    const { world } = shop;
    const { model } = world;
    const caller = await demoBySpeech(shop, NUMBER_A);
    const demo = shop.demoOf(caller);
    const says = (words: string): Promise<string[]> => speakUp(world, caller, words);
    const reads = async (request: SpokenRequest): Promise<void> => {
      model.whenAsked(request.words, request.answer);
      expect(await says(request.words)).toEqual([request.readback]);
      await caller.hearReadbackOut();
    };
    /** Read back, confirmed, received. The simulated cashier has not begun its review. */
    const asks = async (request: SpokenRequest): Promise<void> => {
      const cards = demo.cards.length;
      await reads(request);
      expect(demo.cards, 'a readback sends nothing').toHaveLength(cards);
      expect(await answer(world, caller, 'Yes.')).toEqual([SENDING]);
      await caller.hearEverythingOut();
      expect(caller.heard()).toEqual([RECEIVED]);
    };
    /** The review comes by itself, and its outcome is heard once. */
    const outcome = async (line: string): Promise<void> => {
      const ear = new Listener(world, caller);
      await ear.until(() => ear.text().includes(ASK_ANOTHER), REVIEW_WITHIN_MS, 'the outcome');
      await ear.pass(3_000);
      expect(ear.text()).toEqual([line, ASK_ANOTHER]);
    };

    model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await says(TOTAL)).toEqual([totalLine(SAMPLE)]);
    await hearAll(world, caller);
    // "Repeat", the status and "I'm finished" have no scripted answer: the model is not asked.
    expect(await says('Repeat.')).toEqual([totalLine(SAMPLE)]);
    await hearAll(world, caller);

    model.whenAsked(TEA, unreachableAnswer());
    expect(await says(TEA)).toEqual([RECOVERY_PROMPT]);
    await hearAll(world, caller);
    model.whenAsked(
      TEA,
      aboutItem('tea', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    expect(await says(TEA)).toEqual([expect.stringMatching(/\btea\b.*\brupees\b/i)]);
    await hearAll(world, caller);

    // A cough ends a question that is still being worked out, and no words follow it.
    model.whenAsked(
      TEA,
      aboutItem('tea', (ref) => ({ kind: 'query', field: 'unitPrice', ref }), { delayMs: 1_200 }),
    );
    expect(await says(TEA)).toEqual([]);
    caller.relay.interrupt('');
    await world.settle();
    await world.pass(6_000);
    expect(caller.heard()).toEqual([DID_NOT_CATCH]);
    await hearAll(world, caller);

    model.whenAsked(UNCLEAR, plainAnswer({ kind: 'clarify' }));
    const back = await says(UNCLEAR);
    expect(back).toHaveLength(1);
    expect(back[0]).toMatch(/\?$/);
    await hearAll(world, caller);

    // A request that the caller says no to, and one that they take back.
    await reads(NO_BREAD);
    expect(await answer(world, caller, 'No.')).toEqual([REFUSED.draft]);
    expect(demo.cards, 'a no sends nothing').toEqual([]);
    await hearAll(world, caller);
    await asks(NO_BREAD);
    expect(await says(STATUS)).toEqual([RECEIVED, withdrawOffer('bread')]);
    await caller.hearReadbackOut();
    expect(demo.cards.at(-1)?.status, 'an offer withdraws nothing').toBe('DELIVERED');
    expect(await answer(world, caller, 'Yes.')).toContain(withdrawn('bread', ONE_LOAF_SHOWN));
    expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
    await untilSilent(world, caller);

    await asks(ONE_COFFEE);
    expect(demo.bill()?.totalPaise, 'the request alone changes nothing').toBe(SAMPLE);
    await outcome(billNowShows('one packet', 90_000));
    await asks(TEA_DISCOUNT);
    await outcome(TEA_REVIEWED);
    await asks(RICE_DISCOUNT);
    await outcome(riceDiscountApplied(86_000));

    expectFourRequests(demo);
    expect(await says("I'm finished.")).toEqual([reviewTotal(86_000)]);
    await endsQuietly(world, caller, demo);
    expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
    expectNoKey(caller.lines(), 'a line of a demo by voice alone');
  });
});

describe('[T12] a whole demo with keys alone', () => {
  it.each([
    { how: 'with nothing said', outOfReach: false },
    { how: 'with the model out of reach for everything the caller says', outOfReach: true },
  ])(
    '[T02][T03][T12] $how: 1, then a correction, a no, a withdrawal, a repeat and the rice offer from the keypad menu, 9 for each review and 8 at the end; the caller hears 1,140, 900 and 860 rupees',
    async ({ outOfReach }) => {
      const shop = await openShop();
      const { world } = shop;
      const caller = await startDemo(shop, NUMBER_A);
      const demo = shop.demoOf(caller);
      let failures = 0;
      const press = async (key: string, ...lines: readonly string[]): Promise<void> => {
        expect(await caller.press(key), `the key ${key}`).toEqual(lines);
        await caller.hearReadbackOut();
      };
      /** Words that nothing comes of, then keys right after them, up to the readback. */
      const chooses = async (steps: readonly (readonly [string, string])[]): Promise<void> => {
        const cards = demo.cards.length;
        if (outOfReach) {
          failures += 1;
          const words = `Please help me with number ${String(failures)} of my list.`;
          world.model.whenAsked(words, unreachableAnswer());
          expect(await caller.say(words)).toEqual([RECOVERY_PROMPT]);
          await caller.hearOut();
        }
        for (const [key, line] of steps) await press(key, line);
        expect(demo.cards, 'a readback sends nothing').toHaveLength(cards);
      };
      const sends = async (): Promise<void> => {
        expect(await caller.press('1')).toEqual([SENDING]);
        await caller.hearEverythingOut();
        expect(caller.heard()).toEqual([RECEIVED]);
      };
      const reviewed = async (line: string): Promise<void> => {
        expect(await untilSilent(world, caller, await caller.press('9'))).toEqual([
          line,
          ASK_ANOTHER,
        ]);
      };

      await press('3', totalLine(SAMPLE));
      await press('7', totalLine(SAMPLE));

      const removeBread = [
        ['#', menuOpened('Instant coffee, two packets')],
        ['2', menuItem('Rice, one bag')],
        ['2', menuItem('Bread, one loaf')],
        ['1', menuActions('bread')],
        ['2', NO_BREAD.readback],
      ] as const;
      await chooses(removeBread);
      await press('2', REFUSED.draft);
      expect(demo.cards, 'a 2 sends nothing').toEqual([]);
      await chooses(removeBread);
      await sends();
      await press('6', RECEIVED, withdrawOffer('bread'));
      expect(demo.cards.at(-1)?.status, 'an offer withdraws nothing').toBe('DELIVERED');
      expect(await caller.press('1')).toContain(withdrawn('bread', ONE_LOAF_SHOWN));
      expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
      await untilSilent(world, caller);

      await chooses([
        ['#', menuOpened('Instant coffee, two packets')],
        ['1', menuActions('instant coffee')],
        ['1', NEW_QUANTITY],
        ['1#', ONE_COFFEE.readback],
      ]);
      await sends();
      expect(demo.bill()?.totalPaise, 'the request alone changes nothing').toBe(SAMPLE);
      await reviewed(billNowShows('one packet', 90_000));
      await press('3', totalLine(90_000));

      await chooses([
        ['#', menuOpened('Instant coffee, one packet')],
        ['2', menuItem('Rice, one bag')],
        ['2', menuItem('Bread, one loaf')],
        ['2', menuItem('Tea, one box')],
        ['1', menuActions('tea')],
        ['4', TEA_DISCOUNT.readback],
      ]);
      await sends();
      await reviewed(TEA_REVIEWED);

      await chooses([
        ['#', menuOpened('Instant coffee, one packet')],
        ['2', menuItem('Rice, one bag')],
        ['1', menuActions('rice')],
        ['4', RICE_DISCOUNT.readback],
      ]);
      await sends();
      await reviewed(riceDiscountApplied(86_000));

      expectFourRequests(demo);
      expect(await caller.press('8')).toEqual([reviewTotal(86_000)]);
      await endsQuietly(world, caller, demo);
      expect(world.model.asked(), 'the keys ask the model nothing').toHaveLength(failures);
      expect(received(world, caller, 'prompt'), 'what was said').toBe(outOfReach ? 5 : 0);
    },
  );
});

describe('[T02] the start of a demo', () => {
  it('[T02][F08] by voice and with 1 it is the same line, and it names no key', async () => {
    const shop = await openShop();
    const { world } = shop;
    const spoken = await demoBySpeech(shop, NUMBER_A);
    const keyed = await world.dial(NUMBER_A);
    const lines = await keyed.press('1');
    expectDemoStarted(lines);
    expect(lines).toEqual([
      'This is a solo demo, and the cashier is simulated. Ask about your bill, for example, how many coffees.',
    ]);
    expect(spoken.lines().at(-1)).toBe(lines[0]);
  });
});
