import { describe, expect, it } from 'vitest';

import { openShop, type Shop } from '../solo/helpers/index.js';
import {
  APPLIED,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  TOO_MANY_CODES,
  type Caller,
  type World,
} from './helpers/index.js';
import {
  HELD_MS,
  PARTIAL_ANSWER_MS,
  answerTo,
  asksForCode,
  atWelcome,
  askToGiveCode,
  digitsSaid,
  expectAttempts,
  expectChoices,
  expectCodeStillLinks,
  expectFirstLaneQuestion,
  expectNoKey,
  expectNoLane,
  expectRefusal,
  expectUnanswered,
  inCodeEntry,
  inGroups,
  inWords,
  linkedBySpeech,
  nextLine,
  otherCode,
  speak,
  withoutDigitsSaid,
  type AtLane,
} from './spoken-support.js';

/*
 * A pairing code that is said (docs/TEST_PLAN.md, T01; docs/FEATURES.md, F01 and section 8). A wrong
 * code could belong to another lane and uses up one of three attempts, so only six digits that are
 * certain are looked up. Everything else costs nothing, and the right code still links after it.
 */

const HALF = [3, 3] as const;
/** A code on the screen is valid this long. */
const CODE_VALID_MS = 90_000;

/** What a caller does in the code entry that is no whole code. `code` is the right one. */
interface NoCode {
  readonly what: string;
  readonly act: (at: AtLane) => Promise<void>;
  /** Some of the digits are typed. */
  readonly typed?: true;
}

/** Says each part with a second between, whatever is answered. */
async function sayAll({ world, caller }: AtLane, parts: readonly string[]): Promise<void> {
  for (const part of parts) {
    await answerTo(world, caller, part, 1_000);
  }
}

const NO_CODES: readonly NoCode[] = [
  { what: 'five digits', act: (at) => sayAll(at, [inWords(at.code.slice(0, 5))]) },
  { what: 'seven digits', act: (at) => sayAll(at, [inWords(`${at.code}7`)]) },
  { what: 'nine digits', act: (at) => sayAll(at, [inWords(`${at.code}731`)]) },
  {
    what: 'seven digits in two groups',
    act: (at) => sayAll(at, [inWords(at.code.slice(0, 4)), inWords(`${at.code.slice(4)}7`)]),
  },
  {
    what: 'a group, "no", and the other group',
    act: (at) => {
      const [left = '', right = ''] = inGroups(at.code, HALF);
      return sayAll(at, [left, 'no', right]);
    },
  },
  {
    what: 'a group, "sorry", and the other group',
    act: (at) => {
      const [left = '', right = ''] = inGroups(at.code, HALF);
      return sayAll(at, [left, 'Sorry.', right]);
    },
  },
  {
    what: 'a group, and then "no" with other digits',
    act: (at) => {
      const [left = '', right = ''] = inGroups(at.code, HALF);
      return sayAll(at, [left, `no, ${right}`]);
    },
  },
  {
    what: 'an unclear group in the middle',
    act: (at) => {
      const [left = '', right = ''] = inGroups(at.code, HALF);
      return sayAll(at, [left, 'four hundred', right]);
    },
  },
  {
    what: 'a group, 10 seconds of silence, and the other group',
    act: async (at) => {
      const [left = '', right = ''] = inGroups(at.code, HALF);
      await sayAll(at, [left]);
      await at.world.pass(HELD_MS);
      expect(asksForCode(at.caller.heard().slice(-1)), 'all six are asked for').toBe(true);
      await sayAll(at, [right]);
    },
  },
  { what: 'words with a number in them', act: (at) => sayAll(at, ['two coffees please']) },
  {
    what: 'half of the code typed and the other half said',
    typed: true,
    act: async (at) => {
      expect(await at.caller.press(at.code.slice(0, 3))).toEqual([]);
      await sayAll(at, [inWords(at.code.slice(3))]);
    },
  },
  {
    what: 'half of the code said and the other half typed',
    typed: true,
    act: async (at) => {
      await sayAll(at, [inWords(at.code.slice(0, 3))]);
      await at.caller.press(at.code.slice(3));
    },
  },
];

/** A new caller says a code that is refused, as the first failure of the call. Gives what they hear. */
async function refusedFor(
  shop: Shop,
  number: string,
  code: string,
): Promise<{ readonly caller: Caller; readonly text: string }> {
  const { world } = shop;
  const caller = await world.dial(number);
  await caller.hearEverythingOut();
  await askToGiveCode({ world, caller });
  const lines = await speak(world, caller, inWords(code));
  expectRefusal(world, lines, code);
  expectNoKey(lines);
  expect(asksForCode([lines.join(' ')]), 'the code is asked for again').toBe(true);
  expectAttempts(world, caller, 1);
  return { caller, text: lines.join(' ') };
}

