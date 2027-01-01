import { describe, expect, it } from 'vitest';

import type { Cashier } from '../staffed/helpers/cashier.js';
import {
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CONNECTED,
  SAMPLE_READ,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  WELCOME_CHOICES,
  laneReadback,
  totalLine,
} from '../staffed/helpers/words.js';
import { HUNG_UP, agent } from './helpers/screen-words.js';
import { APPLIED, SAMPLE_TOTAL, openShop, type Person, type Shop } from './helpers/shop.js';

/*
 * The limit on code entries (docs/FEATURES.md, section 8): 5 in 10 minutes by default, where every
 * code checked counts, a right one too. It is kept for each caller's number, and a typed call has
 * none, so all typed calls of one server share one limit. As built.
 */

const ENTRIES = 5;
const WINDOW_MS = 600_000;

/** A code that neither lane has. */
function wrongCode(a: Cashier, b: Cashier): string {
  const wrong = ['111111', '222222', '333333'].find((code) => ![a.code(), b.code()].includes(code));
  if (wrong === undefined) throw new Error('Every wrong code is a right one.');
  return wrong;
}

/** A terminal, in the code entry. */
async function inCodeEntry(shop: Shop): Promise<Person> {
  const person = await shop.dial();
  await person.presses('2', CODE_PROMPT);
  return person;
}

/** The right code of the lane, 1, and the cashier's Accept. The call then reads the bill by itself. */
async function connect(shop: Shop, cashier: Cashier, person: Person): Promise<void> {
  await person.presses(cashier.code(), laneReadback(cashier.lane));
  await person.presses('1', WAITING_FOR_CASHIER);
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  await person.sees(...agent(CONNECTED));
  expect(shop.services.pairing.linkOf(person.call)).toMatchObject({ lane: cashier.lane });
  await person.sees(...agent(...SAMPLE_READ));
  await person.presses('3', totalLine(SAMPLE_TOTAL));
}

/** The right code of a lane, over the limit: it is not checked, and the lane hears nothing of it. */
async function expectRefused(shop: Shop, cashier: Cashier, person: Person): Promise<void> {
  await person.presses(cashier.code(), TOO_MANY_CODES, WELCOME_CHOICES);
  expect(cashier.framesOf('PairingOffer')).toEqual([]);
  expect(cashier.pairing()?.status).toBe('issued');
  expect(shop.services.pairing.linkOf(person.call)).toBeNull();
  await person.types('/hangup');
  await person.sees(HUNG_UP);
  await person.isOver();
}

describe('[T01] the limit on code entries of typed calls', () => {
  it('[T01] [F01] [F10] two terminals use up the five entries together, a right code among them: the second is then told that too many codes have been tried, for a right one too, and so is a terminal nine minutes later; ten minutes after the last entry a terminal pairs', async () => {
    const shop = await openShop();
    const { windowMs, pairAttemptsPerWindow } = shop.server.config.rateLimit;
    expect([pairAttemptsPerWindow, windowMs], 'the defaults').toEqual([ENTRIES, WINDOW_MS]);
    const a = await shop.openLane();
    const b = await shop.openLane();
    expect(await a.issueCode()).toEqual(APPLIED);
    expect(await b.issueCode()).toEqual(APPLIED);
    const wrong = wrongCode(a, b);

    const first = await inCodeEntry(shop);
    const firstEntryAt = shop.now();
    await first.presses(wrong, CODE_NOT_ACCEPTED);
    await first.presses(wrong, CODE_NOT_ACCEPTED_OR_TYPE);
    await connect(shop, a, first);

    const second = await inCodeEntry(shop);
    await second.presses(wrong, CODE_NOT_ACCEPTED);
    const lastEntryAt = shop.now();
    await second.presses(wrong, CODE_NOT_ACCEPTED_OR_TYPE);
    await expectRefused(shop, b, second);

    // The call that is connected goes on all the while.
    await first.seesNothingFor(firstEntryAt + 0.9 * WINDOW_MS - shop.now());
    expect(await b.issueCode()).toEqual(APPLIED);
    await expectRefused(shop, b, await inCodeEntry(shop));
    await first.seesNothingFor(lastEntryAt + WINDOW_MS - shop.now());
    const last = await inCodeEntry(shop);
    expect(await b.issueCode()).toEqual(APPLIED);
    await connect(shop, b, last);
    await first.presses('3', totalLine(SAMPLE_TOTAL));
  });
});
