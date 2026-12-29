import { describe, expect, it } from 'vitest';

import { expectDemoStarted, openShop } from '../solo/helpers/index.js';
import {
  APPLIED,
  CONNECTED,
  NOT_CONNECTED,
  NUMBER_A,
  WAITING_FOR_CASHIER,
  unreachableAnswer,
  type Caller,
  type World,
} from './helpers/index.js';
import {
  ANSWER_MS,
  PARTIAL_ANSWER_MS,
  answerTo,
  asksForCode,
  atLaneQuestion,
  atWelcome,
  expectAttempts,
  expectChoices,
  expectFirstLaneQuestion,
  expectKeys,
  expectLaneQuestion,
  expectNoKey,
  expectUnanswered,
  expectWaiting,
  inCodeEntry,
  inGroups,
  inWords,
  nextLine,
  sayYesAndLink,
  speak,
  type AtLane,
} from './spoken-support.js';
import { SAY_YES_OR_NO } from './t06-spoken-support.js';

/*
 * A call before the link that is led by speech, without the language model and with speech that is
 * not understood (docs/TEST_PLAN.md, T12; docs/FEATURES.md, F01, F08 and sections 6.2 and 8). The
 * caller always hears something, is told of the keys only when words have not worked twice or when
 * they ask, and every key works all the while.
 */

/** The fixed prompt for a key with no action at the welcome (section 6.8). */
const NOTHING_AT_WELCOME = 'That key does nothing here. Press 0 to hear the choices again.';
/** The same in the code entry and at the lane question, where 0 does nothing: said alone. */
const NOTHING_HERE_ALONE = 'That key does nothing here.';
/** That prompt is said at most once in this time (section 6.2). */
const PROMPT_ONCE_MS = 10_000;

/** How the model fails, whatever it is asked. */
const FAILURES: readonly {
  readonly how: string;
  readonly script: (world: World, words: string) => void;
}[] = [
  {
    how: 'cannot be reached',
    script: ({ model }, words) => {
      model.whenAsked(words, unreachableAnswer());
    },
  },
  {
    how: 'times out',
    script: ({ model }, words) => {
      model.timesOutWhenAsked(words);
    },
  },
];

describe('[T12] a staffed call led by speech without the language model', () => {
  it.each(FAILURES)(
    '[T12][F01] the model $how: the welcome, the code, the lane question, the link and "I\'m finished" work as ever, and the model is never asked',
    async ({ script }) => {
      const at = await atWelcome(NUMBER_A);
      const { world, cashier, caller, code } = at;
      const [left = '', right = ''] = inGroups(code, [3, 3]);
      const asleep = ['what was that', 'code', left, right, 'hmm', 'Yes.', "I'm finished"];
      for (const words of asleep) script(world, words);

      expectChoices(await speak(world, caller, 'what was that'));
      await caller.hearEverythingOut();
      expect(asksForCode(await speak(world, caller, 'code'))).toBe(true);
      await caller.hearEverythingOut();
      expect(await speak(world, caller, left)).toEqual([]);
      expectFirstLaneQuestion(await speak(world, caller, right), cashier.lane);
      await caller.hearEverythingOut();
      expectLaneQuestion(await speak(world, caller, 'hmm'), cashier.lane);
      await caller.hearEverythingOut();
      await sayYesAndLink(at);
      expect((await speak(world, caller, "I'm finished")).join(' ')).toMatch(/\bcashier\b/i);
      expect(world.model.asked()).toEqual([]);
    },
  );
});

/** A place before the link at which the caller is asked something. */
interface Place {
  readonly place: string;
  readonly reach: () => Promise<AtLane>;
  /** Words that are not understood there. */
  readonly unclear: readonly string[];
  /** What the answer to them does, each time. */
  readonly asksAgain: (at: AtLane, lines: readonly string[]) => void;
  /** What it names from the second time on. */
  readonly namesKeys: (lines: readonly string[]) => void;
  /** What "which keys" names. */
  readonly keysNamed: (lines: readonly string[]) => void;
}

const expectTypingOffered = (lines: readonly string[]): void => {
  expect(lines.join(' '), 'typing is offered').toMatch(/\bkeypad\b|\btype\b/i);
};

