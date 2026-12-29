import { describe, expect, it } from 'vitest';

import { expectModelNeverAsked } from '../voice/spoken-support.js';
import {
  BEGUN_BEFORE,
  GUARD_MS,
  SAY_AGAIN,
  SENTENCE,
  SIGN_NAMES,
  TOTAL_QUESTION,
  expectBothKeptOut,
  expectNotLogged,
  giveSign,
  inWait,
  linkedWhileSpeaking,
  sendWords,
  type BeforeLink,
  type LinkedCall,
  type Sign,
} from '../voice/start-of-speech-support.js';
import {
  NO_BREAD,
  NUMBER_A,
  NUMBER_B,
  SENDING,
  WAITING_FOR_CASHIER,
  openWorld,
  type Cashier,
} from './helpers/index.js';

/*
 * Speech before pairing completes is never sent to the language model (docs/TEST_PLAN.md, T01;
 * docs/FEATURES.md, F01). Pairing completes with the cashier's accept, and words can come after it
 * that began before. The rule of times has its tables in tests/integration/voice; here are the wait
 * before the accept, the bill and its cashier, and two calls at once.
 */

const SIGNS: readonly (readonly [name: string, sign: Sign])[] = (
  ['speaking', 'stopped', 'unreadable', 'partial', 'interrupt'] as const
).map((sign) => [SIGN_NAMES[sign], sign]);

/** All that the lane holds, and what was sent to its register. */
function laneOf(cashier: Cashier): string {
  return JSON.stringify([cashier.bill(), cashier.cards(), cashier.pairing(), cashier.writes()]);
}

describe('[T01] a sign of speech in the wait for the cashier', () => {
  it.each(SIGNS)(
    '[T01][T15][F01] %s in the wait: the words after the link are not used, though a new sign came 5 s after the link and 1 s before them',
    async (_name, sign) => {
      const at = await inWait();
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
    '[T01][T15][F01] %s in the wait: the words after the link are not used, though they come 20 s after it',
    async (_name, sign) => {
      const at = await inWait();
      await giveSign(at.world, at.caller, sign);
      const call = await at.link();
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 20_000 });
      await call.expectNextAnswered();
    },
  );

  it('[T01][F01] words that ended in the wait take their signs with them: words that began 300 ms after the link are used', async () => {
    const at = await inWait();
    const { world, caller } = at;
    await giveSign(world, caller, 'speaking');
    await giveSign(world, caller, 'partial');
    expect(await sendWords(world, caller, SENTENCE)).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearEverythingOut();
    const call = await at.link();
    await call.expectUsed({
      text: TOTAL_QUESTION,
      wordsAt: 1_000,
      signs: [{ sign: 'speaking', at: GUARD_MS }],
    });
  });

  it('[T01][T15][F01] words that ended in the wait are not the first after the link: quick words with no sign after it are still not used', async () => {
    const at = await inWait();
    const { world, caller } = at;
    expect(await sendWords(world, caller, 'hello')).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearEverythingOut();
    const call = await at.link();
    await call.expectNotUsed({ text: SENTENCE, wordsAt: 100 });
    await call.expectNextNotUsed();
    expectModelNeverAsked(world);
    await call.expectLaterAnswered();
  });

  it('[T01][T15][F01] words that ended in the wait and words as the guard window ends: these are not used, and the next, at once, are', async () => {
    const at = await inWait();
    const { world, caller } = at;
    expect(await sendWords(world, caller, 'hello')).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearEverythingOut();
    const call = await at.link();
    await call.expectNotUsed({ text: SENTENCE, wordsAt: GUARD_MS });
    await call.expectNextAnswered();
  });

  it.each(BEGUN_BEFORE)(
    '[T01][T15][F01] two sentences begun in the wait, with their words $firstAt and $secondAt ms after the link: the model is given neither, the log holds neither, the caller is asked each time, and a question begun later is answered',
    async (times) => {
      await expectBothKeptOut(await linkedWhileSpeaking(await inWait()), times);
    },
  );

  it('[T01][T15][F01] a sentence begun in the wait, with its words as the guard window ends: it is not used, and the next words, 50 ms later, are', async () => {
    const call = await linkedWhileSpeaking(await inWait());
    await call.expectNotUsed({ text: SENTENCE, wordsAt: GUARD_MS, openingMayWait: true });
    await call.expectUsed({
      text: TOTAL_QUESTION,
      wordsAt: GUARD_MS + 50,
      openingMayWait: true,
    });
  });
});