describe('[T01] what is said and is no code', () => {
  it.each(NO_CODES)(
    '[T01][F01] $what: no code is looked up and no attempt is used, nothing of a lane is said, and the right code then links',
    async ({ act }) => {
      const at = await inCodeEntry(NUMBER_A);
      const { world, cashier, caller } = at;
      const before = caller.lines().length;
      await act(at);
      expectAttempts(world, caller, 0);
      expect(cashier.pairing()?.status, 'the code on the screen still stands').toBe('issued');
      expectNoLane(world, caller.lines().slice(before));
      caller.heard();
      await expectCodeStillLinks(at);
    },
  );

  it('[T01][F01] all of these in one call use none of the three attempts: two wrong codes after them are each refused in the code entry, and the right code links', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    for (const { act } of NO_CODES.filter(({ typed }) => typed !== true)) {
      await act(at);
      // Digits that are held are dropped before the next.
      await speak(world, caller, 'sorry');
      expectAttempts(world, caller, 0);
    }
    for (const [index, step] of [1, 2].entries()) {
      const wrong = otherCode(code, step);
      const lines = await speak(world, caller, inWords(wrong));
      expectRefusal(world, lines, wrong);
      expectAttempts(world, caller, index + 1);
    }
    expect(cashier.pairing()?.status, 'the right code stood all the while').toBe('issued');
    // To hear all those answers out takes longer than a code is valid: the cashier issues a new one.
    await caller.hearEverythingOut();
    await world.pass(CODE_VALID_MS);
    expect(caller.heard(), 'nothing by itself').toEqual([]);
    expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'expired' });
    expect(await cashier.issueCode()).toEqual(APPLIED);
    await expectCodeStillLinks({ ...at, code: cashier.code() }, 2);
  });

  it.each([
    { digits: 7, word: 'seven' },
    { digits: 9, word: 'nine' },
  ])(
    '[T01][F01] $digits digits: the call says how many it heard and asks for all six',
    async ({ digits, word }) => {
      const { world, caller, code } = await inCodeEntry(NUMBER_A);
      const lines = await answerTo(world, caller, inWords(`${code}731`.slice(0, digits)));
      const text = lines.join(' ');
      expect(text).toMatch(new RegExp(`\\b${word}\\b`, 'i'));
      expect(text).toMatch(/\bsix\b/i);
      expectNoKey(lines, 'the first failure names no key');
    },
  );
});

describe('[T01] digits that are held until the code is whole', () => {
  it('[T01][F01] after three digits the call says once, within three and a half seconds, how many it has heard, and asks for nothing; the other three then make the code', async () => {
    const { world, cashier, caller, code } = await inCodeEntry(NUMBER_A);
    const [left = '', right = ''] = inGroups(code, HALF);
    expect(await speak(world, caller, left)).toEqual([]);
    await world.pass(PARTIAL_ANSWER_MS);
    const count = caller.heard();
    expect(count, 'one line').toHaveLength(1);
    expect(count[0]).toMatch(/\bthree\b/i);
    expect(asksForCode(count), 'it does not ask for the whole code').toBe(false);
    expect(count[0], 'nor anything else').not.toContain('?');
    expectNoKey(count);
    await world.pass(4_000);
    expect(caller.heard(), 'it is said once').toEqual([]);
    expectFirstLaneQuestion(await speak(world, caller, right), cashier.lane);
    expectUnanswered(world, cashier, caller);
  });

  it.each([
    {
      sign: 'an unfinished transcript',
      begin: (caller: Caller): void => {
        caller.relay.sendFrame({ type: 'prompt', voicePrompt: 'and', lang: 'en-IN', last: false });
      },
    },
    {
      sign: 'the event that the caller speaks',
      begin: (caller: Caller): void => {
        caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
      },
    },
  ])(
    '[T01][F01] nobody is cut short: when the caller begins to speak, shown by $sign, neither is the count said at 3 seconds nor are the digits dropped at 10',
    async ({ begin }) => {
      const { world, cashier, caller, code } = await inCodeEntry(NUMBER_A);
      const [left = '', right = ''] = inGroups(code, HALF);
      expect(await speak(world, caller, left)).toEqual([]);
      await world.pass(2_900);
      begin(caller);
      await world.pass(1_000);
      expect(caller.heard(), 'no count over the caller').toEqual([]);
      await world.pass(HELD_MS - 3_900 - 500);
      caller.heard();
      begin(caller);
      await world.pass(1_000);
      expect(asksForCode(caller.heard()), 'the digits were not dropped').toBe(false);
      expectFirstLaneQuestion(await speak(world, caller, right), cashier.lane);
    },
  );

  it('[T01][F01] digits held for 10 seconds are dropped, the caller is asked for all six, no attempt is used, and nothing follows by itself', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, caller, code } = at;
    expect(await speak(world, caller, inWords(code.slice(0, 4)))).toEqual([]);
    await world.pass(HELD_MS - 1);
    expect(asksForCode(caller.heard()), 'they are held until then').toBe(false);
    await world.pass(1);
    const lines = await nextOrNow(world, caller);
    expect(asksForCode(lines)).toBe(true);
    await caller.hearEverythingOut();
    await world.pass(30_000);
    expect(caller.heard()).toEqual([]);
    await expectCodeStillLinks(at);
  });

  it('[T01][F01] six digits in one breath are the whole code, whatever was held before them: the caller began again', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    expect(await speak(world, caller, inWords(code.slice(0, 2)))).toEqual([]);
    await world.pass(1_000);
    expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
    expect(world.services.pairing.callPairing(caller.handle).failedAttempts).toBe(0);
  });
});

