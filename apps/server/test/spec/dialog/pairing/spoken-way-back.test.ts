import { describe, expect, it } from 'vitest';

import { relayFrame } from '../../../../../../tests/support/mock-relay-caller/frames.js';
import { SILENCE_MS } from '../../../../src/voice/session/call/silence.js';
import { estimatedSpeakingMs } from '../../../../src/voice/session/speaking-time.js';
import { WAITING_FOR_CASHIER } from '../../../../src/voice/templates/pairing/index.js';
import { welcomeChoices } from '../../../../src/voice/templates/welcome.js';
import { relayMessages } from '../../../../src/voice/twilio/messages/index.js';
import {
  CODE,
  CONFIRMED,
  LANE,
  LONG_MS,
  NO_ACTION_HERE,
  REJECTED,
  WRONG_CODE,
  atReadback,
  atWelcome,
  callsOf,
  expectNothingAboutBasket,
  lookup,
  type PairingCall,
} from './pairing-support.js';
import {
  LEFT,
  RIGHT,
  WHOLE,
  codeEntryAfter,
  doSteps,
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
 * A caller who never touches the keypad, in the code entry and at the store and lane question
 * (docs/FEATURES.md, F01 and sections 6.8 and 8; docs/TEST_PLAN.md, T01). "Go back", or that there is
 * no code, leads from the code entry back to the choices of the welcome. Help has words of its own at
 * both places, and at the lane question a caller who says nothing is asked once to say yes or no.
 *
 * All of it is told from closed lists of whole sentences: the model is never asked.
 */

/** What the caller hears when they leave the code entry. */
const WENT_BACK = `Going back. ${welcomeChoices()}`;
const CODE_HELP =
  'Say the six-digit code from the cashier, or say, go back. To hear the keys, say, which keys.';
const LANE_QUESTION = `That is ${LANE} at Hear My Cart Demo Store. Shall I connect you?`;
const SAY_YES_OR_NO = 'Please say yes or no.';

const GO_BACK = [
  'go back',
  'Go back.',
  'Take me back.',
  'let me go back',
  'Go back, please.',
  "I don't have a code",
  'I don’t have a code.',
  'I do not have a code.',
  "No, I don't have a code.",
  'I have no code',
  'I have no code.',
  'No, I have no code.',
] as const;

/** Close to "I have no code." and not the same: a question, words that go on, digits, a part of it. */
const NOT_QUITE_NO_CODE = [
  'I have no code?',
  'Do I have no code?',
  'I have no code and',
  'I have no code for',
  'I have no code for the rice',
  'I have no code two four',
  'no code',
  'No code.',
] as const;

/** The call is at the welcome again: "demo" is a choice there, and digits are a code. */
async function expectAtWelcome(call: PairingCall): Promise<void> {
  expect(call.h.inputMode(), 'the input').toBe('menu');
  const [demo = []] = await doSteps(call, [say('demo')]);
  expect(demo.join(' ')).toMatch(/^This is a solo demo\b/);
  expect(callsOf(call.fakes).at(-1)).toBe('session.startSolo -> ok');
}

describe('[T01] out of the code entry by speech', () => {
  it.each(GO_BACK)(
    '[T01][F01] "%s" leads back to the choices: nothing is looked up, no attempt is used, and the demo can be chosen there',
    async (words) => {
      const { call, answers } = await codeEntryAfter([say(words)]);
      expect(answers[0]?.join(' ')).toBe(WENT_BACK);
      expectPairingCalls(call, []);
      expectAttempts(call, 0);
      await expectAtWelcome(call);
    },
  );

  it.each([
    { what: 'said digits', steps: [say(LEFT)] },
    { what: 'typed digits', steps: [press('231')] },
    { what: 'said and then typed digits', steps: [say('two three'), press('1')] },
  ] as const satisfies readonly { what: string; steps: readonly Step[] }[])(
    '[T01][F01] after $what: those digits are dropped, so the rest of the code is no code in the next code entry, and the whole code is',
    async ({ steps }) => {
      const { call, answers } = await codeEntryAfter([...steps, say('go back')]);
      expect(answers.at(-1)?.join(' ')).toBe(WENT_BACK);
      await doSteps(call, [press('2'), say(RIGHT), wait(3_500)]);
      expectPairingCalls(call, []);
      expectAttempts(call, 0);
      const [answer = []] = await doSteps(call, [say(WHOLE)]);
      expectPairingCalls(call, [lookup(CODE, 'ok')]);
      expectLaneAsked(call, answer);
    },
  );

  it('[T01][F01] after a refused code the attempt stays used, and going back uses none', async () => {
    const { call, answers } = await codeEntryAfter([say(inWords(WRONG_CODE)), say('go back')]);
    expect(answers[1]?.join(' ')).toBe(WENT_BACK);
    expectPairingCalls(call, [lookup(WRONG_CODE, 'codeNotAccepted')]);
    expectAttempts(call, 1);
  });

  it.each([
    'back',
    'Back.',
    'no',
    'sorry',
    'go back?',
    'Can I go back?',
    'should I go back',
    'go back to',
    'go back and',
    'go back two four',
    "don't go back",
    'the cashier told me to go back',
    'do I have a code',
    "Don't I have a code?",
    "I don't have a code for the rice",
    ...NOT_QUITE_NO_CODE,
    'hello there',
  ])(
    '[T01][F01] "%s" does not leave it: the right code said next is looked up at once',
    async (words) => {
      const { call, answers } = await codeEntryAfter([say(words), wait(3_500)]);
      expect(answers.flat().join(' ')).not.toContain('Going back.');
      expect(call.h.inputMode()).toBe('codeDigits');
      expectAttempts(call, 0);
      const [answer = []] = await doSteps(call, [say(WHOLE)]);
      expectPairingCalls(call, [lookup(CODE, 'ok')]);
      expectLaneAsked(call, answer);
    },
  );

  it.each([LEFT, WHOLE, inWords(WRONG_CODE), CODE])(
    '[T01][F01] the digits "%s" never lead back',
    async (words) => {
      const { call, answers } = await codeEntryAfter([say(words)]);
      expect(answers.flat().join(' ')).not.toContain('Going back.');
      expect(callsOf(call.fakes)).not.toContain('session.startSolo -> ok');
    },
  );

  it('[T01][F01] "no" between two groups takes back the first, and the caller stays in the code entry', async () => {
    const { call, answers } = await codeEntryAfter([say(LEFT), say('no')]);
    expect(answers.flat().join(' ')).not.toContain('Going back.');
    expect(call.h.inputMode()).toBe('codeDigits');
    await doSteps(call, [say(LEFT), say(RIGHT)]);
    expectPairingCalls(call, [lookup(CODE, 'ok')]);
  });
});

describe('[T01] at the welcome, where there is no code entry to leave', () => {
  it.each(['I have no code', 'I have no code.', 'No, I have no code.'])(
    '[T01][F01] "%s" chooses nothing: neither the demo nor the code entry, and the demo can be chosen next',
    async (words) => {
      const call = await atWelcome();
      const [answer = []] = await doSteps(call, [say(words)]);
      expect(answer.join(' ')).not.toContain('Going back.');
      expect(callsOf(call.fakes)).toEqual([]);
      await expectAtWelcome(call);
    },
  );
});

describe('[T01] help in the code entry', () => {
  it.each(['help', 'Help!', 'What can I say?'])(
    '[T01][F01] "%s" gets the words that can be said there, and no key; what was said of the code stays as it was before the question',
    async (words) => {
      const { call, answers } = await codeEntryAfter([say(words)]);
      expect(answers[0]).toEqual([CODE_HELP]);
      expectPairingCalls(call, []);
      expectAttempts(call, 0);
      const [answer = []] = await doSteps(call, [say(WHOLE)]);
      expectPairingCalls(call, [lookup(CODE, 'ok')]);
      expectLaneAsked(call, answer);
    },
  );

  it('[T01][F01] "Which keys?" there has a line of its own, which names them', async () => {
    const { answers } = await codeEntryAfter([say('which keys')]);
    expect(answers[0]).not.toEqual([CODE_HELP]);
    expect(answers[0]?.join(' ')).toMatch(/\bkeypad\b|\bpress\b|\btype\b/i);
  });
});

describe('[T01] silence at the store and lane question', () => {
  /** How long the question takes to say, by the call's own estimate, and then the silence. */
  const askedAfter = (call: PairingCall): number => estimatedSpeakingMs(call.readback) + SILENCE_MS;

  it('[T01][F01] once the question is over and the caller has said nothing for the time a silence takes, the call asks for a yes or a no, once, and nothing more', async () => {
    const call = await atReadback();
    const { h } = call;
    expect(call.readback).toBe(LANE_QUESTION);
    await h.settle(SILENCE_MS - 1);
    expect(h.fresh(), 'while the question may still be playing').toEqual([]);
    await h.settle(askedAfter(call));
    expect(h.fresh()).toEqual([SAY_YES_OR_NO]);
    await h.settle(LONG_MS);
    expect(h.fresh(), 'once').toEqual([]);
    expectPairingCalls(call, [lookup(CODE, 'ok')]);
    expectNothingAboutBasket(call, h.said());
  });

  it.each([
    { said: 'yes', line: [WAITING_FOR_CASHIER], pairing: CONFIRMED },
    { said: 'no', line: null, pairing: REJECTED },
  ])(
    '[T01][F01] a $said after it is the answer to the question',
    async ({ said, line, pairing }) => {
      const call = await atReadback();
      await call.h.settle(askedAfter(call));
      expect(call.h.fresh()).toEqual([SAY_YES_OR_NO]);
      const [answer] = await doSteps(call, [say(said)]);
      if (line !== null) expect(answer).toEqual(line);
      expectPairingCalls(call, [lookup(CODE, 'ok'), pairing]);
    },
  );

  it('[T01][F01] it is no failure: words that are no answer after it get the question alone, as the first of them do', async () => {
    const call = await atReadback();
    await call.h.settle(askedAfter(call));
    call.h.fresh();
    const [answer] = await doSteps(call, [say('is that my lane')]);
    expect(answer).toEqual([LANE_QUESTION]);
  });

  it('[T01][F01] a question that was asked again is followed by it once more', async () => {
    const call = await atReadback();
    await call.h.settle(askedAfter(call));
    call.h.fresh();
    await doSteps(call, [say('repeat')]);
    await call.h.settle(LONG_MS);
    expect(call.h.fresh()).toEqual([SAY_YES_OR_NO]);
  });

  /** What the caller does that answers nothing, and still shows that they are there. */
  const SIGNS: readonly (readonly [what: string, act: (call: PairingCall) => void])[] = [
    ['a key that does nothing and gets no line', ({ h }) => h.press('8')],
    ['a key that does nothing and is told so', ({ h }) => h.press('5')],
    [
      'a sound with no words',
      ({ h }) => {
        for (const state of ['on', 'off']) {
          const frame = JSON.stringify(relayFrame('callerSpeaking', { state }));
          const message = relayMessages.parseInbound(frame);
          if (message.type === 'setup') throw new Error('A set-up message never comes here.');
          h.callSession.onMessage(message);
        }
      },
    ],
  ];

  it.each(SIGNS)(
    '[T01][F01] %s begins the silence anew: the line comes no sooner than a whole silence after it, and once',
    async (_what, act) => {
      const call = await atReadback();
      const { h } = call;
      await h.settle(askedAfter(call) - 1);
      expect(h.fresh(), 'before the silence is over').toEqual([]);
      act(call);
      await h.settle(SILENCE_MS - 1);
      expect(h.fresh(), 'a whole silence after the sign').not.toContain(SAY_YES_OR_NO);
      await h.settle(LONG_MS);
      expect(h.fresh(), 'then').toEqual([SAY_YES_OR_NO]);
      expectPairingCalls(call, [lookup(CODE, 'ok')]);
    },
  );

  it('[T01][F01] once the caller has answered it does not come', async () => {
    for (const words of ['yes', 'no']) {
      const call = await atReadback();
      await doSteps(call, [say(words)]);
      await call.h.settle(LONG_MS);
      expect(call.h.said()).not.toContain(SAY_YES_OR_NO);
    }
  });
});

describe('[T01] help at the store and lane question', () => {
  it.each(['help', 'What can I say?'])(
    '[T01][F01] "%s" has the question asked again and says how to answer, with no key; it is no failure, and a yes then counts',
    async (words) => {
      const call = await atReadback();
      const [first, again] = await doSteps(call, [say(words), say(words)]);
      for (const answer of [first, again]) {
        expect(answer?.join(' ')).toBe(`${LANE_QUESTION} ${SAY_YES_OR_NO}`);
      }
      // Two in a row that are no answer would bring the keys. Help is none of them.
      const [other, yes] = await doSteps(call, [say('is that my lane'), say('yes')]);
      expect(other).toEqual([LANE_QUESTION]);
      expect(yes).toEqual([WAITING_FOR_CASHIER]);
      expectPairingCalls(call, [lookup(CODE, 'ok'), CONFIRMED]);
      expect(call.h.said()).not.toContain(NO_ACTION_HERE);
    },
  );
});