describe('[T01] words that may have begun before the accept do nothing at the lane', () => {
  it.each(["I'm finished", NO_BREAD.words, 'remove the bread', 'yes'])(
    '[T01][T15][F06] "%s" with an unknown start: no answer but to say it again, no change on the bill, no card, and a 1 sends nothing',
    async (text) => {
      const at = await inWait();
      const { cashier, caller } = at;
      const call = await at.link();
      await call.at(100);
      const before = laneOf(cashier);
      await call.expectNotUsed({ text, wordsAt: 100 });
      expect(await caller.press('1'), 'there is nothing to consent to').not.toContain(SENDING);
      await caller.hearEverythingOut();
      caller.heard();
      expect(laneOf(cashier), 'the lane').toBe(before);
      expect(cashier.cards()).toEqual([]);
      expect(cashier.bill().state).toBe('SCANNING');
      expectModelNeverAsked(at.world);
    },
  );

  it('[T01][F05] the request said again inside the guard window is asked for again too, and said once more it is read back', async () => {
    const at = await inWait();
    const { world, caller, cashier } = at;
    const call = await at.link();
    await call.at(100);
    const before = laneOf(cashier);
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: 100 });
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: 200 });
    expect(laneOf(cashier), 'the lane').toBe(before);
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: GUARD_MS });
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    expect(await sendWords(world, caller, NO_BREAD.words)).toEqual([NO_BREAD.readback]);
    expect(world.model.asked()).toEqual([NO_BREAD.words]);
    expect(cashier.cards(), 'nothing is sent without a yes').toEqual([]);
  });

  it('[T01][F05] the request said again after unused words as the guard window ends is read back: the first time changed nothing for it', async () => {
    const at = await inWait();
    const { world, caller, cashier } = at;
    const call = await at.link();
    await call.expectNotUsed({ text: NO_BREAD.words, wordsAt: GUARD_MS });
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    await call.at(GUARD_MS + 100);
    expect(await sendWords(world, caller, NO_BREAD.words)).toEqual([NO_BREAD.readback]);
    expect(world.model.asked()).toEqual([NO_BREAD.words]);
    expect(cashier.cards(), 'nothing is sent without a yes').toEqual([]);
  });
});

describe('[T01] two calls, each with its own link', () => {
  /** One call linked for a while, which has said its first words, and one that waits. */
  async function oneLinkedOneWaiting(): Promise<{ a: LinkedCall; second: BeforeLink }> {
    const first = await inWait({ number: NUMBER_A });
    const a = await first.link();
    await a.expectUsed({
      text: SENTENCE,
      wordsAt: 1_000,
      signs: [{ sign: 'speaking', at: GUARD_MS }],
    });
    return { a, second: await inWait({ shop: first.shop, number: NUMBER_B }) };
  }

  it('[T01][T15][F01] words of the first call after the second’s link are not words of the second: its own quick words are not used', async () => {
    const { a, second } = await oneLinkedOneWaiting();
    const b = await second.link();
    await a.expectUsed({ text: 'and the trombone', wordsAt: a.now() });
    await b.expectNotUsed({ text: 'is it marmalade', wordsAt: 100 });
    await b.expectNextNotUsed();
    await b.expectLaterAnswered();
    expect(a.caller.lines()).not.toContain(SAY_AGAIN);
    expect(b.world.model.asked()).toEqual([SENTENCE, 'and the trombone', TOTAL_QUESTION]);
  });

  it('[T01][T15][F01] words of the first call as the second’s guard window ends do not count for the second: its own next words are not used', async () => {
    const { a, second } = await oneLinkedOneWaiting();
    const b = await second.link();
    await b.at(GUARD_MS);
    await a.expectUsed({ text: 'and the trombone', wordsAt: a.now() });
    await b.expectNotUsed({ text: 'is it marmalade', wordsAt: GUARD_MS + 50 });
    await b.expectNextAnswered();
    expect(a.caller.lines()).not.toContain(SAY_AGAIN);
  });

  it('[T01][F01] a sign of speech on the first call in the second’s wait is no sign of the second: its words that began after the guard window are used', async () => {
    const { a, second } = await oneLinkedOneWaiting();
    await giveSign(a.world, a.caller, 'speaking');
    await giveSign(a.world, a.caller, 'partial');
    const b = await second.link();
    await b.expectUsed({
      text: TOTAL_QUESTION,
      wordsAt: 1_000,
      signs: [{ sign: 'speaking', at: GUARD_MS }],
    });
  });
});

describe('[T01] on the server’s own app', () => {
  it('[T01][T15][F01] quick words after a link by keys: the caller is asked to say it again', async () => {
    const world = await openWorld({ app: 'failClosed' });
    const { caller } = await world.pair(await world.openLane(), await world.dial(NUMBER_A));
    await world.pass(100);
    expect(await sendWords(world, caller, SENTENCE)).toEqual([SAY_AGAIN]);
    expectNotLogged(world, SENTENCE);
  });

  it('[T01][T15][F01] words that began after the guard window: they get an answer, and not that one', async () => {
    const world = await openWorld({ app: 'failClosed' });
    const { caller } = await world.pair(await world.openLane(), await world.dial(NUMBER_A));
    await world.pass(GUARD_MS);
    await giveSign(world, caller, 'speaking');
    await world.pass(700);
    const lines = await sendWords(world, caller, TOTAL_QUESTION);
    expect(lines, 'an answer').toHaveLength(1);
    expect(lines).not.toContain(SAY_AGAIN);
  });
});