/** What has just been said, or what is said within half a second. */
async function nextOrNow(world: World, caller: Caller): Promise<string[]> {
  const lines = caller.heard();
  return lines.length > 0 ? lines : nextLine(world, caller, 500);
}

describe('[T01] a code that is said and refused', () => {
  it('[T01][F01] a wrong, an expired and a consumed code get the same words but for the digits heard, and nothing of a store, a lane or a bill', async () => {
    const shop = await openShop();
    const { world } = shop;
    // A lane whose code expires. Nobody uses it.
    const old = await atWelcome(NUMBER_A, { shop });
    await old.caller.hangUp();
    await world.pass(90_000);
    expect(old.cashier.pairing()?.status).toBe('void');
    // A lane whose code has linked a call.
    const used = await linkedBySpeech(NUMBER_B, { shop });
    const open = await world.openLane();
    await open.issueCode();
    const wrong = [1, 2, 3, 4]
      .map((step) => otherCode(open.code(), step))
      .find((code) => code !== old.code && code !== used.code);
    if (wrong === undefined) throw new Error('expected a wrong code');

    const texts: string[] = [];
    for (const [number, code] of [
      ['+14155550120', wrong],
      ['+14155550121', old.code],
      ['+14155550122', used.code],
    ] as const) {
      const { caller, text } = await refusedFor(shop, number, code);
      texts.push(withoutDigitsSaid(text));
      expect(caller.lines().join(' ')).not.toContain(open.lane);
    }
    expect(new Set(texts).size, 'the same words for each').toBe(1);
    expect(world.services.pairing.linkOf(used.caller.handle)?.lane, 'the link stands').toBe(
      used.cashier.lane,
    );
    expect(used.caller.heard()).toEqual([]);
  });

  it('[T01][F01] the first refusal offers no key; from the second on typing is offered; the third says the digits too and leads back to the welcome, where pairing is not available, also for the right code said at once, and the demo still is', async () => {
    const { shop, world, cashier, caller, code } = await inCodeEntry(NUMBER_C);
    const wrong = [1, 2, 3].map((step) => otherCode(code, step));

    const first = await speak(world, caller, inWords(wrong[0] ?? ''));
    expectRefusal(world, first, wrong[0] ?? '');
    expectNoKey(first);
    await caller.hearEverythingOut();

    const second = await speak(world, caller, inWords(wrong[1] ?? ''));
    expectRefusal(world, second, wrong[1] ?? '');
    expect(second.join(' '), 'typing is offered').toMatch(/\bkeypad\b/i);
    expect(asksForCode(second)).toBe(true);
    expectAttempts(world, caller, 2);
    await caller.hearEverythingOut();

    const third = await speak(world, caller, inWords(wrong[2] ?? ''));
    expectRefusal(world, third, wrong[2] ?? '');
    expect(third.join(' ')).toMatch(/pairing is not available on this call/i);
    expectChoices(third);
    expectAttempts(world, caller, 3);
    await caller.hearEverythingOut();

    for (const said of ['code', inWords(code)]) {
      const lines = await speak(world, caller, said);
      expect(lines.join(' '), said).toMatch(/pairing is not available on this call/i);
      expect(digitsSaid(lines.join(' ')), 'no code was looked up').toEqual([]);
      expectChoices(lines);
      expectNoLane(world, lines);
      expectAttempts(world, caller, 3);
      await caller.hearEverythingOut();
    }
    expect(cashier.pairing()?.status, 'the code on the screen is untouched').toBe('issued');
    expect(shop.demos()).toEqual([]);
    await speak(world, caller, 'demo');
    expect(shop.demos(), 'the demo is still there').toHaveLength(1);
  });

  it('[T01][F01] a typed code that is refused gets no digits back', async () => {
    const { world, caller, code } = await inCodeEntry(NUMBER_A);
    const lines = await caller.press(otherCode(code));
    const text = lines.join(' ');
    expect(text).toMatch(/\bnot accepted\b/i);
    expect(digitsSaid(text)).toEqual([]);
    expectAttempts(world, caller, 1);
  });

  it('[T01][F01] a caller over the limit of code entries hears so for a code that is said, no code is looked up, and the call is back at the welcome', async () => {
    const shop = await openShop({ PAIR_ATTEMPTS_PER_WINDOW: '1' });
    const at = await inCodeEntry(NUMBER_A, { shop });
    const { world, cashier, caller, code } = at;
    expectRefusal(world, await speak(world, caller, inWords(otherCode(code))), otherCode(code));
    await caller.hearEverythingOut();
    const lines = await speak(world, caller, inWords(code));
    expect(lines[0]).toBe(TOO_MANY_CODES);
    expectChoices(lines);
    expectNoLane(world, lines);
    expectAttempts(world, caller, 1);
    expect(cashier.pairing()?.status).toBe('issued');
  });
});
