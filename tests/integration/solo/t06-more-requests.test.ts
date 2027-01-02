import { describe, expect, it } from 'vitest';

import {
  ABOUT_TEA,
  ADD_ONE,
  A_BAG,
  LAPSED,
  askFor,
  confirm,
  freshYes,
  hearAgain,
  saysOnly,
  titled,
  yesAndOne,
  type Ask,
} from '../staffed/offer-support.js';
import {
  REFUSED,
  WRONG_ANSWERS,
  answer,
  listen,
  scriptOtherWords,
  speakUp,
} from '../staffed/t06-spoken-support.js';
import {
  BRISK_WORD_MS,
  NUMBER_A,
  SENDING,
  openShop,
  startDemo,
  type Caller,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * Consent to an item to be added, to a topic for the cashier and to an offer of the call in a solo
 * demo (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05 and F06 "Solo mode"): what holds at a staffed
 * checkout holds here.
 */

interface Asked {
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  readonly ask: Ask;
  readonly asks: string;
  readonly bill: string;
}

async function openAsked(ask: Ask): Promise<Asked> {
  const shop = await openShop();
  const { world } = shop;
  scriptOtherWords(world);
  const caller = await startDemo(shop, NUMBER_A);
  caller.wordMs = BRISK_WORD_MS;
  const demo = shop.demoOf(caller);
  const bill = JSON.stringify(demo.bill());
  const asks = await askFor(world, caller, ask);
  return { world, caller, demo, ask, asks, bill };
}

function expectNothingSent({ demo, bill }: Asked): void {
  expect(demo.cards, 'cards').toEqual([]);
  expect(demo.actions).toEqual([]);
  expect(JSON.stringify(demo.bill())).toBe(bill);
}

/** One request, which is this one and holds nothing of the words; the bill is as it was. */
function expectSentOnce({ demo, ask, bill }: Asked): void {
  expect(new Set(demo.cards.map(({ requestId }) => requestId)).size, 'requests').toBe(1);
  const [card] = demo.cards;
  if (card === undefined) throw new Error('No card.');
  expect(saysOnly(card)).toEqual(ask.card);
  expect(JSON.stringify(demo.cards)).not.toMatch(ask.typed);
  expect(JSON.stringify(demo.bill())).toBe(bill);
}

const OTHER_WORDS = ['a yes with other words', 'an unclear answer'];
const WRONG = WRONG_ANSWERS.filter(({ title }) => !OTHER_WORDS.includes(title));
const UNCLEAR = WRONG_ANSWERS.filter(({ title }) => OTHER_WORDS.includes(title));

describe.each(titled([ADD_ONE, A_BAG, ABOUT_TEA]))('[T06] %s in a solo demo', (_title, ask) => {
  it.each(WRONG.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s sends nothing; the question comes again, and one fresh yes to it sends one (EC-CONS-01)',
    async (_wrong, wrong) => {
      const asked = await openAsked(ask);
      const { world, caller, asks } = asked;
      await wrong.give(world, caller);
      expectNothingSent(asked);
      await freshYes(world, caller, asks, wrong, () => {
        expectNothingSent(asked);
      });
      await listen(world, caller, 1_000);
      expectSentOnce(asked);
    },
  );

  it.each(UNCLEAR.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s sends nothing; a request is asked for again, and an offer is given up, with a yes after it sending nothing',
    async (_wrong, wrong) => {
      const asked = await openAsked(ask);
      const { world, caller, asks } = asked;
      const said = await wrong.give(world, caller);
      expectNothingSent(asked);
      const again = said.some((line) => line.includes(asks));
      expect(again, 'the question is read again').toBe(!ask.offered);
      await caller.hearReadbackOut();
      await answer(world, caller, 'Yes.');
      await listen(world, caller, 1_000);
      if (ask.offered) expectNothingSent(asked);
      else expectSentOnce(asked);
    },
  );

  it.each(['yes', '1'] as const)(
    '[T06] a fresh %s sends it once, and a second yes and a second 1 add none',
    async (way) => {
      const asked = await openAsked(ask);
      const { world, caller } = asked;
      expect((await confirm(world, caller, way))[0]).toBe(SENDING);
      expectSentOnce(asked);
      await caller.press('1');
      await speakUp(world, caller, 'Yes.');
      await listen(world, caller, 1_000);
      expectSentOnce(asked);
    },
  );

  it.each(['No.', '2'])('[T06] %s ends it, and no answer after that sends it', async (no) => {
    const asked = await openAsked(ask);
    const { world, caller } = asked;
    await caller.hearReadbackOut();
    expect(no === '2' ? await caller.press('2') : await answer(world, caller, no)).toEqual([
      REFUSED.draft,
    ]);
    await yesAndOne(world, caller);
    expectNothingSent(asked);
  });

  it('[T06] nobody answers: nothing is sent, and a yes and a 1 long after it send nothing', async () => {
    const asked = await openAsked(ask);
    const { world, caller } = asked;
    await caller.hearReadbackOut();
    const said = await listen(world, caller, 50_000);
    expect(said.filter((line) => line === LAPSED)).toHaveLength(ask.offered ? 1 : 0);
    await yesAndOne(world, caller);
    expectNothingSent(asked);
  });

  it.each(['by voice', 'by key'] as const)(
    '[T06] sent, it is withdrawn %s: an early answer withdraws nothing, a fresh one withdraws it once',
    async (by) => {
      const asked = await openAsked(ask);
      const { world, caller, demo } = asked;
      await confirm(world, caller, '1');
      await caller.hearEverythingOut();
      caller.heard();
      const withdrawn = (): number =>
        demo.cards.filter(({ status }) => status === 'WITHDRAWN').length;
      const offer = (await caller.press('6')).at(-1) ?? '';
      const [question = ''] = /Do you want to withdraw your request[^?]*\?/.exec(offer) ?? [];
      expect(question, offer).not.toBe('');
      const give = (): Promise<string[]> =>
        by === 'by voice' ? speakUp(world, caller, 'Yes.') : caller.press('1');
      await give();
      expect(withdrawn(), 'too early').toBe(0);
      await hearAgain(world, caller, question);
      expect(withdrawn()).toBe(0);
      if (by === 'by voice') await answer(world, caller, 'Yes.');
      else await caller.press('1');
      expect(withdrawn()).toBe(1);
      await yesAndOne(world, caller);
      expect(withdrawn()).toBe(1);
      expect(new Set(demo.cards.map(({ requestId }) => requestId)).size).toBe(1);
      expect(JSON.stringify(demo.bill())).toBe(asked.bill);
    },
  );
});
