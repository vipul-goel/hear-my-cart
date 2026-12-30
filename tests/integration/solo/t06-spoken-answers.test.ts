import { describe, expect, it } from 'vitest';

import {
  BARE_ANSWERS,
  CASHIER_WORDS,
  KINDS,
  QUESTIONS,
  REFUSED,
  WRONG_ANSWERS,
  YES_COUNTS_MS,
  YES_TOO_EARLY,
  answer,
  askForOne,
  askToWithdraw,
  asksAgain,
  freshYesAfter,
  listen,
  scriptOtherWords,
  speakUp,
  yesWithNoSign,
  type Kind,
} from '../staffed/t06-spoken-support.js';
import {
  BRISK_WORD_MS,
  ITEMS,
  NUMBER_A,
  RECEIVED,
  SENDING,
  openShop,
  startDemo,
  type Caller,
  type Shop,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * Consent by a spoken yes in a solo demo, over whole calls (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05, F06 "Solo mode" and section 6.5). The simulated cashier reviews by itself,
 * but not while an offer to withdraw waits. The playback tracker is the scripted one; nothing here is
 * evidence for a live call.
 */

interface Asked {
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  readonly kind: Kind;
  readonly bill: string;
}

/** Asks the question on a demo with nothing playing. It is being read. */
async function ask({ world, caller, kind }: Omit<Asked, 'bill'>): Promise<void> {
  if (kind === 'draft') await askForOne(world, caller);
  else await askToWithdraw(caller);
}

/** One coffee instead of two was asked for and sent with a fresh 1. Its receipt was heard. */
async function sendOne(world: World, caller: Caller): Promise<void> {
  await askForOne(world, caller);
  await caller.hearReadbackOut();
  expect(await caller.press('1')).toEqual([SENDING]);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([RECEIVED]);
}

/** A demo in which the question was asked just now. */
async function openAsked(kind: Kind): Promise<Asked> {
  const shop: Shop = await openShop();
  const { world } = shop;
  scriptOtherWords(world);
  const caller = await startDemo(shop, NUMBER_A);
  caller.wordMs = BRISK_WORD_MS;
  if (kind === 'withdrawal') await sendOne(world, caller);
  const demo = shop.demoOf(caller);
  const asked = { world, caller, demo, kind };
  await ask(asked);
  return { ...asked, bill: JSON.stringify(demo.bill()) };
}

/** What the simulated cashier decided. */
const decisions = ({ demo }: Asked): string[] =>
  demo.actions.filter((action) => action !== 'CardRendered');

const requestsOf = ({ demo }: Asked): number =>
  new Set(demo.cards.map(({ requestId }) => requestId)).size;

/** No request was sent and none withdrawn, nothing was decided, and the bill is as it was. */
function expectNothingDone(asked: Asked): void {
  const { demo, kind, bill } = asked;
  if (kind === 'draft') expect(demo.cards, 'cards').toEqual([]);
  else {
    expect(requestsOf(asked), 'requests').toBe(1);
    expect(demo.cards.at(-1)?.status, 'the request').toBe('DELIVERED');
  }
  expect(decisions(asked), 'the simulated cashier').toEqual([]);
  expect(JSON.stringify(demo.bill())).toBe(bill);
}

/** What the question asks for was done once, and the bill is as it was. */
function expectDoneOnce(asked: Asked): void {
  const { demo, kind, bill } = asked;
  expect(requestsOf(asked), 'requests').toBe(1);
  expect(demo.cards.filter(({ status }) => status === 'WITHDRAWN')).toHaveLength(
    kind === 'draft' ? 0 : 1,
  );
  if (kind === 'withdrawal') expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
  expect(decisions(asked), 'nothing is decided yet').toEqual([]);
  expect(JSON.stringify(demo.bill())).toBe(bill);
}

/** The lines playing are heard out, and a moment passes: less than the review waits for. */
async function hearAll({ world, caller }: Asked): Promise<void> {
  await caller.hearEverythingOut();
  await world.pass(1_000);
  await caller.hearEverythingOut();
  caller.heard();
}

describe.each(KINDS)('[T06] a spoken answer to a %s in a solo demo', (kind) => {
  it.each(WRONG_ANSWERS.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s does nothing; the question comes again, and one fresh yes to it counts once (EC-CONS-01)',
    async (_title, wrong) => {
      const asked = await openAsked(kind);
      const { world, caller } = asked;
      const said = await wrong.give(world, caller);
      expectNothingDone(asked);
      await freshYesAfter(wrong, world, caller, kind, said, () => {
        expectNothingDone(asked);
      });
      await hearAll(asked);
      expectDoneOnce(asked);
    },
  );

  it('[T06] a yes with no sign of when it began does it once when its word comes at its time', async () => {
    const asked = await openAsked(kind);
    await yesWithNoSign(asked.world, asked.caller, YES_COUNTS_MS);
    await hearAll(asked);
    expectDoneOnce(asked);
  });

  it('[T06] a yes that came too soon is told so and gets the question again, word for word', async () => {
    const asked = await openAsked(kind);
    const { world, caller } = asked;
    await caller.hearReadbackOut();
    await world.pass(500);
    expect(await caller.say('Yes.')).toEqual([YES_TOO_EARLY[kind], QUESTIONS[kind]]);
    expectNothingDone(asked);
  });

  it('[T06] a yes, a 1 and a yes again do it once', async () => {
    const asked = await openAsked(kind);
    const { world, caller } = asked;
    await caller.hearReadbackOut();
    await answer(world, caller, 'Yes.');
    await caller.press('1');
    await speakUp(world, caller, 'Yes.');
    await hearAll(asked);
    expectDoneOnce(asked);
  });

  // Each on a call of its own: a request waits only so long for its review by itself.
  it.each<readonly [string, (asked: Asked) => Promise<string[]>]>([
    ['a no over the question', ({ caller }) => caller.say('No.')],
    [
      'a no after its end',
      async ({ world, caller }) => {
        await caller.hearReadbackOut();
        return answer(world, caller, 'No, thanks.');
      },
    ],
    ['a 2', ({ caller }) => caller.press('2')],
  ])('[T06] %s ends it, and a 1 after it does nothing', async (_title, refuse) => {
    const asked = await openAsked(kind);
    expect(await refuse(asked)).toEqual([REFUSED[kind]]);
    expectNothingDone(asked);
    await asked.caller.press('1');
    // Not every line is heard out: the open request would come to its review by itself meanwhile.
    await asked.world.pass(1_000);
    asked.caller.heard();
    expectNothingDone(asked);
  });

  it.each(CASHIER_WORDS)(
    '[T06] "%s" at the question sends, withdraws and decides nothing, and the question comes again',
    async (words) => {
      const asked = await openAsked(kind);
      const { world, caller } = asked;
      await caller.hearReadbackOut();
      expect(asksAgain(await answer(world, caller, words), kind)).toBe(true);
      expectNothingDone(asked);
    },
  );
});

describe('[T06] in a solo demo', () => {
  it.each([
    ['by voice and then by key', ['voice', 'key']],
    ['by key and then by voice', ['key', 'voice']],
  ] as const)(
    '[T06] a request confirmed %s, and withdrawn in between: one request each time',
    async (_title, ways) => {
      const asked = await openAsked('draft');
      const { world, caller, demo } = asked;
      for (const [index, way] of ways.entries()) {
        if (index > 0) await askForOne(world, caller);
        await caller.hearReadbackOut();
        expect(requestsOf(asked)).toBe(index);
        if (way === 'voice') await answer(world, caller, 'Yes.');
        else await caller.press('1');
        await caller.hearEverythingOut();
        caller.heard();
        expect(requestsOf(asked)).toBe(index + 1);
        expect(demo.cards.at(-1)).toMatchObject({ status: 'DELIVERED', requestedQuantity: 1 });
        // The request is taken back in the other way, so that the item is free again.
        await askToWithdraw(caller);
        await caller.hearReadbackOut();
        if (way === 'voice') await caller.press('1');
        else await answer(world, caller, 'Yes.');
        expect(demo.cards.at(-1)?.status).toBe('WITHDRAWN');
        await hearAll(asked);
      }
      expect(decisions(asked)).toEqual([]);
      expect(demo.bill()?.lines.find(({ sku }) => sku === ITEMS.coffee.sku)?.quantity).toBe(2);
    },
  );

  it('[T06] with a request that waits for its review, no words of the caller decide it', async () => {
    const asked = await openAsked('withdrawal');
    const { world, caller } = asked;
    expect(await caller.press('2')).toEqual([REFUSED.withdrawal]);
    for (const words of [...CASHIER_WORDS, ...BARE_ANSWERS]) {
      await speakUp(world, caller, words);
      expectNothingDone(asked);
    }
    // Left alone, the simulated cashier decides it by itself, once.
    await listen(world, caller, 40_000);
    expect(decisions(asked)).toEqual(['ApplyRequest']);
  });
});
