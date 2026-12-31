import { describe, expect, it } from 'vitest';

import { callCommand, goOnReply, showsListening } from './index.js';

const MORE = ['yes', 'go ahead', 'go on', 'continue', 'more', 'next'];
const ENOUGH = ['no', 'stop', "that's enough"];

const capital = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

describe('[T06][F02] the answer to whether the call shall go on with a list', () => {
  it.each(MORE)('[T06][F02] "%s" asks for the next part, in the forms a transcript has', (said) => {
    for (const words of [
      said,
      capital(said),
      `${capital(said)}.`,
      `${said}!`,
      `${said}, please.`,
    ]) {
      expect(goOnReply(words), words).toBe('more');
    }
    expect(goOnReply(`${said}, ${said}`), 'said twice').toBe('more');
  });

  it.each(ENOUGH)('[T06][F02] "%s" asks for no more of it', (said) => {
    for (const words of [
      said,
      capital(said),
      `${capital(said)}.`,
      `${said}!`,
      `${said}, please.`,
    ]) {
      expect(goOnReply(words), words).toBe('enough');
    }
    expect(goOnReply(`${said}, ${said}`), 'said twice').toBe('enough');
  });

  it.each([
    ['Yeah, go on.', 'more'],
    ['Yes, continue please.', 'more'],
    ['yes thank you', 'more'],
    ['No, thanks.', 'enough'],
    ['No, that is enough.', 'enough'],
    ['thats enough', 'enough'],
    ['No more.', 'enough'],
  ] as const)('[T06][F02] "%s" is a clear answer', (words, reply) => {
    expect(goOnReply(words)).toBe(reply);
  });

  it.each([
    '',
    '...',
    'yes?',
    'more?',
    'yes, um',
    'yes,',
    'yes and no',
    'okay',
    'sure',
    'right',
    'more rice',
    'next week',
    'no rice',
    'no, how much is the tea',
    'yes, remove the bread',
    'stop listening',
    'stop the rice',
    'yes yes yes',
    'send it',
    'repeat',
    'yes 1',
    'yes 😀',
    `yes${' '.repeat(200)}`,
  ])('[T06][F02] %j is no answer to it', (words) => {
    expect(goOnReply(words)).toBeNull();
  });

  it('[T06][F02] no answer to it is a command of the call or a sign of listening, and nothing is thrown', () => {
    for (const words of [...MORE, ...ENOUGH]) {
      expect(callCommand(words), words).toBeNull();
      expect(showsListening(words), words).toBe(false);
    }
    const values: readonly unknown[] = [undefined, null, 0, {}, ['yes'], Symbol('yes')];
    for (const value of values) expect(goOnReply(value as string)).toBeNull();
  });
});
