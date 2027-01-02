import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ONE_COFFEE,
  ON_SCREEN,
  SENDING,
  aboutItem,
  expectUntouched,
  plainAnswer,
} from './helpers/index.js';
import {
  ABOUT_NONE,
  ABOUT_TEA,
  A_BAG,
  HOW_TO_SEND,
  LAPSED,
  LAPSE_MS,
  NO_ANSWER,
  OFFERS,
  askFor,
  confirm,
  expectNoCard,
  expectOneCard,
  openAsked,
  titled,
  yesAndOne,
  type Ask,
} from './offer-support.js';
import {
  QUESTIONS,
  SAY_YES_OR_NO,
  YES_TOO_EARLY,
  answer,
  listen,
  speakUp,
} from './t06-spoken-support.js';

/*
 * An offer that the call makes by itself, on whole staffed checkouts (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F02 and F05). A question without an answer in the data gets one short line and the
 * question whether to ask the cashier. Nothing but a fresh yes or a fresh 1 sends it, and it goes away
 * by itself. What a fresh answer and a wrong one do to it is tested with the other requests.
 */

const TOTAL_QUESTION = 'What is my total?';
const TOTAL = /one thousand one hundred forty rupees/;
const totalAnswer = plainAnswer({ kind: 'query', field: 'total' });

const ABOUT_BREAD: Ask = {
  ...ABOUT_TEA,
  title: 'the offer after a question about the bread',
  words: 'And when does the bread expire?',
  answer: aboutItem('bread', (ref) => ({
    kind: 'questions',
    questions: [{ ask: 'noData', of: 'named', refs: [ref], number: 0 }],
  })),
  question: 'Ask the cashier about the bread?',
  card: { kind: 'topic', topic: 'itemQuestion', itemName: 'Bread', size: '400 g' },
};

