import { describe, expect, it } from 'vitest';

import { CODE, LONG_MS, NO_ACTION_HERE, WRONG_CODE, atWelcome, lookup } from './pairing-support.js';
import {
  LEFT,
  RIGHT,
  WHOLE,
  codeEntryAfter,
  doSteps,
  expectAsksForCode,
  expectAttempts,
  expectLaneAsked,
  expectPairingCalls,
  inWords,
  press,
  say,
  wait,
  type Step,
} from './spoken-support.js';

/*
 * What reaches the pairing when a caller says the code (docs/FEATURES.md, F01 and section 8;
 * docs/TEST_PLAN.md, T01). A code that is looked up uses one of three attempts and could belong to
 * another lane, so exactly six digits that are certain are looked up, once. No code is made of typed
 * and spoken digits, nor of digits from before and after the call asked for the whole code.
 */

const OK = lookup(CODE, 'ok');
const REFUSED = lookup(WRONG_CODE, 'codeNotAccepted');
const HELD_MS = 10_000;

interface Row {
  readonly what: string;
  readonly steps: readonly Step[];
}

/** Each of these ends in exactly one lookup, of the right code. */
const WHOLE_CODES: readonly Row[] = [
  { what: 'six digits in one breath', steps: [say(WHOLE)] },
  { what: 'six digits as numerals', steps: [say(CODE)] },
  { what: 'two groups', steps: [say(LEFT), say(RIGHT)] },
  { what: 'three groups', steps: [say('two three'), say('one two'), say('zero one')] },
  { what: 'groups as numerals', steps: [say('23'), say('12'), say('01')] },
  { what: 'six single digits', steps: [...CODE].map((digit) => say(inWords(digit))) },
  { what: 'groups five seconds apart', steps: [say(LEFT), wait(5_000), say(RIGHT)] },
  {
    what: 'groups that together take longer than ten seconds, each within ten of the last',
    steps: [say('two three'), wait(8_000), say('one two'), wait(8_000), say('zero one')],
  },
  {
    what: 'words with no digit between two groups',
    steps: [say(LEFT), say('hello there'), say(RIGHT)],
  },
  { what: 'a whole code after a held group', steps: [say('nine nine'), say(WHOLE)] },
  { what: 'a whole code after its own first group', steps: [say(LEFT), say(WHOLE)] },
  { what: 'a typed code after a held group', steps: [say(LEFT), press(CODE)] },
  { what: 'a said code after two typed digits', steps: [press('48'), say(WHOLE)] },
  { what: 'hash between two groups', steps: [say(LEFT), press('#'), say(RIGHT)] },
  { what: 'hash inside a typed code', steps: [press('231#201')] },
  {
    what: 'the prompt asked for again between two tries',
    steps: [say('nine nine'), say('sorry'), say('repeat'), say(WHOLE)],
  },
];

/** After each of these nothing was looked up, whatever was held is gone, and the right code works. */
const NO_CODES: readonly Row[] = [
  { what: 'five digits and ten seconds', steps: [say(inWords('23120')), wait(HELD_MS)] },
  { what: 'seven digits', steps: [say(inWords('2312014'))] },
  { what: 'nine digits', steps: [say(inWords('231201456'))] },
  { what: 'twelve digits, the code said twice in one breath', steps: [say(`${WHOLE} ${WHOLE}`)] },
  { what: 'four digits and three more', steps: [say(inWords('2312')), say(inWords('201'))] },
  { what: 'five digits and five more', steps: [say(inWords('23120')), say(inWords('23120'))] },
  { what: 'a group, "no", the other group', steps: [say(LEFT), say('no'), say(RIGHT)] },
  { what: 'a group, "sorry", the other group', steps: [say(LEFT), say('Sorry.'), say(RIGHT)] },
  {
    what: 'a group, and "sorry" with the other group',
    steps: [say(LEFT), say(`sorry, ${RIGHT}`)],
  },
  { what: 'a group, and "no" with the other group', steps: [say(LEFT), say(`No, ${RIGHT}.`)] },
  {
    what: 'an unclear group in the middle',
    steps: [say('two three'), say('four hundred'), say('one two'), say('zero one')],
  },
  { what: 'an unclear group and then a whole group', steps: [say('four hundred'), say(RIGHT)] },
  {
    what: 'a number with other words in the middle',
    steps: [say(LEFT), say('two coffees please'), say(RIGHT)],
  },
  { what: 'a group, ten seconds, the other group', steps: [say(LEFT), wait(HELD_MS), say(RIGHT)] },
  { what: 'words with a number in them', steps: [say('two coffees please')] },
  { what: 'words with no digit', steps: [say('hello there')] },
  { what: 'half typed, half said', steps: [press('231'), say(RIGHT)] },
  { what: 'half said, half typed', steps: [say(LEFT), press('201')] },
  { what: 'said, typed and said in turn', steps: [say('two three'), press('12'), say('zero one')] },
  { what: 'star between two groups', steps: [say(LEFT), press('*'), say(RIGHT)] },
  {
    what: 'a group, two typed digits, and after ten seconds the other group',
    steps: [say(LEFT), press('48'), wait(HELD_MS), say(RIGHT)],
  },
];

