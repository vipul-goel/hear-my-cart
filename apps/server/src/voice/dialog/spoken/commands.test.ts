import { describe, expect, it } from 'vitest';

import {
  CALL_COMMANDS,
  callCommand,
  spokenDigits,
  welcomeChoice,
  yesNo,
  type CallCommand,
} from './index.js';

const SAID: Readonly<Record<CallCommand, readonly string[]>> = {
  finished: [
    'finished',
    "I'm finished.",
    'I am finished',
    'im done',
    "well, I'm done",
    'done',
    "that's all, thank you",
    "No, that's all.",
    "yes, I'm finished",
    'nothing else',
  ],
  stopListening: ['stop listening', 'Please stop listening.', 'stop listening to me'],
  repeat: ['repeat', 'repeat that', 'Say that again, please.', 'can you repeat that?', 'pardon?'],
  help: ['help', 'help me', 'What can I say?', 'what can I say'],
  keys: ['keys', 'which keys', 'What are the keys?', 'which keys can I press?'],
  status: [
    'status',
    'The status, please.',
    'its status',
    "it's status",
    'What is its status?',
    "What's the status?",
    'whats the status',
    'the status of my request',
    'What is the status of my request?',
    'my request status',
    'tell me the status',
    'How is my request?',
  ],
  cancel: ['cancel', 'cancel that', 'never mind', 'Forget it.'],
  readItems: ['Read every item.', 'keep reading'],
  readTotals: ['Only totals.', 'just the total'],
  readNothing: ['Stop reading.', 'be quiet'],
  whatIsLeft: ['What did I miss?', 'did I miss anything'],
};

describe('[F03][F08] commands to the call', () => {
  it.each(CALL_COMMANDS)('[F03][F08] knows %s', (command) => {
    for (const phrase of SAID[command]) expect(callCommand(phrase), phrase).toBe(command);
  });

  it.each([
    '',
    'um',
    'stop',
    'bye',
    'goodbye',
    'finished?',
    "I'm finished with,",
    "I'm finished...",
    'stop listening?',
    'cancel?',
    "don't stop listening",
    'well done',
    'Well, done.',
    "I'm not finished",
    'are you finished scanning the rice',
    "I'm finished paying",
    'I want to pay',
    'I have paid',
    'cancel the coffee',
    'cancel my request',
    'repeat alerts off',
    'help me remove the bread',
    'what is the status of the rice',
    'the status of my request for the bread',
    'my request',
    "don't tell me the status",
    'how many coffees',
    'yes',
    'no',
  ])('[F03][F08] %j is no command', (phrase) => {
    expect(callCommand(phrase)).toBeNull();
  });
});

describe('[F01][F03][F05] every matcher', () => {
  it('[F01][F03][F05] gives one of its fixed results for any words and never throws', () => {
    const pieces = [
      ...'yes no please do go ahead send it um well double forty eight oh 4 82 code demo'.split(
        ' ',
      ),
      ...["don't", '’', "'", '.', ',', '?', '-', '…', ':', ' ', '\n', '\u0000', '\uD800', '😀'],
      ...['constructor', '__proto__', 'é', '٤', '\u200B'],
    ];
    let state = 1;
    const next = (below: number): number => {
      state = (state * 48271) % 2147483647;
      return state % below;
    };
    for (let round = 0; round < 20_000; round += 1) {
      const glue = next(2) === 0 ? ' ' : '';
      const text = Array.from({ length: next(12) }, () => pieces[next(pieces.length)]).join(glue);
      expect(['yes', 'no', 'unclear']).toContain(yesNo(text, 'draft'));
      expect(['digits', 'none', 'unclear']).toContain(spokenDigits(text).kind);
      const choice = welcomeChoice(text);
      if (choice.kind === 'code') expect(choice.digits).toMatch(/^\d{6}$/u);
      expect([...CALL_COMMANDS, null]).toContain(callCommand(text));
    }
  });

  it('[F01][F03][F05] understands nothing in what is no string', () => {
    const values: readonly unknown[] = [undefined, null, 0, {}, ['yes'], Symbol('no'), 482156];
    for (const value of values) {
      const text = value as string;
      expect(yesNo(text, 'draft')).toBe('unclear');
      expect(spokenDigits(text)).toEqual({ kind: 'unclear' });
      expect(welcomeChoice(text)).toEqual({ kind: 'unclear' });
      expect(callCommand(text)).toBeNull();
    }
  });
});
