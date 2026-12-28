import { describe, expect, it } from 'vitest';

import { callCommand, spokenDigits, welcomeChoice, yesNo } from './index.js';

/*
 * Only the plain space separates words. Each other space character is put between two words, before
 * them and after them, in words that every matcher understands when they are written with plain
 * spaces. The characters are written as escapes, so that they can be seen here.
 */

const OTHER_SPACES: readonly (readonly [string, string])[] = [
  ['a tab', '\t'],
  ['a line feed', '\n'],
  ['a vertical tab', '\v'],
  ['a form feed', '\f'],
  ['a carriage return', '\r'],
  ['a carriage return and a line feed', '\r\n'],
  ['a next line', '\u0085'],
  ['a no-break space', '\u00a0'],
  ['an Ogham space', '\u1680'],
  ['an en space', '\u2002'],
  ['an em space', '\u2003'],
  ['a thin space', '\u2009'],
  ['a line separator', '\u2028'],
  ['a paragraph separator', '\u2029'],
  ['a narrow no-break space', '\u202f'],
  ['a mathematical space', '\u205f'],
  ['an ideographic space', '\u3000'],
  ['a byte order mark', '\ufeff'],
];

/** The words with the character between them, before them, after them, and beside a plain space. */
function withSpace(words: string, space: string): string[] {
  return [
    words.replace(' ', space),
    `${space}${words}`,
    `${words}${space}`,
    words.replace(' ', ` ${space}`),
  ];
}

describe('[T01][F01] only the plain space separates words', () => {
  it('[T01][F01] the words of these tests are understood when they are written with plain spaces', () => {
    for (const written of [(words: string) => words, (words: string) => `  ${words}  `]) {
      expect(yesNo(written('go ahead'), 'lane')).toBe('yes');
      expect(yesNo(written('no thanks'), 'lane')).toBe('no');
      expect(spokenDigits(written('482 156'))).toEqual({ kind: 'digits', digits: '482156' });
      expect(welcomeChoice(written('the demo'))).toEqual({ kind: 'solo' });
      expect(welcomeChoice(written('482 156'))).toEqual({ kind: 'code', digits: '482156' });
      expect(callCommand(written('say again'))).toBe('repeat');
    }
  });

  it.each(OTHER_SPACES)(
    '[T01][F01] %s makes a transcript unclear for every matcher',
    (_, space) => {
      for (const question of ['draft', 'withdrawal', 'lane'] as const) {
        for (const said of withSpace('go ahead', space))
          expect(yesNo(said, question)).toBe('unclear');
        for (const said of withSpace('no thanks', space))
          expect(yesNo(said, question)).toBe('unclear');
      }
      for (const said of withSpace('482 156', space)) {
        expect(spokenDigits(said)).toEqual({ kind: 'unclear' });
        expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
      }
      for (const said of withSpace('the demo', space)) {
        expect(welcomeChoice(said)).toEqual({ kind: 'unclear' });
      }
      for (const said of withSpace('say again', space)) expect(callCommand(said)).toBeNull();
    },
  );
});