describe('[T01] a spoken code that is whole', () => {
  it.each(WHOLE_CODES)(
    '[T01][F01] $what: the six digits are looked up once, the lane is asked about, and nothing is looked up after it',
    async ({ steps }) => {
      const { call, answers } = await codeEntryAfter(steps);
      expectPairingCalls(call, [OK]);
      expectLaneAsked(call, answers.at(-1) ?? []);
      await call.h.settle(LONG_MS);
      expectPairingCalls(call, [OK]);
      expect(call.fakes.session.standing()).toMatchObject({ state: 'reserved' });
    },
  );

  it.each([
    { how: 'as words', said: WHOLE },
    { how: 'as numerals', said: CODE },
    { how: 'after "I have a code"', said: `I have a code, ${WHOLE}.` },
    { how: 'after "my code is"', said: `My code is ${WHOLE}.` },
  ])(
    '[T01][F01] said at the welcome $how: it is looked up once, with no prompt for the code before the lane question',
    async ({ said }) => {
      const call = await atWelcome();
      const [answer = []] = await doSteps(call, [say(said)]);
      expect(answer, 'the lane question alone').toHaveLength(1);
      expectLaneAsked(call, answer);
      expectPairingCalls(call, [OK]);
    },
  );

  it('[T01][F01] a wrong code said at the welcome is one attempt and leads to the code entry, where the right one can be said in groups', async () => {
    const call = await atWelcome();
    const [answer = []] = await doSteps(call, [say(inWords(WRONG_CODE))]);
    expect(answer.join(' ')).toMatch(/\bnot accepted\b/i);
    expectAsksForCode(answer);
    expectAttempts(call, 1);
    expect(call.h.inputMode()).toBe('codeDigits');
    await doSteps(call, [say(LEFT), say(RIGHT)]);
    expectPairingCalls(call, [REFUSED, OK]);
  });

  it('[T01][F01] five and seven digits at the welcome are no code: nothing is looked up, and neither counts towards a code said after them', async () => {
    const call = await atWelcome();
    const steps = [say(inWords('23120')), say(inWords('2312014')), say('one')];
    for (const answer of await doSteps(call, steps)) expect(answer.length).toBeGreaterThan(0);
    expectPairingCalls(call, []);
    expectAttempts(call, 0);
    await doSteps(call, [say(WHOLE)]);
    expectPairingCalls(call, [OK]);
  });
});

