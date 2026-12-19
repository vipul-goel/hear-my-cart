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
import { HOW_MANY, MAKE_IT_ONE, agent, pressedEarly, said } from './helpers/screen-words.js';
import {
  GUARD_MS,
  SAMPLE_TOTAL,
  expectNothingSent,
  openParty,
  openShop,
  type Person,
  type Shop,
} from './helpers/shop.js';

/*
 * A 1 that does not count (docs/FEATURES.md, F05 and section 6.5), typed at a terminal on a lane,
 * with a second lane open. Whether anything was sent is read from the cashiers' screens and from the
 * register's own requests, after more time than a card could need.
 */

/** Longer than any line takes to be shown, and shorter than the 45 seconds a request waits. */
const LATER_MS = 15_000;

const READBACK = agent(COFFEE_READBACK);
const ASK_TOTAL = 'What is the total?';
const TOTAL = totalLine(SAMPLE_TOTAL);
/** Words that are no question and no request, while a readback waits for its key. As built. */
const CANNOT_HELP =
  "I can't help with that. Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.";

/** Two lanes, and a person linked to the first. */
async function linked(): Promise<{ shop: Shop; person: Person }> {
  const shop = await openShop();
  const { person } = await openParty(shop);
  await shop.openLane();
  return { shop, person };
}

/** Time passes, and nothing came of that 1, then or later. */
async function expectNothingComesOfIt(shop: Shop, person: Person): Promise<void> {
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
    // The question to the cashier is on the screen, and the keys are not.
    await person.sees(said(MAKE_IT_ONE), ...READBACK.slice(0, 2));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...READBACK.slice(2), ...agent(TOO_EARLY));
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
    await person.sees(...agent(TOTAL), ...READBACK.slice(0, 2));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...READBACK.slice(2), ...agent(TOO_EARLY));
    await expectNothingComesOfIt(shop, person);
    await expectAFreshOneSends(shop, person);
  });

  it('[T06] "Yes." typed after the whole readback and its guard window sends nothing on any lane, then or later, and no request was ever sent', async () => {
    const { shop, person } = await linked();
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await person.seesNothingFor(GUARD_MS);
    await person.types('Yes.');
    await person.sees(said('Yes.'), ...agent(CANNOT_HELP));
    await expectNothingComesOfIt(shop, person);
    await expectNoneWasSent(shop, person);
  });
});