const PLACES: readonly Place[] = [
  {
    place: 'at the welcome',
    reach: () => atWelcome(NUMBER_A),
    unclear: ['hello there', 'two coffees please', 'yes', 'no', 'are you in the queue'],
    asksAgain: (_at, lines) => {
      expectChoices(lines);
    },
    namesKeys: (lines) => {
      expectKeys(lines, ['1', '2']);
    },
    keysNamed: (lines) => {
      expectKeys(lines, ['1', '2', '0']);
    },
  },
  {
    place: 'in the code entry',
    reach: () => inCodeEntry(NUMBER_A),
    unclear: ['two coffees please', 'four hundred', 'one packet of rice', '482 coffees'],
    asksAgain: (_at, lines) => {
      expect(asksForCode(lines), 'the code is asked for').toBe(true);
    },
    namesKeys: expectTypingOffered,
    keysNamed: (lines) => {
      expectTypingOffered(lines);
      expect(lines.join(' '), 'star starts again').toMatch(/\bstar\b/i);
    },
  },
  {
    place: 'at the lane question',
    reach: () => atLaneQuestion(NUMBER_A),
    unclear: ['okay', 'two coffees please', 'who is that', 'are you in the queue'],
    asksAgain: ({ cashier }, lines) => {
      expect(lines.join(' ')).toContain(cashier.lane);
      expect(lines.join(' ')).toContain('?');
    },
    namesKeys: (lines) => {
      expectKeys(lines, ['1', '2']);
    },
    keysNamed: (lines) => {
      expectKeys(lines, ['1', '2']);
    },
  },
];

describe('[T12] speech that is not understood before the link', () => {
  it.each(PLACES)(
    '[T12][F01] $place: the first time the call asks again and names no key, the second time in a row and after that it names the keys, and nothing else happens',
    async ({ reach, unclear, asksAgain, namesKeys }) => {
      const at = await reach();
      const { world, cashier, caller } = at;
      const [first = '', ...others] = unclear;
      const once = await answerTo(world, caller, first);
      asksAgain(at, once);
      expectNoKey(once);
      await caller.hearEverythingOut();
      for (const words of others) {
        const again = await answerTo(world, caller, words);
        asksAgain(at, again);
        namesKeys(again);
        await caller.hearEverythingOut();
      }
      expect(world.services.pairing.callPairing(caller.handle).failedAttempts).toBe(0);
      expect(cashier.offer()).toBeNull();
      expect(at.shop.demos()).toEqual([]);
      expect(world.model.asked()).toEqual([]);
    },
  );

  it.each(PLACES)(
    '[T12][F01] $place: "which keys" says which keys there are, does nothing, and the call goes on where it was',
    async ({ reach, unclear, asksAgain, keysNamed }) => {
      const at = await reach();
      const { world, caller } = at;
      const before = world.services.pairing.callPairing(caller.handle);
      keysNamed(await answerTo(world, caller, 'which keys'));
      expect(world.services.pairing.callPairing(caller.handle)).toEqual(before);
      expect(at.shop.demos()).toEqual([]);
      await caller.hearEverythingOut();
      const next = await answerTo(world, caller, unclear[0] ?? '');
      asksAgain(at, next);
      expectNoKey(next, 'to have asked is no failure');
    },
  );

  it.each([
    { what: 'the choices asked for again', act: (w: World, c: Caller) => speak(w, c, 'repeat') },
    { what: 'the key 0', act: (_w: World, c: Caller) => c.press('0') },
    { what: 'a key with no action', act: (_w: World, c: Caller) => c.press('5') },
  ])(
    '[T12][F01] at the welcome $what between two unclear answers starts the count again: the second of them names no key',
    async ({ act }) => {
      const { world, caller } = await atWelcome(NUMBER_A);
      expectNoKey(await answerTo(world, caller, 'hello there'));
      await caller.hearEverythingOut();
      expect((await act(world, caller)).length).toBeGreaterThan(0);
      await caller.hearEverythingOut();
      const lines = await answerTo(world, caller, 'hello there');
      expectChoices(lines);
      expectNoKey(lines);
    },
  );

  it('[T12][F01] a caller who says nothing at the welcome hears the choices again with no key, then with the keys 1 and 2, and then a goodbye', async () => {
    const { world, caller } = await atWelcome(NUMBER_A);
    const wait = world.config.timing.welcomeRepeatMs + 1_000;
    const first = await nextLine(world, caller, wait);
    expectChoices(first);
    expectNoKey(first);
    await caller.hearEverythingOut();
    const second = await nextLine(world, caller, wait);
    expectChoices(second);
    expectKeys(second, ['1', '2']);
    expect(caller.ended()).toBe(false);
    await caller.hearEverythingOut();
    expect((await nextLine(world, caller, wait)).join(' ')).toMatch(/\bgoodbye\b/i);
    expect(caller.ended()).toBe(true);
  });
});

