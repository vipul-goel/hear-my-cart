import { describe, expect, it } from 'vitest';

import {
  KNOWN_START_LEAD_MS,
  UNKNOWN_START_BASE_MS,
  UNKNOWN_START_PER_WORD_MS,
  WINDOW_AT_LEAST_MS,
  certainlyBeganAfter,
  countSpokenWords,
  type UtteranceAndMoment,
} from './certainly-after.js';

/*
 * Whether an utterance certainly began after a moment of the call (docs/FEATURES.md, section 8
 * "Before pairing"; docs/TEST_PLAN.md, T15), at the boundary of each part of the rule. The times are
 * written out here and not taken from the constants, so that a changed constant fails a test.
 */

const MOMENT = 1_767_225_600_000;
const GUARD_MS = 300;

/** An utterance whose times are given from the moment on. */
interface Said {
  /** When the first sign came. Left out: none ever did. */
  readonly sign?: number;
  /** Whether that sign was the report that the caller began to speak. Default: it was. */
  readonly start?: boolean;
  readonly words: number;
  readonly text?: string;
  /** When another final prompt last came. Left out: none did since the moment. */
  readonly earlierFinal?: number;
  readonly guardMs?: number;
}

function after(said: Said): boolean {
  const { sign, start = true, words, text = 'total', earlierFinal, guardMs = GUARD_MS } = said;
  const utterance: UtteranceAndMoment = {
    moment: MOMENT,
    guardMs,
    earlierFinalAt: earlierFinal === undefined ? null : MOMENT + earlierFinal,
    firstSign: sign === undefined ? null : { at: MOMENT + sign, reportsStart: start },
    wordsAt: MOMENT + words,
    words: text,
  };
  return certainlyBeganAfter(utterance);
}

