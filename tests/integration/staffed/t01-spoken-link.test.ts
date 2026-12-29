import { describe, expect, it } from 'vitest';

import { openShop } from '../solo/helpers/index.js';
import {
  APPLIED,
  BILL_B,
  CONNECTED,
  NUMBER_A,
  NUMBER_B,
  TOTAL_A,
  TOTAL_B,
  WAITING_FOR_CASHIER,
  expectNothingCrossed,
  plainAnswer,
  totalLine,
} from './helpers/index.js';
import {
  WELCOME_START,
  asksForCode,
  atWelcome,
  bothAtWelcome,
  expectChoices,
  expectFirstLaneQuestion,
  expectNoKey,
  expectNoProductBeforeLink,
  expectUnanswered,
  expectWaiting,
  hearOutTogether,
  inGroups,
  inWords,
  received,
  sayYesAndLink,
  speak,
  type AtLane,
} from './spoken-support.js';

/*
 * A staffed call linked by speech alone (docs/TEST_PLAN.md, T01; docs/FEATURES.md, F01 and section
 * 8): the caller says that they have a code, says the six digits and says yes to the store and lane.
 * No key is pressed. The cashier must still accept, and nothing of the bill is said before that.
 */

const TOTAL_QUESTION = 'What is my total?';

/** Each way to come to the lane question. The last sentence brings it, and those before say digits. */
const WAYS: readonly {
  readonly how: string;
  readonly first: string | null;
  readonly digits: (code: string) => readonly string[];
}[] = [
  { how: '"code", then six digits in one breath', first: 'code', digits: (c) => [inWords(c)] },
  { how: '"I have a code.", then "482156"', first: 'I have a code.', digits: (c) => [`${c}.`] },
  { how: '"code", then two groups of three', first: 'Code.', digits: (c) => inGroups(c, [3, 3]) },
  {
    how: '"code", then three groups of two',
    first: 'code',
    digits: (c) => inGroups(c, [2, 2, 2]),
  },
  {
    how: '"code", then a group of four and one of two',
    first: 'the cashier gave me a code',
    digits: (c) => inGroups(c, [4, 2]),
  },
  { how: 'the six digits at once at the welcome', first: null, digits: (c) => [inWords(c)] },
  {
    how: '"My code is ..." at the welcome',
    first: null,
    digits: (c) => [`My code is ${inWords(c)}.`],
  },
];

