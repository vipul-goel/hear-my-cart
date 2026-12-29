import { describe, expect, it } from 'vitest';

import { callCommand, showsListening, yesNo } from './index.js';

const ENTRIES = ['okay', 'ok', 'sure', 'right', 'alright', 'all right', 'fine'];

const capital = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

/** Each entry said once and twice, in the forms that a transcript may have. */
const SAID = ENTRIES.flatMap((entry) =>
  [
    entry,
    `${entry} ${entry}`,
    `${entry}, ${entry}`,
    `${capital(entry)}. ${capital(entry)}`,
  ].flatMap((words) =>
    [words, capital(words), words.toUpperCase()].flatMap((cased) =>
      ['', '.', ',', '?', '!', '...', '…', ' -'].map((mark) => `${cased}${mark}`),
    ),
  ),
);

describe('[T06][F05] a sentence that only shows that the caller listens', () => {
  it.each(ENTRIES)(
    '[T06][F05] "%s", said once or twice, in any case and with any marks, is one',
    (entry) => {
      const forms = SAID.filter((words) => words.toLowerCase().startsWith(entry));
      expect(forms.length).toBeGreaterThanOrEqual(96);
      for (const words of forms) expect(showsListening(words), words).toBe(true);
    },
  );

  it('[T06][F05] is no yes, no no and no command, to any question', () => {
    for (const words of SAID) {
      for (const question of ['draft', 'withdrawal', 'lane'] as const) {
        expect(yesNo(words, question), `${words} to ${question}`).toBe('unclear');
      }
      expect(callCommand(words), words).toBeNull();
    }
  });

  it.each([
    '',
    ' ',
    '...',
    '?',
    'okay then',
    'okay thanks',
    'okay please',
    'please, okay',
    'um okay',
    'um, okay.',
    'okay, um',
    'well, okay',
    'okay, sure',
    'ok, okay',
    'alright, all right',
    'right, fine',
    'okay okay okay',
    'all right all right all right',
    'okay yes',
    'yes, okay',
    'no, fine',
    'right now',
    "that's right",
    "that's fine",
    'fine by me',
    'sure thing',
    'for sure',
    'are you sure',
    'not right',
    'all',
    'all all right',
    'all right right',
    'the right one',
    'okays',
    'surely',
    'k',
    'yes',
    'no',
    'okay 1',
    'okay\n',
    'okay 😀',
    'ökay',
    `okay${' '.repeat(200)}`,
  ])('[T06][F05] %j is none', (words) => {
    expect(showsListening(words)).toBe(false);
  });

  it('[T06][F05] what is no string is none, and nothing is thrown', () => {
    const values: readonly unknown[] = [undefined, null, 0, {}, ['okay'], Symbol('okay')];
    for (const value of values) expect(showsListening(value as string)).toBe(false);
  });
});