describe('[T01] what is no whole code', () => {
  it.each(NO_CODES)(
    '[T01][F01] $what: nothing is looked up, no attempt is used, and the right code said next is looked up alone',
    async ({ steps }) => {
      const { call } = await codeEntryAfter(steps);
      expectPairingCalls(call, []);
      expectAttempts(call, 0);
      const [answer = []] = await doSteps(call, [say(WHOLE)]);
      expectPairingCalls(call, [OK]);
      expectLaneAsked(call, answer);
    },
  );

  it.each([
    { what: 'seven digits', steps: [say(inWords('2312014'))] },
    { what: '"no" after a group', steps: [say(LEFT), say('no')] },
    { what: '"sorry" after a group', steps: [say(LEFT), say('sorry')] },
    { what: 'an unclear group', steps: [say(LEFT), say('four hundred')] },
    { what: 'ten seconds after a group', steps: [say(LEFT), wait(HELD_MS)] },
    { what: 'three typed digits and ten seconds', steps: [press('231'), wait(HELD_MS)] },
  ])(
    '[T01][F01] once the call asks for the whole code after $what, nothing is held: the last five digits, or the first five, are no code with what came before',
    async ({ steps }) => {
      for (const part of [CODE.slice(1), CODE.slice(0, 5), CODE.slice(3)]) {
        const { call, answers } = await codeEntryAfter(steps);
        expectAsksForCode(answers.at(-1) ?? []);
        await doSteps(call, [say(inWords(part))]);
        expectPairingCalls(call, []);
        expectAttempts(call, 0);
      }
    },
  );
});

describe('[T01] refused codes, said and typed', () => {
  it('[T01][F01] a code said twice is two attempts, each looked up once; what was typed before a said code does not come back after it', async () => {
    const { call } = await codeEntryAfter([press('48'), say(inWords(WRONG_CODE))]);
    expectPairingCalls(call, [REFUSED]);
    expectAttempts(call, 1);
    await doSteps(call, [press('2312')]);
    expectPairingCalls(call, [REFUSED]);
    await doSteps(call, [press('01')]);
    expectPairingCalls(call, [REFUSED, OK]);
  });

  it('[T01][F01] what was said before a typed code does not come back after it', async () => {
    const { call } = await codeEntryAfter([say(LEFT), press(WRONG_CODE), say(RIGHT)]);
    expectPairingCalls(call, [REFUSED]);
    expectAttempts(call, 1);
    await doSteps(call, [say('no'), say(WHOLE)]);
    expectPairingCalls(call, [REFUSED, OK]);
  });

  it('[T01][F01] three refused codes, two said and one typed, use up the attempts, and nothing said or typed after them is looked up', async () => {
    const { call, answers } = await codeEntryAfter([
      say(inWords(WRONG_CODE)),
      press(WRONG_CODE),
      say(inWords(WRONG_CODE)),
    ]);
    expectPairingCalls(call, [REFUSED, REFUSED, REFUSED]);
    expectAttempts(call, 3);
    expect(answers.at(-1)?.join(' ')).toMatch(/pairing is not available on this call/i);
    // At the welcome again, where the digits of a code would be choices: none is typed there.
    await doSteps(call, [say(WHOLE), say('code'), say(WHOLE), press('2')]);
    expectPairingCalls(call, [REFUSED, REFUSED, REFUSED]);
  });
});

describe('[T12] star and hash in the middle of a spoken code', () => {
  it('[T12][F01] star clears what was said, as it clears what was typed: the other three digits after it are no code', async () => {
    const { call } = await codeEntryAfter([say(LEFT), press('*'), say(RIGHT), wait(3_500)]);
    expectPairingCalls(call, []);
    expectAttempts(call, 0);
    await doSteps(call, [say(LEFT)]);
    // Two groups after the star, in the order they were said.
    expectPairingCalls(call, [lookup('201231', 'codeNotAccepted')]);
  });

  it('[T12][F01] hash gets the fixed prompt for a key with no action, and what was said stays', async () => {
    const { call, answers } = await codeEntryAfter([say(LEFT), press('#')]);
    expect(answers[1]).toEqual([NO_ACTION_HERE]);
    expectPairingCalls(call, []);
    await doSteps(call, [say(RIGHT)]);
    expectPairingCalls(call, [OK]);
  });

  it.each(['0', '1', '2', '3', '8', '9'])(
    '[T12][F01] the digit %s typed in the middle of a spoken code is a digit of a typed code and no choice: nothing is confirmed, rejected or looked up, and no demo starts',
    async (key) => {
      const { call, answers } = await codeEntryAfter([say(LEFT), press(key)]);
      expect(answers[1], 'a digit gets no line').toEqual([]);
      expectPairingCalls(call, []);
      expectAttempts(call, 0);
      expect(call.h.inputMode()).toBe('codeDigits');
    },
  );
});