describe('[T01] a staffed call linked by speech alone', () => {
  it('[T01][F01] the welcome says first, word for word, that this is an AI and a simulation, then invites the demo and the code and names no key; "repeat" and 0 say the choices the same way', async () => {
    const { world, caller } = await atWelcome(NUMBER_A);
    const [welcome = ''] = caller.lines();
    expect(welcome.startsWith(WELCOME_START)).toBe(true);
    const choices = [welcome.slice(WELCOME_START.length)];
    expectChoices(choices);
    expectNoKey(choices);
    for (const again of [await speak(world, caller, 'repeat'), await caller.press('0')]) {
      expectChoices(again);
      expectNoKey(again);
    }
  });

  it.each(WAYS)(
    '[T01][F01] $how, then yes and the cashier’s accept: the call is linked with no key pressed, nothing of the bill is said before both confirmations, and then the caller hears the total of their own lane',
    async ({ first, digits }) => {
      const at = await atWelcome(NUMBER_A);
      const { world, cashier, caller, code } = at;
      if (first !== null) {
        const prompt = await speak(world, caller, first);
        expect(asksForCode(prompt), 'the call asks for the code').toBe(true);
        expectNoKey(prompt);
        await caller.hearEverythingOut();
      }
      const parts = digits(code);
      for (const part of parts.slice(0, -1)) {
        expect(await speak(world, caller, part), 'digits that are held get no line').toEqual([]);
        await world.pass(1_500);
        expect(caller.heard(), 'nor within a second and a half').toEqual([]);
      }
      expectFirstLaneQuestion(await speak(world, caller, parts.at(-1) ?? ''), cashier.lane);
      expectUnanswered(world, cashier, caller);
      expectNoProductBeforeLink(world, caller, cashier);
      await caller.hearEverythingOut();
      await sayYesAndLink(at);

      world.model.whenAsked(TOTAL_QUESTION, plainAnswer({ kind: 'query', field: 'total' }));
      expect(await speak(world, caller, TOTAL_QUESTION)).toEqual([totalLine(TOTAL_A)]);
      expect(received(world, caller, 'dtmf'), 'no key was pressed').toBe(0);
      expect(world.model.asked(), 'the model heard nothing before the link').toEqual([
        TOTAL_QUESTION,
      ]);
    },
  );

  it('[T01][F01] after the caller’s yes nothing of the bill is said while the cashier has not accepted, whatever the caller says; a cashier who rejects leaves the caller with nothing', async () => {
    const at = await atWelcome(NUMBER_A);
    const { world, cashier, caller, code } = at;
    expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
    await caller.hearEverythingOut();
    expect(await speak(world, caller, 'yes')).toEqual([WAITING_FOR_CASHIER]);
    for (const said of [TOTAL_QUESTION, 'yes', 'how many coffees', "I'm finished"]) {
      expect(await speak(world, caller, said), said).toEqual([WAITING_FOR_CASHIER]);
      expectWaiting(world, cashier, caller);
    }
    expect(await cashier.rejectPair()).toEqual(APPLIED);
    expect(caller.heard().length, 'the caller is told').toBeGreaterThan(0);
    expect(caller.lines()).not.toContain(CONNECTED);
    expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
    expectNoProductBeforeLink(world, caller, cashier);
    expect(world.model.asked()).toEqual([]);
  });

  it('[T01][F01] two callers say their codes at the same time, in groups that alternate: each is asked about their own lane, linked to it alone, and hears its total; nothing crosses', async () => {
    const shop = await openShop();
    const { world } = shop;
    const both = await bothAtWelcome(shop, [NUMBER_A, NUMBER_B], ['sample', BILL_B]);
    const [a, b] = both;
    const hearOut = (): Promise<void> => hearOutTogether(world, [a.caller, b.caller]);
    expect(a.code).not.toBe(b.code);

    /** Both say something in the same moment. */
    const together = async (words: (at: AtLane) => string): Promise<string[][]> => {
      for (const at of both) at.caller.relay.say(words(at));
      await world.settle();
      return both.map(({ caller }) => caller.heard());
    };

    for (const prompt of await together(() => 'code')) expect(asksForCode(prompt)).toBe(true);
    await hearOut();
    const group = (index: number) => (at: AtLane) => inGroups(at.code, [2, 2, 2])[index] ?? '';
    expect(await together(group(0))).toEqual([[], []]);
    expect(await together(group(1))).toEqual([[], []]);
    const questions = await together(group(2));
    both.forEach(({ cashier }, index) => {
      expectFirstLaneQuestion(questions[index] ?? [], cashier.lane);
    });
    await hearOut();

    expect(await together(() => 'yes')).toEqual([[WAITING_FOR_CASHIER], [WAITING_FOR_CASHIER]]);
    for (const { cashier, caller } of both) expectWaiting(world, cashier, caller);
    expect(await b.cashier.acceptPair()).toEqual(APPLIED);
    expect(b.caller.heard()).toEqual([CONNECTED]);
    expect(a.caller.heard(), 'the other caller still waits').toEqual([]);
    expectWaiting(world, a.cashier, a.caller);
    expect(await a.cashier.acceptPair()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([CONNECTED]);
    for (const { cashier, caller } of both) {
      expect(world.services.pairing.linkOf(caller.handle)?.lane).toBe(cashier.lane);
      expectNoProductBeforeLink(world, caller, cashier);
    }
    await hearOut();

    // The first words after the link: the platform reports that both callers begin to speak.
    await world.pass(3_000);
    for (const { caller } of both) {
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
    }
    await world.settle();
    await world.pass(800);

    world.model.whenAsked(TOTAL_QUESTION, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await together(() => TOTAL_QUESTION)).toEqual([
      [totalLine(TOTAL_A)],
      [totalLine(TOTAL_B)],
    ]);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
    for (const { caller } of both) expect(received(world, caller, 'dtmf')).toBe(0);
  });

  it('[T01][F01] one half of a code said on one call and the other half on another link neither', async () => {
    const shop = await openShop();
    const { world } = shop;
    const [a, b] = await bothAtWelcome(shop, [NUMBER_A, NUMBER_B], ['sample', BILL_B]);
    for (const { caller } of [a, b]) {
      expect(asksForCode(await speak(world, caller, 'code'))).toBe(true);
    }
    await hearOutTogether(world, [a.caller, b.caller]);
    const [left = '', right = ''] = inGroups(a.code, [3, 3]);
    expect(await speak(world, a.caller, left)).toEqual([]);
    expect(await speak(world, b.caller, right)).toEqual([]);
    for (const { cashier, caller } of [a, b]) {
      expect(world.services.pairing.callPairing(caller.handle)).toMatchObject({
        state: 'unpaired',
        failedAttempts: 0,
      });
      expect(cashier.pairing()?.status).toBe('issued');
    }
    expectFirstLaneQuestion(await speak(world, a.caller, right), a.cashier.lane);
    expectUnanswered(world, a.cashier, a.caller);
  });
});
