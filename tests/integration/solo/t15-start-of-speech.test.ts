import { describe, expect, it } from 'vitest';

import { expectModelNeverAsked } from '../voice/spoken-support.js';
import {
  GUARD_MS,
  SAY_AGAIN,
  SENTENCE,
  SIGN_NAMES,
  atWelcome,
  expectNotLogged,
  giveSign,
  sendWords,
  type BeforeLink,
  type Sign,
} from '../voice/start-of-speech-support.js';
import {
  NO_BREAD,
  NUMBER_A,
  SAMPLE,
  SENDING,
  expectDemoStarted,
  openRealShop,
  reviewTotal,
} from './helpers/index.js';

/*
 * Speech before a mode is chosen is never sent to the language model (docs/FEATURES.md, F01 and
 * section 8; docs/TEST_PLAN.md, T15). A demo begins at once with 1 or with words, and words can come
 * after its start that began at the welcome. The rule of times has its tables in
 * tests/integration/voice; here are the welcome before the start, and the bill of the demo.
 */

const SIGNS: readonly (readonly [name: string, sign: Sign])[] = (
  ['speaking', 'stopped', 'partial', 'interrupt'] as const
).map((sign) => [SIGN_NAMES[sign], sign]);

const FINISHED = "I'm finished";

/** The demo is as it began: its bill, and nothing asked of its simulated cashier. */
function expectUnchanged({ shop, caller }: BeforeLink): void {
  const demo = shop.demoOf(caller);
  expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE });
  expect(demo.cards, 'no card').toEqual([]);
  expect(demo.actions, 'nothing asked of the simulated cashier').toEqual([]);
}

describe('[T15] a sign of speech at the welcome, before the 1 that starts a demo', () => {
  it.each(SIGNS)(
    '[T15][F01] %s at the welcome: the words in the demo are not used, though a new sign came 5 s after its start and 1 s before them',
    async (_name, sign) => {
      const at = await atWelcome('key');
      await giveSign(at.world, at.caller, sign);
      const call = await at.link();
      await call.expectNotUsed({
        text: SENTENCE,
        wordsAt: 6_000,
        signs: [{ sign: 'speaking', at: 5_000 }],
      });
      expectModelNeverAsked(at.world);
      await call.expectNextAnswered();
      await call.expectSilence({ askedAgain: 1 });
    },
  );

  it.each(SIGNS)(
    '[T15][F01] %s at the welcome: the words in the demo are not used, though they come 20 s after its start',
    async (_name, sign) => {
      const at = await atWelcome('key');
      await giveSign(at.world, at.caller, sign);
      const call = await at.link();
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 20_000 });
      await call.expectNextAnswered();
    },
  );
});

describe('[T15] words that may have begun before the demo do nothing in it', () => {
  it.each(['key', 'words'] as const)(
    '[T15][F06] a demo started by %s: "I\'m finished" with an unknown start marks nothing ready; said again, at once, it does',
    async (by) => {
      const at = await atWelcome(by);
      const call = await at.link();
      await call.expectNotUsed({ text: FINISHED, wordsAt: 100 });
      expectUnchanged(at);
      expect(await sendWords(at.world, at.caller, FINISHED)).toEqual([reviewTotal(SAMPLE)]);
      expect(at.shop.demoOf(at.caller).bill()?.state).toBe('READY');
      expectModelNeverAsked(at.world);
    },
  );

  it('[T15][F06] "I\'m finished" whose sign came inside the guard window marks nothing ready', async () => {
    const at = await atWelcome('key');
    const call = await at.link();
    await call.expectNotUsed({
      text: FINISHED,
      wordsAt: 1_200,
      signs: [{ sign: 'speaking', at: GUARD_MS - 1 }],
    });
    expectUnchanged(at);
  });

  it.each([NO_BREAD.words, 'remove the bread', 'yes'])(
    '[T15][F05] "%s" with an unknown start prepares nothing: the bill stays, a 1 sends nothing, and there is no card',
    async (text) => {
      const at = await atWelcome('key');
      const call = await at.link();
      await call.expectNotUsed({ text, wordsAt: 100 });
      expect(await at.caller.press('1'), 'there is nothing to consent to').not.toContain(SENDING);
      await at.caller.hearEverythingOut();
      at.caller.heard();
      expectUnchanged(at);
      expectModelNeverAsked(at.world);
    },
  );

  it('[T15][F05] the request said again is read back: the first time changed nothing for it', async () => {
    const at = await atWelcome('key');
    const { world, caller } = at;
    const call = await at.link();
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: 100 });
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    await call.at(200);
    expect(await sendWords(world, caller, NO_BREAD.words)).toEqual([NO_BREAD.readback]);
    expect(world.model.asked()).toEqual([NO_BREAD.words]);
    expectUnchanged(at);
  });
});

describe('[T15] on the server’s own app', () => {
  it('[T15][F01][F06] "I\'m finished" right after 1: the caller is asked to say it again', async () => {
    const world = await openRealShop();
    const caller = await world.dial(NUMBER_A);
    expectDemoStarted(await caller.press('1'));
    await world.pass(100);
    expect(await sendWords(world, caller, FINISHED)).toEqual([SAY_AGAIN]);
    expectNotLogged(world, FINISHED);
  });

  it('[T15][F01][F06] "I\'m finished" begun after the guard window: the caller hears the review total', async () => {
    const world = await openRealShop();
    const caller = await world.dial(NUMBER_A);
    expectDemoStarted(await caller.press('1'));
    await world.pass(GUARD_MS);
    await giveSign(world, caller, 'speaking');
    await world.pass(700);
    expect(await sendWords(world, caller, FINISHED)).toEqual([reviewTotal(SAMPLE)]);
  });
});