describe.each(titled(OFFERS))('[T06] %s on a staffed call', (_title, ask) => {
  it('[T06] it is one message: the short line, the question, and how to answer', async () => {
    const asked = await openAsked(ask);
    // `asks` was held against the words of the document when it was asked for.
    expect(asked.asks).toBe(ask.question);
    expect(asked.party.caller.lines().at(-1)).toBe(`${NO_ANSWER} ${asked.asks}${HOW_TO_SEND}`);
    expectNoCard(asked);
  });

  it('[T06] 10 seconds of silence after it: nothing was sent, it is said once, and a yes or a 1 after that sends nothing', async () => {
    const asked = await openAsked(ask);
    const { world, party, bystander } = asked;
    const { caller } = party;
    await caller.hearOut();
    const over = world.now();
    await world.pass(LAPSE_MS - 200);
    expect(caller.heard()).not.toContain(LAPSED);
    await world.pass(400);
    expect(caller.heard()).toContain(LAPSED);
    expect(world.now() - over).toBeLessThanOrEqual(LAPSE_MS + 200);
    expectNoCard(asked);
    await yesAndOne(world, caller);
    await listen(world, caller, 50_000);
    expect(caller.lines().filter((line) => line === LAPSED)).toHaveLength(1);
    expectNoCard(asked);
    expectUntouched(bystander, party);
  });

  it.each(['over it', 'after it'] as const)(
    '[T06] another question %s drops it without a comment and is answered; a yes and a 1 after that send nothing',
    async (when) => {
      const asked = await openAsked(ask);
      const { world, party } = asked;
      const { caller } = party;
      world.model.whenAsked(TOTAL_QUESTION, totalAnswer);
      if (when === 'after it') await caller.hearReadbackOut();
      const said = await speakUp(world, caller, TOTAL_QUESTION);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(TOTAL);
      expect(said[0]).not.toMatch(/cancel|sent|ask the cashier/i);
      await yesAndOne(world, caller);
      expect(caller.lines()).not.toContain(LAPSED);
      expectNoCard(asked);
    },
  );

  it('[T06] key 3 after it, again and again: no total is said, it ends 10 seconds after its message all the same, and a yes and a 1 after that send nothing', async () => {
    const asked = await openAsked(ask);
    const { world, party } = asked;
    const { caller } = party;
    await caller.hearOut();
    const over = world.now();
    await world.pass(world.config.timing.consentGuardMs);
    const said: string[] = [];
    while (!said.includes(LAPSED) && world.now() < over + 30_000) {
      said.push(...(await caller.press('3')));
      expectNoCard(asked);
      await world.pass(1_000);
      said.push(...caller.heard());
    }
    // The reminder is for 5 seconds of silence: between keys it may come or not, but only once.
    const others = said.filter((line) => line !== SAY_YES_OR_NO);
    expect(others, 'nothing for the key').toEqual([LAPSED]);
    expect(said.length - others.length, 'reminders').toBeLessThanOrEqual(1);
    expect(world.now() - over).toBeGreaterThanOrEqual(LAPSE_MS);
    expect(world.now() - over).toBeLessThanOrEqual(LAPSE_MS + 2_000);
    await yesAndOne(world, caller);
    expect(caller.lines().filter((line) => line === LAPSED)).toHaveLength(1);
    expectNoCard(asked);
  });

  it('[T06] a yes too early is asked for again, and the offer is kept for its 10 seconds after that reading', async () => {
    const asked = await openAsked(ask);
    const { world, party, asks } = asked;
    const { caller } = party;
    const said = await speakUp(world, caller, 'Yes.');
    expect(said[0]).toBe(YES_TOO_EARLY.draft);
    expect(said.at(-1)).toContain(asks);
    await caller.hearOut();
    await world.pass(LAPSE_MS - 200);
    expect(caller.heard()).not.toContain(LAPSED);
    expectNoCard(asked);
    await world.pass(1_000);
    expect(caller.heard()).toContain(LAPSED);
    await yesAndOne(world, caller);
    expectNoCard(asked);
  });

  it('[T06] a second such question replaces it, and a yes sends the second alone', async () => {
    const asked = await openAsked(ask);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    await askFor(world, party.caller, ABOUT_BREAD);
    expectNoCard(asked);
    await confirm(world, party.caller, 'yes');
    await listen(world, party.caller, 3_000);
    expectOneCard(asked, ABOUT_BREAD);
  });

  it('[T06] a request said instead of an answer is read back by itself, and a yes sends that alone', async () => {
    const asked = await openAsked(ask);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    await askFor(world, party.caller, A_BAG);
    expectNoCard(asked);
    await confirm(world, party.caller, 'yes');
    await listen(world, party.caller, 3_000);
    expectOneCard(asked, A_BAG);
  });

  it('[T06] while a request is open nothing is offered: the line says that one is still open, and no yes or 1 sends another', async () => {
    const asked = await openAsked(A_BAG);
    const { world, party } = asked;
    const { caller } = party;
    expect(await confirm(world, caller, '1')).toEqual([SENDING, ON_SCREEN]);
    await listen(world, caller, 3_000);
    world.model.whenAsked(ask.words, ask.answer);
    const said = await caller.say(ask.words);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/\b(?:don[’']t|do not) have (?:that|this) information\b/i);
    expect(said[0]).toMatch(/\brequest\b.*\b(?:still|already) open\b/i);
    expect(said[0]).not.toMatch(/please say yes|\?/i);
    await yesAndOne(world, caller);
    expectOneCard(asked, A_BAG);
  });

  it('[T06] while a request waits for its yes nothing is offered: that question is read again, and the yes sends that one', async () => {
    const asked = await openAsked(A_BAG);
    const { world, party, asks } = asked;
    const { caller } = party;
    await caller.hearReadbackOut();
    world.model.whenAsked(ask.words, ask.answer);
    const said = await caller.say(ask.words);
    expect(said).toHaveLength(2);
    expect(said[0]).toContain(NO_ANSWER);
    expect(said[0]).not.toMatch(/please say yes|\?/i);
    expect(said[1]).toBe(`${asks}${HOW_TO_SEND}`);
    expectNoCard(asked);
    await confirm(world, caller, 'yes');
    await listen(world, caller, 3_000);
    expectOneCard(asked, A_BAG);
  });

  it('[T06] after the lapse it can be asked again, and that one is sent once by a fresh yes', async () => {
    const asked = await openAsked(ask);
    const { world, party } = asked;
    await listen(world, party.caller, 20_000);
    expect(party.caller.lines()).toContain(LAPSED);
    await askFor(world, party.caller, ask);
    expectNoCard(asked);
    await confirm(world, party.caller, 'yes');
    await listen(world, party.caller, 3_000);
    expectOneCard(asked);
  });
});

describe('[T06] where the call offers nothing', () => {
  it('[T06] the checkout is over: no offer, and no yes sends anything', async () => {
    const asked = await openAsked(ABOUT_NONE);
    const { world, party, sending } = asked;
    const { cashier, caller } = party;
    await caller.press('2');
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(await cashier.end()).toEqual(APPLIED);
    const before = caller.lines().length;
    world.model.whenAsked(ABOUT_TEA.words, ABOUT_TEA.answer);
    // The closing words are still playing: after them the call hangs up.
    await speakUp(world, caller, ABOUT_TEA.words);
    if (caller.relay.closeInfo() === null) await caller.press('1');
    await world.pass(60_000);
    caller.heard();
    expect(caller.lines().slice(before).join(' ')).not.toMatch(
      /please say yes|ask the cashier (?:about|a question)/i,
    );
    expect(cashier.framesOf('Card')).toEqual([]);
    sending.check();
  });

  it('[T06] the offer waits as the checkout ends: a yes to it sends nothing', async () => {
    const asked = await openAsked(ABOUT_TEA);
    const { world, party, sending } = asked;
    const { cashier, caller } = party;
    await caller.hearReadbackOut();
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(await cashier.end()).toEqual(APPLIED);
    caller.heard();
    await answer(world, caller, 'Yes.');
    if (caller.relay.closeInfo() === null) await caller.press('1');
    await world.pass(60_000);
    caller.heard();
    expect(cashier.framesOf('Card')).toEqual([]);
    sending.check();
  });
});

describe('[T06] an offer beside the older requests', () => {
  it('[T06] a change of a count that waits is read again after such a question, and the yes sends the change alone', async () => {
    const asked = await openAsked(ABOUT_TEA);
    const { world, party } = asked;
    const { cashier, caller } = party;
    await caller.press('2');
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    expect(await caller.say(ONE_COFFEE.words)).toEqual([QUESTIONS.draft]);
    await caller.hearReadbackOut();
    const said = await caller.say(ABOUT_TEA.words);
    expect(said).toHaveLength(2);
    expect(said[1]).toBe(QUESTIONS.draft);
    await confirm(world, caller, 'yes');
    await listen(world, caller, 3_000);
    expect(cashier.framesOf('Card').map(({ card }) => card.kind)).toEqual(['setQuantity']);
  });
});
