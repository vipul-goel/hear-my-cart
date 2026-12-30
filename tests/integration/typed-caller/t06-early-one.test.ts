import { describe, expect, it } from 'vitest';

import { TWO_COFFEES } from '../solo/helpers/words.js';
import {
  COFFEE_READBACK,
  NO_REQUEST_SENT,
  ON_SCREEN,
  REQUEST_CANCELLED,
  SENDING,
  TOO_EARLY,
  totalLine,
} from '../staffed/helpers/words.js';
import { SAY_YES_OR_NO, YES_TOO_EARLY } from '../staffed/t06-spoken-support.js';
import { HOW_MANY, MAKE_IT_ONE, agent, pressedEarly, said } from './helpers/screen-words.js';
import {
  GUARD_MS,
  SAMPLE_TOTAL,
  expectNothingSent,
  openParty,
  openShop,
  waitToTypeMs,
  type Person,
  type Shop,
} from './helpers/shop.js';

/*
 * A 1 and a yes that do not count (docs/FEATURES.md, F05 and section 6.5), typed at a terminal on a
 * lane, with a second lane open. Whether anything was sent is read from the cashiers' screens and from the
 * register's own requests, after more time than a card could need.
 */

/** Longer than the call waits for an answer before it says something by itself. */
const LATER_MS = 6_000;

const READBACK = agent(COFFEE_READBACK);
const ASK_TOTAL = 'What is the total?';
const TOTAL = totalLine(SAMPLE_TOTAL);
/** Words that are no question, no request and no clear yes or no. As built. */
const CANNOT_HELP = "I can't help with that.";

/** Two lanes, and a person linked to the first. */
async function linked(): Promise<{ shop: Shop; person: Person }> {
  const shop = await openShop();
  const { person } = await openParty(shop);
  await shop.openLane();
  return { shop, person };
}

/**
 * Time passes, and nothing came of that 1, then or later. The line about it was the last one said, so
 * after a silence the question comes once more, then the request to answer it, and then nothing.
 */
async function expectNothingComesOfIt(shop: Shop, person: Person): Promise<void> {
  expectNothingSent(shop);
  await person.sees(...READBACK, ...agent(SAY_YES_OR_NO));
  expectNothingSent(shop);
  await person.seesNothingFor(LATER_MS);
  expectNothingSent(shop);
}

/** The request still waits: 2 cancels it, and the call says that none was ever sent. */
async function expectNoneWasSent(shop: Shop, person: Person): Promise<void> {
  await person.presses('2', REQUEST_CANCELLED);
  await person.presses('6', NO_REQUEST_SENT);
  expectNothingSent(shop);
}

/** The gate was closed for that 1 alone: a fresh one makes one card, on the caller's lane only. */
async function expectAFreshOneSends(shop: Shop, person: Person): Promise<void> {
  await person.presses('1', SENDING, ON_SCREEN);
  expect(shop.cashiers().map((cashier) => cashier.framesOf('Card').length)).toEqual([1, 0]);
}

describe('[T06] a 1 that sends nothing on a typed call', () => {
  it('[T06] typed while the readback is still being shown: the call says it came too early, no card is on any lane, and the next fresh 1 sends', async () => {
    const { shop, person } = await linked();
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.types(MAKE_IT_ONE);
    // The item is on the screen, and the question is not.
    await person.sees(said(MAKE_IT_ONE), ...READBACK.slice(0, 1));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...READBACK.slice(1), ...agent(TOO_EARLY));
    await expectNothingComesOfIt(shop, person);
    await expectAFreshOneSends(shop, person);
  });

  it.each([
    { when: 'as the last sentence appears', waitMs: 0 },
    { when: 'at the last moment of the guard window', waitMs: GUARD_MS - 1 },
  ])(
    '[T06] typed $when: the readback is shown and the 1 is still too early, no card is on any lane, and no request was ever sent',
    async ({ waitMs }) => {
      const { shop, person } = await linked();
      await person.says(HOW_MANY, TWO_COFFEES);
      await person.says(MAKE_IT_ONE, COFFEE_READBACK);
      await person.seesNothingFor(waitMs);
      await person.presses('1', TOO_EARLY);
      await expectNothingComesOfIt(shop, person);
      await expectNoneWasSent(shop, person);
    },
  );

  it('[T06] typed as the guard window is over, it does send: one card, on the caller’s lane alone', async () => {
    const { shop, person } = await linked();
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await person.seesNothingFor(GUARD_MS);
    expectNothingSent(shop);
    await expectAFreshOneSends(shop, person);
  });

  it('[T06] typed when an answer has been shown and the readback that follows it has not: no card is on any lane, and no request was ever sent', async () => {
    const { shop, person } = await linked();
    // Both lines are with the terminal before it has shown the first one.
    await person.types(HOW_MANY);
    await person.types(MAKE_IT_ONE);
    await person.sees(said(HOW_MANY), said(MAKE_IT_ONE), ...agent(TWO_COFFEES));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...READBACK, ...agent(TOO_EARLY));
    await expectNothingComesOfIt(shop, person);
    await expectNoneWasSent(shop, person);
  });
});

