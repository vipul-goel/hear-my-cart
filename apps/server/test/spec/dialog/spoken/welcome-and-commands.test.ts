import { describe, expect, it } from 'vitest';

import { callCommand, welcomeChoice } from '../../../../src/voice/dialog/spoken/index.js';
import type { WelcomeChoice } from '../../../../src/voice/dialog/spoken/types.js';
import { firstFew, joinGroups, randomCode, seeded, spellGroups } from './spoken-support.js';

/*
 * What a caller says at the welcome, and the short sentences that steer the call itself. Both are
 * closed lists over the whole sentence. At the welcome a doubtful answer is asked again. During a
 * call, words that are no command go on to be understood as a question or a request about the bill,
 * so a sentence about the shopping must never be taken for a command.
 */

describe('[T01][F01] the choice at the welcome', () => {
  it.each([
    ['the demo', 'solo'],
    ['The demo.', 'solo'],
    ['try the demo', 'solo'],
    ['Try the demo, please.', 'solo'],
    ['demo please', 'solo'],
    ['Demo, please.', 'solo'],
    ['Um, the demo.', 'solo'],
    ['I have a code', 'staffed'],
    ['I have a code.', 'staffed'],
    ['Well, I have a code.', 'staffed'],
    ['the cashier gave me a code', 'staffed'],
    ['The cashier gave me a code.', 'staffed'],
    ['repeat', 'repeat'],
    ['Repeat, please.', 'repeat'],
    ['which keys', 'keys'],
    ['Which keys, please.', 'keys'],
  ] as const)('[T01][F01] "%s" is %s', (said, kind) => {
    expect(welcomeChoice(said)).toEqual({ kind });
  });

  it.each([
    ['482156', '482156'],
    ['482156.', '482156'],
    ['48 21 56', '482156'],
    ['4-8-2-1-5-6', '482156'],
    ['Four eight two, one five six.', '482156'],
    ['forty eight twenty one fifty six', '482156'],
    ['double four eight two one five', '448215'],
    ['um, 482156', '482156'],
    ['I have a code 482156', '482156'],
    ['I have a code, four eight two, one five six.', '482156'],
    ['my code is 482156', '482156'],
    ['My code is 48 21 56.', '482156'],
    ['Yes, 482156', '482156'],
    ['yes 482156', '482156'],
    ['Yes, four eight two, one five six.', '482156'],
    ['my code is oh four eight two one five', '048215'],
  ])('[T01][F01] the code said at once: "%s"', (said, digits) => {
    expect(welcomeChoice(said)).toEqual({ kind: 'code', digits });
  });

  it.each([
    // Too few or too many digits.
    '4',
    '482',
    '48215',
    '4821567',
    'four eight two one five',
    'I have a code 48215',
    'my code is 4821567',
    'one',
    'two',
    // Digits that are no code, or cannot be told for certain.
    '482156 coffees',
    '482156 sorry 482157',
    'four hundred eighty two one five six',
    '482156 or the demo',
    "I don't have a code 482156",
    '482156 is not my code',
    'No, 482156',
    'no 482156',
    'Yes, 48215',
    'Yes, 4821567',
    'yes, 482156 coffees',
    'yes or no 482156',
    'Yes, not 482156',
    'Oh, 48215',
    'oh four eight two one five',
    'Yes, oh, four eight two one five',
    '48215. Oh.',
    'I have a code, 48215. Oh.',
    '400 82 1',
    // Two choices at once.
    'the demo or a code',
    'I have a code but I want the demo',
    'I have a code and the demo',
    'the demo, I have a code',
    // Nothing chosen.
    'hello',
    'yes',
    'no',
    'okay',
    'um',
    'what is this',
    'who are you',
    'I have a coat',
    'I have a cold',
    'I have a question',
    'I have a coupon code for the rice',
    'the cashier gave me a bag',
    'the cashier gave me a cold look',
    'the demolition',
    'two coffees please',
    'how much is the rice',
    'are you in the queue',
  ])('[T01][F01] "%s" is unclear', (said) => {
    expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
  });

  it.each([
    "I don't have a code",
    "I don't have a code.",
    'I do not have a code',
    'I have no code',
    'no code',
    'I never got a code',
    'I lost my code',
    'the cashier did not give me a code',
    "the cashier didn't give me a code",
    'the cashier gave me no code',
    'nobody gave me a code',
    'do I need a code',
    'what code',
    'she has a code',
    'I have a code at home',
  ])('[T01][F01] "%s" is not taken for having a code', (said) => {
    expect(['staffed', 'code']).not.toContain(welcomeChoice(said).kind);
  });

  it.each([
    'not the demo',
    "I don't want the demo",
    'I do not want to try the demo',
    'no demo',
    'the demo is not working',
    'is this the demo',
    'what is the demo',
    'my son tried the demo yesterday',
  ])('[T01][F01] "%s" is not taken for choosing the demo', (said) => {
    expect(welcomeChoice(said).kind).not.toBe('solo');
  });

  it.each([
    ['I would like to try the demo', ['solo', 'unclear']],
    ['say that again', ['repeat', 'unclear']],
    ['which keys?', ['keys', 'unclear']],
  ] as const)('[T01][F01] "%s" gives no choice other than its own', (said, allowed) => {
    expect(allowed).toContain(welcomeChoice(said).kind);
  });

  it('[T01][F01] 2000 random codes in random spellings give exactly that code', () => {
    const choices = seeded(9_141);
    const failures: string[] = [];
    for (let run = 0; run < 2000; run += 1) {
      const code = randomCode(choices);
      const before = choices.pick(['', '', 'I have a code ', 'I have a code, ', 'my code is ']);
      const said = `${before}${joinGroups(spellGroups(code, choices), choices)}`;
      const result: WelcomeChoice = welcomeChoice(said);
      const got = result.kind === 'code' ? result.digits : result.kind;
      if (got !== code) failures.push(`"${said}" is ${code}, read as ${got}`);
    }
    expect(firstFew(failures)).toEqual([]);
  });

  it('[T01][F01] a code with a digit missing or one too many is never submitted', () => {
    const choices = seeded(5_520);
    const failures: string[] = [];
    for (let run = 0; run < 1000; run += 1) {
      const code = randomCode(choices);
      for (const digits of [code.slice(0, 5), `${code}${String(choices.below(10))}`]) {
        for (const said of [digits, [...digits].join(' '), `I have a code ${digits}`]) {
          const result = welcomeChoice(said);
          if (result.kind !== 'unclear') failures.push(`"${said}" gives ${result.kind}`);
        }
      }
    }
    expect(firstFew(failures)).toEqual([]);
  });
});