describe('[T15] did an utterance certainly begin after a moment', () => {
  it('[T15] the four values, all provisional, are these', () => {
    expect(WINDOW_AT_LEAST_MS).toBe(300);
    expect(KNOWN_START_LEAD_MS).toBe(50);
    expect(UNKNOWN_START_BASE_MS).toBe(2_000);
    expect(UNKNOWN_START_PER_WORD_MS).toBe(600);
  });

  describe('[T15] with another final prompt since the moment', () => {
    it('[T15] one that came the window after it or later: yes, whatever the signs and the words', () => {
      for (const earlierFinal of [300, 301, 60_000]) {
        for (const said of [
          { words: earlierFinal },
          { words: earlierFinal + 1, text: 'one two three four five six' },
          { sign: earlierFinal, words: earlierFinal },
          { sign: earlierFinal, start: false, words: earlierFinal + 1_000 },
          { sign: 0, words: earlierFinal + 1_000 },
          { sign: 299, words: earlierFinal + 5_000 },
        ]) {
          expect(after({ ...said, earlierFinal }), JSON.stringify({ ...said, earlierFinal })).toBe(
            true,
          );
        }
      }
    });

    it('[T15] one that came inside the window decides nothing: the next words are judged as if it had not come', () => {
      for (const earlierFinal of [0, 1, 299]) {
        for (const [said, yes] of [
          [{ words: 299 }, false],
          [{ words: 300, text: 'one two three four five six' }, false],
          [{ sign: 0, words: 300 }, false],
          [{ sign: 1, words: 1_000 }, false],
          [{ sign: 299, words: 5_000 }, false],
          [{ sign: 300, words: 350 }, true],
          [{ words: 2_599 }, false],
          [{ words: 2_600 }, true],
        ] as const) {
          expect(after({ ...said, earlierFinal }), JSON.stringify({ ...said, earlierFinal })).toBe(
            yes,
          );
          expect(after(said), JSON.stringify(said)).toBe(yes);
        }
      }
    });
  });

  it('[T15] with a sign before the moment, or with it: no, whatever sign it was and however late the words come', () => {
    for (const start of [true, false]) {
      for (const sign of [-60_000, -1, 0]) {
        for (const words of [Math.max(sign, 0), 2_600, 3_600_000]) {
          expect(after({ sign, start, words }), `${String(sign)} and ${String(words)}`).toBe(false);
        }
      }
    }
  });

  describe('[T15] a first sign that shows the start: the report of it, 50 ms before the words or more', () => {
    it('[T15] yes from the guard window after the moment on, and no 1 ms before that', () => {
      expect(after({ sign: 299, words: 349 })).toBe(false);
      expect(after({ sign: 300, words: 350 })).toBe(true);
      expect(after({ sign: 1, words: 1_000 })).toBe(false);
      expect(after({ sign: 301, words: 1_000 })).toBe(true);
    });

    it('[T15] a sign inside the guard window stays a no, however late the words come', () => {
      expect(after({ sign: 299, words: 3_600_000 })).toBe(false);
    });

    it('[T15] how many words there are does not matter', () => {
      const text = 'a very long sentence '.repeat(20);
      expect(after({ sign: 300, words: 350, text })).toBe(true);
    });

    it('[T15] the guard window is the one that is handed in, when it is longer than 300 ms', () => {
      expect(after({ sign: 999, words: 5_000, guardMs: 1_000 })).toBe(false);
      expect(after({ sign: 1_000, words: 5_000, guardMs: 1_000 })).toBe(true);
      expect(after({ sign: 300, words: 5_000, guardMs: 301 })).toBe(false);
      expect(after({ words: 1_000, earlierFinal: 999, guardMs: 1_000 })).toBe(false);
      expect(after({ words: 1_000, earlierFinal: 1_000, guardMs: 1_000 })).toBe(true);
    });

    it('[T15] a shorter one that is handed in is not used: the window is 300 ms then', () => {
      for (const guardMs of [299, 1, 0, -1_000]) {
        expect(after({ sign: 1, words: 51, guardMs }), String(guardMs)).toBe(false);
        expect(after({ sign: 299, words: 5_000, guardMs }), String(guardMs)).toBe(false);
        expect(after({ sign: 300, words: 350, guardMs }), String(guardMs)).toBe(true);
        expect(after({ words: 300, earlierFinal: 299, guardMs }), String(guardMs)).toBe(false);
        expect(after({ words: 300, earlierFinal: 300, guardMs }), String(guardMs)).toBe(true);
      }
    });
  });

  it('[T15] with a first sign of any kind inside a long guard window: no, also when it comes together with words that are late enough', () => {
    for (const start of [true, false]) {
      const said = { start, words: 3_010, guardMs: 3_000 };
      expect(after({ ...said, sign: 2_999 }), String(start)).toBe(false);
      expect(after({ ...said, sign: 3_000 }), String(start)).toBe(true);
    }
  });

  describe('[T15] a first sign that is no report of a start', () => {
    it('[T15] shows none, however long after the window and before the words it came: judged as with no sign', () => {
      for (const sign of [300, 301, 1_000, 2_549]) {
        expect(after({ sign, start: false, words: 2_599 }), String(sign)).toBe(false);
        expect(after({ sign, start: false, words: 2_600 }), String(sign)).toBe(true);
      }
      expect(after({ sign: 300, start: false, words: 350 }), 'an early one, and quick words').toBe(
        false,
      );
    });

    it('[T15] inside the guard window it stays a no, however late the words come', () => {
      for (const sign of [1, 299]) {
        expect(after({ sign, start: false, words: 2_600 }), String(sign)).toBe(false);
        expect(after({ sign, start: false, words: 3_600_000 }), String(sign)).toBe(false);
      }
    });
  });

  it('[T15] a first sign 49 ms before the words shows no start: judged as with no sign, where one 50 ms before is judged by its own time', () => {
    expect(after({ sign: 1_000, words: 1_050 }), '50 ms').toBe(true);
    expect(after({ sign: 1_001, words: 1_050 }), '49 ms').toBe(false);
    expect(after({ sign: 1_050, words: 1_050 }), 'together').toBe(false);
    // Late enough for one word, the same sign no longer matters.
    expect(after({ sign: 2_551, words: 2_600 }), '49 ms, and late enough').toBe(true);
    expect(after({ sign: 2_550, words: 2_599 }), '49 ms, and 1 ms too soon').toBe(false);
  });

  it.each([
    ['no words', '', 2_000],
    ['marks alone', ' ... ', 2_000],
    ['one word', 'total', 2_600],
    ['two words', 'My total?', 3_200],
    ['six words', 'how many coffees do I have', 5_600],
    ['six digits in one run', '482156', 5_600],
    ['six digits apart', '4 8 2 1 5 6', 5_600],
    ['digits among words', 'make it 12 packets', 5_000],
  ])(
    '[T15] no sign, %s: yes from its limit after the moment on, and no 1 ms before that',
    (_name, text, limit) => {
      expect(after({ words: limit - 1, text }), '1 ms before').toBe(false);
      expect(after({ words: limit, text }), 'at the limit').toBe(true);
      expect(after({ words: 0, text }), 'at the moment').toBe(false);
    },
  );

  it('[T15] a time that is no number gives no', () => {
    expect(after({ words: Number.NaN })).toBe(false);
    expect(after({ sign: Number.NaN, words: 1_000 })).toBe(false);
    expect(after({ sign: 1_000, words: 5_000, guardMs: Number.NaN })).toBe(false);
    expect(after({ words: 1_000, earlierFinal: Number.NaN })).toBe(false);
  });
});

describe('[T15] how many words a transcript has when it is spoken', () => {
  it.each([
    ['', 0],
    ['  \n ', 0],
    ['Yes.', 1],
    ["I'm finished", 2],
    ['I’m finished', 2],
    ['What is my total?', 4],
    ['Remove it, please; now!', 4],
    ['482156', 6],
    ['482 156', 6],
    ['१२३', 3],
    ['कॉफ़ी कितनी', 2],
  ])('[T15] %j has %i', (transcript, count) => {
    expect(countSpokenWords(transcript)).toBe(count);
  });

  it.each([
    ['a mark between digits, which may be spoken', '2.5', 3],
    ['a number with its separators', '1,140', 5],
    ['a currency sign', '₹500', 4],
    ['a percent sign', '5%', 2],
    ['signs read out as words', 'tea & bread', 3],
    ['words joined by a hyphen', 'twenty-five', 2],
    ['a number joined to its unit', '200g', 4],
    ['letters that may be spelt out', 'MRP', 3],
  ])('[T15] in doubt it counts more: %s', (_name, transcript, count) => {
    expect(countSpokenWords(transcript)).toBe(count);
  });
});