describe('[T06] something said at a readback of a typed call', () => {
  /** A question is typed when the first sentence of the readback is on the screen. */
  async function askedDuringReadback(): Promise<{ shop: Shop; person: Person }> {
    const { shop, person } = await linked();
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.types(MAKE_IT_ONE);
    await person.sees(said(MAKE_IT_ONE), ...READBACK.slice(0, 1));
    await person.types(ASK_TOTAL);
    await person.sees(said(ASK_TOTAL), ...READBACK.slice(1));
    return { shop, person };
  }

  it('[T06] a question typed while the readback is being shown, and a 1 once that reading is over: the 1 sends nothing on any lane, the question is answered, the readback is shown again to its end, and only a fresh 1 after that sends', async () => {
    const { shop, person } = await askedDuringReadback();
    await shop.pass(GUARD_MS);
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...agent(TOTAL), ...READBACK, ...agent(TOO_EARLY));
    await expectNothingComesOfIt(shop, person);
    await expectAFreshOneSends(shop, person);
  });

  it('[T06] a question typed while the readback is being shown, and a 1 in the middle of the new reading: the 1 sends nothing on any lane, and only a fresh 1 after the whole new reading sends', async () => {
    const { shop, person } = await askedDuringReadback();
    await person.sees(...agent(TOTAL), ...READBACK.slice(0, 1));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...READBACK.slice(1), ...agent(TOO_EARLY));
    await expectNothingComesOfIt(shop, person);
    await expectAFreshOneSends(shop, person);
  });

  /** The readback is on the screen, and its guard window is over. */
  async function readbackShown(): Promise<{ shop: Shop; person: Person }> {
    const { shop, person } = await linked();
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await person.seesNothingFor(GUARD_MS);
    return { shop, person };
  }

  it('[T06] "Yes." begun just as the guard window is over is too early to be certain: it sends nothing on any lane, then or later, the question is shown again, and no request was ever sent', async () => {
    const { shop, person } = await readbackShown();
    await person.types('Yes.');
    await person.sees(said('Yes.'), ...agent(YES_TOO_EARLY.draft, COFFEE_READBACK));
    expectNothingSent(shop);
    await person.sees(...agent(SAY_YES_OR_NO));
    await person.seesNothingFor(LATER_MS);
    await expectNoneWasSent(shop, person);
  });

  it('[T06] "Yes." begun once it is certain to be an answer sends one card, on the caller’s lane alone, and a second "Yes." sends and shows nothing more', async () => {
    const { shop, person } = await readbackShown();
    await person.seesNothingFor(waitToTypeMs('Yes.'));
    expectNothingSent(shop);
    await person.says('Yes.', SENDING, ON_SCREEN);
    expect(shop.cashiers().map((cashier) => cashier.framesOf('Card').length)).toEqual([1, 0]);
    await person.says('Yes.');
    await person.seesNothingFor(LATER_MS);
    expect(shop.cashiers().map((cashier) => cashier.framesOf('Card').length)).toEqual([1, 0]);
  });

  it.each([
    ['Yes, approve it.', CANNOT_HELP],
    ['Yes, two bags.', CANNOT_HELP],
    ['Apply it.', CANNOT_HELP],
    // A sign that the person listens, and no answer: the call asks for one.
    ['Okay.', SAY_YES_OR_NO],
  ] as const)(
    '[T06] "%s" typed after the readback sends nothing on any lane, then or later, the question is shown again, and no request was ever sent',
    async (words, line) => {
      const { shop, person } = await readbackShown();
      await person.seesNothingFor(waitToTypeMs('Yes.'));
      await person.types(words);
      await person.sees(said(words), ...agent(line, COFFEE_READBACK));
      expectNothingSent(shop);
      await person.sees(...agent(SAY_YES_OR_NO));
      await person.seesNothingFor(LATER_MS);
      await expectNoneWasSent(shop, person);
    },
  );
});
