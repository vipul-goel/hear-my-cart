import { describe, expect, it } from 'vitest';

import { welcomeChoice } from './index.js';

describe('[F01] the choice at the welcome', () => {
  it.each([
    'The demo.',
    'demo',
    'demo please',
    'try the demo',
    'I want to try the demo',
    'I’d like to try the demo, please.',
    'can I try the demo?',
    'no, the demo',
    'yes, the demo',
    "I don't have a code. The demo please.",
    "no I don't have a code, demo",
  ])('[F01] %j is the demo', (transcript) => {
    expect(welcomeChoice(transcript)).toEqual({ kind: 'solo' });
  });

  it.each([
    'I have a code',
    "Yes, I've got a code.",
    'um, I have a code',
    'the cashier gave me a code',
    'I have a code from the cashier',
    'a code',
  ])('[F01] %j is a code from the cashier', (transcript) => {
    expect(welcomeChoice(transcript)).toEqual({ kind: 'staffed' });
  });

  it.each([
    '482156',
    'Four eight two, one five six.',
    'my code is 48 21 56',
    'I have a code, 482156',
    "I have a code, it's 482156",
    'Yes, I have a code. My code is 482156.',
    'yes my code is 482156',
    'Yes, 482156',
    'yeah, um, four eight two one five six',
    'yes, 482156 please',
    'I have a code, 482156, please',
    'Okay, 482156, thank you.',
    'okay, yes, 482156',
    'so I have a code, 482156, thanks',
  ])('[F01] %j is the code itself', (transcript) => {
    expect(welcomeChoice(transcript)).toEqual({ kind: 'code', digits: '482156' });
  });

  it('[F01] gives shared results that no caller can change', () => {
    for (const transcript of ['demo', 'a code', 'repeat', 'keys', 'hello']) {
      expect(Object.isFrozen(welcomeChoice(transcript)), transcript).toBe(true);
    }
  });

  it.each([
    'I have a code, oh four eight two one five',
    'yes, my code is oh four eight two one five',
    'yes, zero four eight two one five',
  ])('[F01] %j is a code that begins with zero', (transcript) => {
    expect(welcomeChoice(transcript)).toEqual({ kind: 'code', digits: '048215' });
  });

  it.each(['repeat', 'say that again', 'can you repeat that?', 'one more time', 'Pardon?'])(
    '[F01] %j asks for the choices again',
    (transcript) => {
      expect(welcomeChoice(transcript)).toEqual({ kind: 'repeat' });
    },
  );

  it.each(['keys', 'which keys?', 'what are the keys?', 'which keys can I press'])(
    '[F01] %j asks for the keys',
    (transcript) => {
      expect(welcomeChoice(transcript)).toEqual({ kind: 'keys' });
    },
  );

  it.each([
    '',
    'yes',
    'no',
    'one',
    'two',
    '1',
    'not the demo',
    'no demo',
    'no, demo',
    "I don't want the demo",
    "I don't have a code",
    'no code',
    'the demo or a code',
    'I have a code, the demo',
    "I don't have a code, 482156",
    'demo 482156',
    '48215',
    '4821567',
    'I have a code, 4821',
    'I have a code for 82156',
    'yes 48215',
    'yes 4821567',
    'yes yes 482156',
    'yes but 482156',
    'no 482156',
    'okay 48215',
    'okay, no, 482156',
    'okay, oh four eight two one five',
    'I have a code. Four eight two one five. Oh.',
    'Yes, four eight two, oh, one five.',
    'oh, four eight two one five',
    'yes, oh four eight two one five',
    'I have a code, 4000 82',
    'I have a code, 4821 please',
    'sorry, 482156',
    'I have a coat',
    'hello',
  ])('[F01] %j is unclear', (transcript) => {
    expect(welcomeChoice(transcript)).toEqual({ kind: 'unclear' });
  });

  it.each(['I have no code', 'I have no code.', 'No, I have no code.', 'nope, I have no code'])(
    '[F01] %j, which leads out of the code entry, chooses nothing at the welcome: unclear, as before',
    (transcript) => {
      expect(welcomeChoice(transcript)).toEqual({ kind: 'unclear' });
    },
  );

  it('[F01] "I have no code" before the demo is not one of the welcome\'s sentences for having none: the demo is not chosen by it', () => {
    expect(welcomeChoice("I don't have a code, demo")).toEqual({ kind: 'solo' });
    expect(welcomeChoice('I have no code, demo')).toEqual({ kind: 'unclear' });
  });
});
