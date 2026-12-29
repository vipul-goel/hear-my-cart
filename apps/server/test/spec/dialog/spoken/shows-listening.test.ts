import { describe, expect, it } from 'vitest';

import { showsListening, yesNo } from '../../../../src/voice/dialog/spoken/index.js';
import { EVERY_LISTENING_SENTENCE, LISTENING_WORDS } from './listening-words.js';
import { QUESTIONS } from './spoken-support.js';

/*
 * Whole sentences that only show that the caller listens, such as "okay" (docs/FEATURES.md, F05;
 * docs/TEST_PLAN.md, T06). The list is closed: seven entries, each said once or twice, with any
 * marks and in any case. None of them is a yes, and none of them is a no.
 */

/** Sentences that are not on the list, each close to one that is. */
const NOT_ON_THE_LIST: readonly (readonly [string, readonly string[]])[] = [
  ['nothing at all', ['', ' ', '.', '?!', '-']],
  ['an entry said three times', LISTENING_WORDS.map((entry) => `${entry} ${entry} ${entry}`)],
  [
    'two different entries',
    LISTENING_WORDS.flatMap((one) =>
      LISTENING_WORDS.filter((other) => other !== one).map((other) => `${one}, ${other}`),
    ),
  ],
  [
    'an entry with a filler or a polite word',
    LISTENING_WORDS.flatMap((entry) => [
      `um, ${entry}`,
      `uh ${entry}`,
      `well, ${entry}`,
      `${entry}, um`,
      `${entry} please`,
      `${entry}, thank you`,
    ]),
  ],
  [
    'an entry inside something longer',
    LISTENING_WORDS.flatMap((entry) => [
      `${entry} then`,
      `that is ${entry}`,
      `${entry}, what is my total?`,
      `${entry}, make the coffee one`,
      `not ${entry}`,
      `is that ${entry}?`,
    ]),
  ],
  [
    'a yes or a no, alone or beside an entry',
    ['yes', 'no', 'go ahead', 'stop', 'cancel', 'okay yes', 'yes okay', 'okay, no', 'no, fine'],
  ],
  [
    'other words that show listening',
    ['hmm', 'uh huh', "that's right", 'I see', 'got it', 'good', 'great', 'k', 'okey', 'thanks'],
  ],
  [
    'words that only look like an entry',
    [
      'write',
      'rights',
      'bright',
      'surely',
      'assure',
      'finer',
      'all',
      'all rights',
      'okayed',
      'alight',
    ],
  ],
  ['a sentence nobody can read', ['оkay', 'okay\u0000', '好的', '\ud800']],
];

describe('[T06][F05] a sentence that only shows that the caller listens', () => {
  it.each(EVERY_LISTENING_SENTENCE.map((said) => [said] as const))('[T06][F05] "%s"', (said) => {
    expect(showsListening(said)).toBe(true);
    expect(showsListening(`  ${said}  `), 'with spaces around it').toBe(true);
  });

  it.each(EVERY_LISTENING_SENTENCE.map((said) => [said] as const))(
    '[T06][F05] "%s" is no yes and no no to any question',
    (said) => {
      for (const question of QUESTIONS) expect(yesNo(said, question), question).toBe('unclear');
    },
  );

  it.each(NOT_ON_THE_LIST)('[T06][F05] %s is not on the list', (_what, sentences) => {
    expect(sentences.filter((said) => showsListening(said))).toEqual([]);
  });

  it('[T06][F05] a very long sentence is read without trouble, and is not on the list', () => {
    expect(showsListening('okay '.repeat(20_000))).toBe(false);
    expect(showsListening(`okay${' '.repeat(100_000)}sure`)).toBe(false);
  }, 5_000);
});