/** Everything a caller may say. After each the call must say something in time. */
const SAID = [
  'hello',
  'hello there',
  'yes?',
  'okay',
  'um',
  'what is this',
  'who are you',
  'two coffees please',
  'four hundred',
  'can you hear me',
  'I lost my code',
  'how much is the rice',
  "I'm finished",
  'cancel',
  'help',
  'which keys',
  'repeat',
  'say that again',
  'stop listening',
  '...',
  '?',
  'नमस्ते',
  'word '.repeat(300).trim(),
] as const;

describe('[T12] no silence before the link', () => {
  it.each([
    { place: 'at the welcome', reach: () => atWelcome(NUMBER_A) },
    { place: 'in the code entry', reach: () => inCodeEntry(NUMBER_A) },
    { place: 'at the lane question', reach: () => atLaneQuestion(NUMBER_A) },
  ])(
    '[T12][F01] $place: whatever the caller says, the call says something within 3 seconds',
    async ({ reach }) => {
      const { world, caller } = await reach();
      const silent: string[] = [];
      for (const words of SAID) {
        const lines = await answerTo(world, caller, words, ANSWER_MS);
        if (lines.length === 0) silent.push(words.slice(0, 40));
        await caller.hearEverythingOut();
        caller.heard();
      }
      expect(silent, 'what got no answer').toEqual([]);
      expect(caller.ended()).toBe(false);
      expect(world.model.asked()).toEqual([]);
    },
  );

  it.each([1, 2, 3, 4, 5])(
    '[T12][F01] %i digits of a code get a line within 3.5 seconds, and so does every group after them',
    async (count) => {
      const { world, caller, code } = await inCodeEntry(NUMBER_A);
      const lines = await answerTo(world, caller, inWords(code.slice(0, count)), PARTIAL_ANSWER_MS);
      expect(lines, 'one line').toHaveLength(1);
      expectNoKey(lines);
      expectAttempts(world, caller, 0);
      await world.pass(1_000);
      const more = await answerTo(world, caller, inWords(code.slice(count)), PARTIAL_ANSWER_MS);
      expect(more.length).toBeGreaterThan(0);
    },
  );

  it('[T12][F01] while the caller waits for the cashier every sentence gets the line that says so, and a yes or a no there changes nothing', async () => {
    const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
    expect(await speak(world, caller, 'yes')).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearEverythingOut();
    for (const words of ['no', 'yes', 'hello there', 'cancel', 'two coffees please']) {
      expect(await answerTo(world, caller, words), words).toEqual([WAITING_FOR_CASHIER]);
      expectWaiting(world, cashier, caller);
    }
    expect(await cashier.acceptPair()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([CONNECTED]);
  });
});

describe('[T12] every key before the link', () => {
  it('[T12][F01] at the welcome, also after speech that was not understood: 1 starts the demo', async () => {
    const { shop, world, caller } = await atWelcome(NUMBER_A);
    await speak(world, caller, 'hello there');
    expectDemoStarted(await caller.press('1'));
    expect(shop.demos()).toHaveLength(1);
  });

  it('[T12][F01] at the welcome, also after speech that was not understood: 2 leads to the code, and 0 says the choices', async () => {
    const { shop, world, caller } = await atWelcome(NUMBER_A);
    await speak(world, caller, 'hello there');
    expectChoices(await caller.press('0'));
    await caller.hearEverythingOut();
    const prompt = await caller.press('2');
    expect(asksForCode(prompt)).toBe(true);
    expectNoKey(prompt);
    expect(shop.demos()).toEqual([]);
  });

  it.each(['3', '4', '5', '6', '7', '8', '9', '*', '#'])(
    '[T12][F01] at the welcome %s gets the fixed prompt, once in 10 seconds, and starts nothing',
    async (key) => {
      const { shop, world, caller } = await atWelcome(NUMBER_A);
      expect(await caller.press(key)).toEqual([NOTHING_AT_WELCOME]);
      expect(await caller.press(key)).toEqual([]);
      await caller.hearOut();
      caller.heard();
      await world.pass(PROMPT_ONCE_MS);
      caller.heard();
      expect(await caller.press(key), 'after 10 seconds').toEqual([NOTHING_AT_WELCOME]);
      expect(shop.demos()).toEqual([]);
      expectAttempts(world, caller, 0);
    },
  );

  it('[T12][F01] in the middle of a spoken code: star clears it, hash gets the fixed prompt and leaves it, and a whole typed code is taken alone', async () => {
    const { world, cashier, caller, code } = await inCodeEntry(NUMBER_A);
    const [left = '', right = ''] = inGroups(code, [3, 3]);
    expect(await speak(world, caller, left)).toEqual([]);
    await caller.press('*');
    await speak(world, caller, right);
    expectAttempts(world, caller, 0);
    await caller.press('*');
    await caller.hearEverythingOut();
    caller.heard();

    expect(await speak(world, caller, left)).toEqual([]);
    expect(await caller.press('#')).toEqual([NOTHING_HERE_ALONE]);
    expectAttempts(world, caller, 0);
    expectFirstLaneQuestion(await speak(world, caller, right), cashier.lane);

    // The same again with the whole code typed.
    const other = await inCodeEntry(NUMBER_A);
    expect(await speak(other.world, other.caller, inWords('99'))).toEqual([]);
    expectFirstLaneQuestion(await other.caller.press(other.code), other.cashier.lane);
    expectUnanswered(other.world, other.cashier, other.caller);
  });

  it('[T12][F01] at the lane question, also after an unclear answer: 1 connects, and only the cashier’s accept is missing', async () => {
    const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
    await answerTo(world, caller, 'hmm');
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    expectWaiting(world, cashier, caller);
  });

  it('[T12][F01] at the lane question, also after an unclear answer: 2 rejects', async () => {
    const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
    await answerTo(world, caller, 'hmm');
    expect((await caller.press('2'))[0]).toBe(NOT_CONNECTED);
    expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'shopperRejected' });
    expectAttempts(world, caller, 0);
  });

  it.each(['0', '3', '4', '5', '6', '7', '*', '#'])(
    '[T12][F01] at the lane question %s gets the fixed prompt, once in 10 seconds, and answers nothing',
    async (key) => {
      const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
      expect(await caller.press(key)).toEqual([NOTHING_HERE_ALONE]);
      expect(await caller.press(key)).toEqual([]);
      await caller.hearEverythingOut();
      await world.pass(PROMPT_ONCE_MS);
      expect(caller.heard(), 'the question still waits: said once').toEqual([SAY_YES_OR_NO]);
      expect(await caller.press(key)).toEqual([NOTHING_HERE_ALONE]);
      expectUnanswered(world, cashier, caller);
    },
  );

  it.each(['8', '9'])(
    '[T12][F01] at the lane question %s is ignored in silence and answers nothing',
    async (key) => {
      const { shop, world, cashier, caller } = await atLaneQuestion(NUMBER_A);
      expect(await caller.press(key)).toEqual([]);
      await world.pass(ANSWER_MS);
      expect(caller.heard()).toEqual([]);
      expectUnanswered(world, cashier, caller);
      expect(shop.simulatedCashiers()).toBe(0);
    },
  );

  it('[T12][F01] keys alone still link a call as before', async () => {
    const shop = await openShop();
    const { world } = shop;
    const cashier = await world.openLane();
    const caller = await world.dial(NUMBER_A);
    expect(asksForCode(await caller.press('2'))).toBe(true);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expectLaneQuestion(await caller.press(cashier.code()), cashier.lane);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await cashier.acceptPair()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([CONNECTED]);
    expect(world.services.pairing.linkOf(caller.handle)?.lane).toBe(cashier.lane);
  });
});
