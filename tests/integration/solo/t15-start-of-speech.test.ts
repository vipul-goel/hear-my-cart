import { describe, expect, it } from 'vitest';

import { expectModelNeverAsked } from '../voice/spoken-support.js';
import {
  BEGUN_BEFORE,
  GUARD_MS,
  HANDED_OVER_MS,
  SAY_AGAIN,
  SENTENCE,
  SIGN_NAMES,
  TOTAL_QUESTION,
  atWelcome,
  expectBothKeptOut,
  expectNotLogged,
  giveSign,
  linkedWhileSpeaking,
  sendWords,
  type BeforeLink,
  type Sign,
} from '../voice/start-of-speech-support.js';
import {
  NO_BREAD,
  NUMBER_A,
  SCANS_FIRST,
  SENDING,
  expectDemoStarted,
  expectOnlyScanned,
  openRealShop,
  untilReviewTotal,
  untilScanned,
} from './helpers/index.js';

/*
 * Speech before a mode is chosen is never sent to the language model (docs/FEATURES.md, F01 and
 * section 8; docs/TEST_PLAN.md, T15). A demo begins at once with 1 or with words, and words can come
 * after its start that began at the welcome. The rule of times has its tables in
 * tests/integration/voice; here are the welcome before the start, and the bill of the demo.
 */

const SIGNS: readonly (readonly [name: string, sign: Sign])[] = (
  ['speaking', 'turnStart', 'turnInterim', 'stopped', 'unreadable', 'partial', 'interrupt'] as const
).map((sign) => [SIGN_NAMES[sign], sign]);

const FINISHED = "I'm finished";

/**
 * The demo goes on as it began: its bill holds what its simulated cashier scanned by itself, and
 * nothing else was asked of that cashier.
 */
function expectUnchanged({ shop, caller }: BeforeLink): void {
  const demo = shop.demoOf(caller);
  expectOnlyScanned(demo);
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

  it.each(BEGUN_BEFORE)(
    '[T15][F01] two sentences begun at the welcome, with their words $firstAt and $secondAt ms after the start: the model is given neither, the log holds neither, the caller is asked each time, and a question begun later is answered',
    async (times) => {
      await expectBothKeptOut(await linkedWhileSpeaking(await atWelcome('key')), times);
    },
  );

  it('[T15][F01] a sentence begun at the welcome, with its words as the guard window ends: it is not used, nor are the next words, 50 ms later', async () => {
    const call = await linkedWhileSpeaking(await atWelcome('key'));
    await call.expectNotUsed({ text: SENTENCE, wordsAt: GUARD_MS, openingMayWait: true });
    await call.expectNotUsed({
      text: TOTAL_QUESTION,
      wordsAt: GUARD_MS + 50,
      openingMayWait: true,
    });
    expectModelNeverAsked(call.world);
    await call.expectLaterAnswered();
  });

  it('[T15][F01] a sentence begun at the welcome, with its words 2,520 ms after the start: it is not used, and the next words, 50 ms later, are', async () => {
    const call = await linkedWhileSpeaking(await atWelcome('key'));
    await call.expectNotUsed({ text: SENTENCE, wordsAt: HANDED_OVER_MS, openingMayWait: true });
    await call.expectUsed({
      text: TOTAL_QUESTION,
      wordsAt: HANDED_OVER_MS + 50,
      openingMayWait: true,
    });
  });
});

describe('[T15] words that may have begun before the demo do nothing in it', () => {
  it.each(['key', 'words'] as const)(
    '[T15][F06] a demo started by %s: "I\'m finished" inside the guard window marks nothing ready, nor does it said again at once',
    async (by) => {
      const at = await atWelcome(by);
      const call = await at.link();
      await call.expectNotUsed({ text: FINISHED, wordsAt: 100 });
      await call.expectNotUsed({ text: FINISHED, wordsAt: 100 });
      expectUnchanged(at);
      expectModelNeverAsked(at.world);
    },
  );

  it.each(['key', 'words'] as const)(
    '[T15][F06] a demo started by %s: "I\'m finished" with an unknown start as the guard window ends marks nothing ready, nor does it said again at once; begun certainly later, it does',
    async (by) => {
      const at = await atWelcome(by);
      const call = await at.link();
      await call.expectNotUsed({ text: FINISHED, wordsAt: GUARD_MS });
      await call.expectNotUsed({ text: FINISHED, wordsAt: GUARD_MS });
      expectUnchanged(at);
      expect(await call.utter(call.begunLater(FINISHED))).toEqual([SCANS_FIRST]);
      await untilReviewTotal(at.world, at.caller);
      expect(at.shop.demoOf(at.caller).bill()?.state).toBe('READY');
      expectModelNeverAsked(at.world);
    },
  );

  it.each(['key', 'words'] as const)(
    '[T15][F06] a demo started by %s: "I\'m finished" with an unknown start 2,520 ms after it marks nothing ready; said again, at once, it does',
    async (by) => {
      const at = await atWelcome(by);
      const call = await at.link();
      await call.expectNotUsed({ text: FINISHED, wordsAt: HANDED_OVER_MS });
      expectUnchanged(at);
      expect(await sendWords(at.world, at.caller, FINISHED)).toEqual([SCANS_FIRST]);
      await untilReviewTotal(at.world, at.caller);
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

  it('[T15][F05] the request said again inside the guard window is asked for again too, and prepares nothing', async () => {
    const at = await atWelcome('key');
    const call = await at.link();
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: 100 });
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: 200 });
    expectUnchanged(at);
    expectModelNeverAsked(at.world);
  });

  it('[T15][F05] the request said again after unused words 2,520 ms after the start, once the bread is scanned, is read back: the first time changed nothing for it', async () => {
    const at = await atWelcome('key');
    const { shop, world, caller } = at;
    const call = await at.link();
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: HANDED_OVER_MS });
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    await caller.hearEverythingOut();
    await untilScanned(shop, caller);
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

  it('[T15][F01][F06] "I\'m finished" begun after the guard window: the rest is scanned, and the caller hears the review total', async () => {
    const world = await openRealShop();
    const caller = await world.dial(NUMBER_A);
    expectDemoStarted(await caller.press('1'));
    // Two words are used from 3,720 ms after the start on.
    await world.pass(3_000);
    await giveSign(world, caller, 'speaking');
    await world.pass(720);
    expect(await sendWords(world, caller, FINISHED)).toEqual([SCANS_FIRST]);
    await untilReviewTotal(world, caller);
  });
});