describe('[F03][F08] sentences that steer the call', () => {
  it.each([
    ["I'm finished", 'finished'],
    ["I'm finished.", 'finished'],
    ['I’m finished.', 'finished'],
    ['I am finished', 'finished'],
    ["Um, I'm finished.", 'finished'],
    ['stop listening', 'stopListening'],
    ['Stop listening.', 'stopListening'],
    ['Please stop listening.', 'stopListening'],
    ['repeat', 'repeat'],
    ['Repeat, please.', 'repeat'],
    ['help', 'help'],
    ['Help!', 'help'],
    ['what can I say', 'help'],
    ['What can I say?', 'help'],
    ['which keys', 'keys'],
    ['Which keys.', 'keys'],
    ['cancel', 'cancel'],
    ['Cancel, please.', 'cancel'],
    ['status', 'status'],
    ['Status.', 'status'],
    ['the status', 'status'],
    ['The status, please.', 'status'],
    ['its status', 'status'],
    ['What is its status?', 'status'],
    ["What's its status?", 'status'],
    ['What is the status?', 'status'],
    ["What's the status?", 'status'],
    ['What’s the status?', 'status'],
    ['the status of my request', 'status'],
    ['What is the status of my request?', 'status'],
    ["What's the status of my request?", 'status'],
    ['my request status', 'status'],
    ['Tell me the status.', 'status'],
    ['Please tell me the status.', 'status'],
    ['How is my request?', 'status'],
    ['Um, the status.', 'status'],
  ] as const)('[F03][F08] "%s" is %s', (said, command) => {
    expect(callCommand(said)).toBe(command);
  });

  it.each([
    // Near "finished".
    'finished?',
    'are you finished',
    'are you finished scanning the rice',
    'is the cashier finished',
    'have you finished',
    "I'm not finished",
    'I am not finished yet',
    "I'm almost finished",
    "I'm finished with the milk",
    "I'm finished scanning",
    "when I'm finished",
    "he's finished",
    'unfinished',
    'finish the rice',
    'the finished total',
    'bye',
    // Near "stop listening".
    'stop',
    'stop it',
    'stop scanning',
    'stop listening to him',
    "don't stop listening",
    'do not stop listening',
    'are you listening',
    'keep listening',
    'start listening',
    'did you stop listening',
    // Near "repeat".
    "don't repeat",
    'is there a repeat of the rice',
    'the coffee is a repeat',
    'was the milk scanned on repeat',
    // Near "help".
    'help me find the milk',
    'help yourself',
    'can you help my son',
    'help him with the bags',
    'no help needed',
    // Near "which keys".
    'where are my keys',
    'I lost my keys',
    'which keys are yours',
    'my car keys',
    'the keys are in my bag',
    'which cheese',
    // Near "cancel".
    'cancel the coffee',
    'cancel the discount on the rice',
    "don't cancel",
    'do not cancel it',
    'was it cancelled',
    'can I cancel my card',
    // Near "status".
    'what is the status of the rice',
    'the status of the coffee discount',
    'is the cashier giving you the status',
    "don't tell me the status",
    'the statue',
    'he told me the status',
    'how is my son',
    'how is my request for the bread different',
    'remove the status',
    'my request',
    // Questions and requests about the bill, and other talk.
    'how many coffees',
    'what is my total',
    'change the coffee to one',
    'remove the rice',
    'two',
    '482156',
    'yes',
    'no',
    'okay',
    'hello',
    'do you want a bag',
    'are you in the queue',
  ])('[F03][F08] "%s" is no command', (said) => {
    expect(callCommand(said)).toBeNull();
  });

  it.each([
    ['finished', 'finished'],
    ['stop listening?', 'stopListening'],
    ['repeat that', 'repeat'],
    ['say that again', 'repeat'],
    ['help me', 'help'],
    ['which keys?', 'keys'],
    ['cancel it', 'cancel'],
    ['cancel that', 'cancel'],
  ] as const)('[F03][F08] "%s" is %s or no command, never another one', (said, only) => {
    expect([only, null]).toContain(callCommand(said));
  });

  it('[F03][F08] a command inside a longer sentence, or beside another command, is no command', () => {
    const commands: readonly (readonly [words: string, command: string])[] = [
      ["I'm finished", 'finished'],
      ['stop listening', 'stopListening'],
      ['repeat', 'repeat'],
      ['help', 'help'],
      ['which keys', 'keys'],
      ['cancel', 'cancel'],
      ['status', 'status'],
      ['what is the status of my request', 'status'],
    ];
    const before = ['she said', 'never', 'the coffee', 'two', 'is it true that', 'if', 'mum'];
    const after = ['the coffee', 'two packets', 'for the rice', 'or not', 'said the man', 'later'];
    const sentences = commands.flatMap(([words, command]) => [
      ...before.map((other) => `${other} ${words}`),
      ...after.map((other) => `${words} ${other}`),
      ...commands.filter(([, other]) => other !== command).map(([other]) => `${words} ${other}`),
    ]);
    const failures = sentences.flatMap((said) => {
      const got = callCommand(said);
      return got === null ? [] : [`"${said}" is ${got}`];
    });
    expect(firstFew(failures)).toEqual([]);
  });
});
