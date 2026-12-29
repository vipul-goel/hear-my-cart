import { describe, expect, it } from 'vitest';

import { WINDOW_AT_LEAST_MS } from '../../../apps/server/src/voice/session/call/certainly-after.js';
import { ITEMS } from '../../e2e/register/demo-data.js';
import { ASK_ANOTHER, RECEIVED, TWO_COFFEES } from '../solo/helpers/words.js';
import {
  BREAD_READBACK,
  CANNOT_HELP,
  CHECKOUT_COMPLETED,
  CODE_PROMPT,
  COFFEE_READBACK,
  CONNECTED,
  ON_SCREEN,
  RICE_READBACK,
  SENDING,
  WAITING_FOR_CASHIER,
  billNowShows,
  declined,
  laneReadback,
  reviewTotal,
  riceDiscountApplied,
  totalLine,
  withdrawOffer,
  withdrawn,
} from '../staffed/helpers/words.js';
import { expectNoKey, inWords } from '../staffed/spoken-support.js';
import { REFUSED } from '../staffed/t06-spoken-support.js';
import {
  AGENT_ENDED,
  CHECK_RICE,
  HOW_MANY,
  MAKE_IT_ONE,
  SOLO_FINISHED,
  SOLO_STARTED,
  agent,
} from './helpers/screen-words.js';
import {
  APPLIED,
  GUARD_MS,
  SAMPLE_TOTAL,
  expectNothingSent,
  openShop,
  type Person,
} from './helpers/shop.js';

/*
 * A whole staffed call and a whole demo in which only sentences are typed, and no line of keys
 * (docs/TEST_PLAN.md, T02, T03 and T10; docs/FEATURES.md, sections 6.5 and 6.8). The same calls on a
 * phone, with a model that fails once and a cough, are in tests/integration/staffed/t01-whole-call
 * and tests/integration/solo/t03-whole-demo: at a terminal nobody coughs, and the built-in mock
 * provider always answers at once. What it cannot place stands for them here.
 */

const TOTAL = 'What is my total?';
const STATUS = 'What is the status of my request?';
/** Nothing was named before it, so the call asks which item is meant. */
const UNCLEAR = 'How many are there?';
const NO_SUCH_THING = 'Sing me a song.';
const NO_BREAD = 'Ask them to remove the bread.';
const ONE_LOAF_SHOWN = 'One loaf is on the register.';

/** A question was shown to its end. The answer is begun after its guard window, and is typed. */
async function answers(person: Person, words: string, ...lines: readonly string[]): Promise<void> {
  await person.seesNothingFor(GUARD_MS + WINDOW_AT_LEAST_MS);
  await person.says(words, ...lines);
}

/** The first sentences of both calls: the total, again, something nobody can do, and a question back. */
async function asksAround(person: Person): Promise<void> {
  // The first words after the link are used once they can no longer have been begun before it.
  await person.seesNothingFor(1_000);
  await person.says(TOTAL, totalLine(SAMPLE_TOTAL));
  await person.says('Repeat.', totalLine(SAMPLE_TOTAL));
  await person.says(NO_SUCH_THING, CANNOT_HELP);
  await person.isAskedBack(UNCLEAR);
  await person.says(HOW_MANY, TWO_COFFEES);
}

/** Nothing typed was keys, and no line of the agent names one. */
function expectSentencesAlone(person: Person): void {
  expect(person.typed().filter((line) => line.startsWith('/'))).toEqual([]);
  expectNoKey(person.terminal.spoken(), 'a line of a call by sentences alone');
}

describe('[T03] a whole call with sentences alone, typed at a terminal', () => {
  it('[T01][T10] a staffed call: the code, the lane, a correction, a decline, a withdrawal, a repeat and the rice offer; 1,140, 900 and 860 rupees are shown, no key is pressed and none is named', async () => {
    const shop = await openShop();
    const cashier = await shop.openLane();
    const person = await shop.dial();
    expect(await cashier.issueCode()).toEqual(APPLIED);
    await person.says('I have a code.', CODE_PROMPT);
    await person.says(inWords(cashier.code()), laneReadback(cashier.lane));
    await answers(person, 'Yes.', WAITING_FOR_CASHIER);
    expect(await cashier.acceptPair()).toEqual(APPLIED);
    await person.sees(...agent(CONNECTED));

    await asksAround(person);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    expectNothingSent(shop);
    await answers(person, 'Yes.', SENDING, ON_SCREEN);
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.bill().totalPaise, 'the card alone changes nothing').toBe(SAMPLE_TOTAL);
    expect(await cashier.approve()).toEqual(APPLIED);
    await person.sees(...agent(billNowShows('one packet', 90_000)));

    await person.says(NO_BREAD, BREAD_READBACK);
    await answers(person, 'Yes.', SENDING, ON_SCREEN);
    expect(await cashier.decline()).toEqual(APPLIED);
    await person.sees(...agent(declined('bread', ONE_LOAF_SHOWN)));

    await person.says(NO_BREAD, BREAD_READBACK);
    await answers(person, 'Yes.', SENDING, ON_SCREEN);
    await person.says(STATUS, ON_SCREEN, withdrawOffer('bread'));
    expect(cashier.card().status, 'an offer withdraws nothing').toBe('DELIVERED');
    await answers(person, 'Yes.', withdrawn('bread', ONE_LOAF_SHOWN));

    await person.says(CHECK_RICE, RICE_READBACK);
    await answers(person, 'Yes.', SENDING, ON_SCREEN);
    expect(await cashier.approve()).toEqual(APPLIED);
    await person.sees(...agent(riceDiscountApplied(86_000)));
    await person.says(TOTAL, totalLine(86_000));

    expect(cashier.cards().map(({ status }) => status)).toEqual([
      'VERIFIED',
      'DECLINED',
      'WITHDRAWN',
      'VERIFIED',
    ]);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(cashier.quantityOf(ITEMS.bread)).toBe(1);
    expect(await cashier.ready()).toEqual(APPLIED);
    await person.sees(...agent(reviewTotal(86_000)));
    expect(await cashier.end()).toEqual(APPLIED);
    await person.sees(...agent(CHECKOUT_COMPLETED), AGENT_ENDED);
    await person.isOver();
    expectSentencesAlone(person);
  });

  it('[T02][T03][F06] a demo: a no, a withdrawal, a correction, a repeat and the rice offer, with each review by itself and "I\'m finished" at the end; 1,140, 900 and 860 rupees are shown, no key is pressed, none is named, and no lane is touched', async () => {
    const shop = await openShop();
    await shop.openLane();
    const person = await shop.dial();
    await person.says('Try the demo, please.', SOLO_STARTED);
    await asksAround(person);

    await person.says(NO_BREAD, BREAD_READBACK);
    await answers(person, 'No, thanks.', REFUSED.draft);
    await person.says(NO_BREAD, BREAD_READBACK);
    await answers(person, 'Yes.', SENDING, RECEIVED);
    await person.says(STATUS, RECEIVED, withdrawOffer('bread'));
    await answers(person, 'Yes.', withdrawn('bread', ONE_LOAF_SHOWN), ASK_ANOTHER);

    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await answers(person, 'Yes.', SENDING, RECEIVED);
    await person.sees(...agent(billNowShows('one packet', 90_000), ASK_ANOTHER));
    await person.says(TOTAL, totalLine(90_000));
    await person.says(CHECK_RICE, RICE_READBACK);
    await answers(person, 'Yes.', SENDING, RECEIVED);
    await person.sees(...agent(riceDiscountApplied(86_000), ASK_ANOTHER));

    await person.says("I'm finished.", reviewTotal(86_000));
    await person.sees(...agent(SOLO_FINISHED), AGENT_ENDED);
    await person.isOver();
    expectSentencesAlone(person);
    expectNothingSent(shop);
  });
});
