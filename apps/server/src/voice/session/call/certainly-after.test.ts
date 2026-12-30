import { describe, expect, it } from 'vitest';

import {
  KNOWN_START_LEAD_MS,
  SPEECH_PER_WORD_MS,
  WINDOW_AT_LEAST_MS,
  WORDS_HANDED_OVER_MS,
  certainlyBeganAfter,
  countSpokenWords,
  startOfSpeech,
  type UtteranceAndMoment,
} from './certainly-after.js';

/*
 * Whether an utterance certainly began after a moment of the call (docs/FEATURES.md, section 8
 * "Before pairing"; docs/TEST_PLAN.md, T15), at the boundary of each part of the rule. The times are
 * written out here and not taken from the constants, so that a changed constant fails a test.
 */

const MOMENT = 1_767_225_600_000;
const GUARD_MS = 300;
/** Times at which words can come without that alone showing anything, the last an hour on. */
const LATE = [2_000, 2_520, 2_600, 3_120, 5_600, 60_000, 3_600_000];

/** An utterance whose times are given from the moment on. */
interface Said {
  /** When the first sign came. Left out: none ever did. */
  readonly sign?: number;
  /** Whether that sign was a report that the caller began to speak. Default: it was. */
  readonly start?: boolean;
  readonly words: number;
  /** One word unless it is given: such words can be used from 3,120 ms after the moment on. */
  readonly text?: string;
  /** When another final prompt last came. Left out: none ever did. */
  readonly earlierFinal?: number;
  readonly guardMs?: number;
}

function utterance(said: Said): UtteranceAndMoment {
  const { sign, start = true, words, text = 'total', earlierFinal, guardMs = GUARD_MS } = said;
  return {
    moment: MOMENT,
    guardMs,
    earlierFinalAt: earlierFinal === undefined ? null : MOMENT + earlierFinal,
    firstSign: sign === undefined ? null : { at: MOMENT + sign, reportsStart: start },
    wordsAt: MOMENT + words,
    words: text,
  };
}

const after = (said: Said): boolean => certainlyBeganAfter(utterance(said));

describe('[T15] did an utterance certainly begin after a moment', () => {
  it('[T15] the four values, all provisional, are these', () => {
    expect(WINDOW_AT_LEAST_MS).toBe(300);
    expect(KNOWN_START_LEAD_MS).toBe(50);
    expect(WORDS_HANDED_OVER_MS).toBe(2_520);
    expect(SPEECH_PER_WORD_MS).toBe(600);
  });

  describe('[T15] with another final prompt since the moment', () => {
    it('[T15] one that came 2,520 ms after it or later: yes, whatever the signs and the words', () => {
      for (const earlierFinal of [2_520, 2_521, 60_000]) {
        for (const said of [
          { words: earlierFinal },
          { words: earlierFinal + 1, text: 'one two three four five six' },
          { sign: earlierFinal, words: earlierFinal },
          { sign: earlierFinal, start: false, words: earlierFinal + 1_000 },
          { sign: earlierFinal + 1, words: earlierFinal + 1_000 },
          { sign: 0, words: earlierFinal + 1_000 },
          { sign: 299, words: earlierFinal + 5_000 },
        ]) {
          expect(after({ ...said, earlierFinal }), JSON.stringify({ ...said, earlierFinal })).toBe(
            true,
          );
        }
      }
    });

    it('[T15] one that came sooner makes nothing new: the next words are judged by their own signs', () => {
      for (const earlierFinal of [0, 1, 299, 300, 301, 1_999, 2_000, 2_519]) {
        for (const said of [
          { words: earlierFinal },
          { words: earlierFinal + 1, text: 'one two three four five six' },
          { words: earlierFinal + 3_600_000 },
          { sign: 0, words: earlierFinal + 1_000 },
          { sign: 299, words: earlierFinal + 5_000 },
          { sign: earlierFinal + 5_000, start: false, words: earlierFinal + 6_000 },
        ]) {
          expect(after({ ...said, earlierFinal }), JSON.stringify({ ...said, earlierFinal })).toBe(
            false,
          );
          expect(after(said), JSON.stringify(said)).toBe(false);
        }
        const known = { sign: earlierFinal + 2_520, words: earlierFinal + 3_120 };
        expect(after({ ...known, earlierFinal }), String(earlierFinal)).toBe(true);
        expect(after(known), String(earlierFinal)).toBe(true);
      }
    });
  });

  describe('[T15] a report of a start that comes soon after another final prompt', () => {
    it('[T15] shows nothing 2,519 ms after it, and shows the start 2,520 ms after it, wherever the moment lies', () => {
      for (const earlierFinal of [-2_220, -2_000, -1_000, -200, -1, 0, 1, 299, 300, 1_500, 2_519]) {
        const at = (gap: number): Said => ({
          earlierFinal,
          sign: earlierFinal + gap,
          words: 60_000,
        });
        expect(startOfSpeech(utterance(at(2_519))), String(earlierFinal)).toBe(
          earlierFinal === -2_220 ? 'early' : 'unknown',
        );
        expect(startOfSpeech(utterance(at(2_520))), String(earlierFinal)).toBe('after');
      }
    });

    it('[T15] however late the words come after such a report, it shows nothing', () => {
      for (const words of LATE) {
        expect(after({ earlierFinal: 0, sign: 300, words }), String(words)).toBe(false);
      }
    });

    it('[T15] one so long before the moment that the report cannot be soon after it changes nothing', () => {
      for (const earlierFinal of [-3_600_000, -60_000, -2_221, -2_220]) {
        expect(after({ earlierFinal, sign: 300, words: 3_120 }), String(earlierFinal)).toBe(true);
      }
      expect(after({ earlierFinal: -2_219, sign: 300, words: 3_120 })).toBe(false);
    });
  });

  it('[T15] with a sign before the moment, or with it: no, whatever sign it was and however late the words come', () => {
    for (const start of [true, false]) {
      for (const sign of [-60_000, -1, 0]) {
        for (const words of [Math.max(sign, 0), 3_120, 3_600_000]) {
          expect(after({ sign, start, words }), `${String(sign)} and ${String(words)}`).toBe(false);
        }
      }
    }
  });

  describe('[T15] a first sign that shows the start: a report of it, 50 ms before the words or more, with words that come late enough', () => {
    it('[T15] yes from the guard window after the moment on, and no 1 ms before that', () => {
      for (const words of [3_120, 3_600_000]) {
        expect(after({ sign: 1, words }), String(words)).toBe(false);
        expect(after({ sign: 299, words }), String(words)).toBe(false);
        expect(after({ sign: 300, words }), String(words)).toBe(true);
        expect(after({ sign: 301, words }), String(words)).toBe(true);
      }
    });

    it('[T15] a sign inside the guard window stays a no, however late the words come', () => {
      expect(after({ sign: 299, words: 3_600_000 })).toBe(false);
    });

    it.each([
      ['no words', '', 2_520],
      ['marks alone', ' ... ', 2_520],
      ['one word', 'yes', 3_120],
      ['one word with its marks', 'Yes.', 3_120],
      ['two words', 'My total?', 3_720],
      ['three words', 'yes, send it', 4_320],
      ['six words', 'how many coffees do I have', 6_120],
      ['six digits in one run', '482156', 9_720],
      ['six digits apart', '4 8 2 1 5 6', 9_720],
      ['digits among words', 'make it 12 packets', 6_720],
      ['a number that takes five words', 'It is 121', 7_320],
    ])(
      '[T15] %s: yes when they come 2,520 ms after the moment and 600 ms for each word, a digit counted as two, and not known 1 ms before that',
      (_name, text, limit) => {
        for (const sign of [300, 1_000, limit - 51]) {
          expect(startOfSpeech(utterance({ sign, words: limit - 1, text })), '1 ms before').toBe(
            'unknown',
          );
          expect(startOfSpeech(utterance({ sign, words: limit, text })), 'at the limit').toBe(
            'after',
          );
        }
        expect(after({ sign: 300, words: 3_600_000, text }), 'an hour later').toBe(true);
      },
    );

    it('[T15] the limit is counted from the moment, and not from the start that was reported', () => {
      expect(after({ sign: 3_070, words: 3_120 })).toBe(true);
      expect(after({ sign: 300, words: 3_119 })).toBe(false);
    });

    it('[T15] the guard window is the one that is handed in, when it is longer than 300 ms', () => {
      expect(after({ sign: 999, words: 5_000, guardMs: 1_000 })).toBe(false);
      expect(after({ sign: 1_000, words: 5_000, guardMs: 1_000 })).toBe(true);
      expect(after({ sign: 300, words: 5_000, guardMs: 301 })).toBe(false);
      // Another final prompt needs 2,520 ms, or the guard window when that is longer.
      expect(after({ words: 2_520, earlierFinal: 1_000, guardMs: 1_000 })).toBe(false);
      expect(after({ words: 2_520, earlierFinal: 2_520, guardMs: 1_000 })).toBe(true);
      expect(after({ words: 3_000, earlierFinal: 2_999, guardMs: 3_000 })).toBe(false);
      expect(after({ words: 3_000, earlierFinal: 3_000, guardMs: 3_000 })).toBe(true);
    });

    it('[T15] a shorter one that is handed in is not used: the window is 300 ms then', () => {
      for (const guardMs of [299, 1, 0, -1_000]) {
        expect(after({ sign: 1, words: 3_120, guardMs }), String(guardMs)).toBe(false);
        expect(after({ sign: 299, words: 5_000, guardMs }), String(guardMs)).toBe(false);
        expect(after({ sign: 300, words: 3_120, guardMs }), String(guardMs)).toBe(true);
        expect(after({ words: 2_520, earlierFinal: 2_519, guardMs }), String(guardMs)).toBe(false);
        expect(after({ words: 2_520, earlierFinal: 2_520, guardMs }), String(guardMs)).toBe(true);
      }
    });
  });

  it('[T15] with a first sign of any kind inside a long guard window: no; together with the words after it: no either, since it shows no start', () => {
    for (const start of [true, false]) {
      const said = { start, words: 3_130, guardMs: 3_120 };
      expect(startOfSpeech(utterance({ ...said, sign: 3_119 })), String(start)).toBe('early');
      expect(startOfSpeech(utterance({ ...said, sign: 3_120 })), String(start)).toBe('unknown');
    }
  });

  describe('[T15] a first sign that is no report of a start', () => {
    it('[T15] shows none, however long after the window and before the words it came', () => {
      for (const sign of [300, 301, 1_000, 2_549]) {
        for (const words of [2_599, 2_600, 3_120, 60_000, 3_600_000]) {
          expect(
            startOfSpeech(utterance({ sign, start: false, words })),
            `${String(sign)} and ${String(words)}`,
          ).toBe('unknown');
        }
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

  it('[T15] a first sign 49 ms before the words shows no start, however late both come, where one 50 ms before is judged by its own time', () => {
    for (const words of [3_120, 5_600, 60_000, 3_600_000]) {
      expect(after({ sign: words - 50, words }), `50 ms before ${String(words)}`).toBe(true);
      expect(after({ sign: words - 49, words }), `49 ms before ${String(words)}`).toBe(false);
      expect(after({ sign: words, words }), `together at ${String(words)}`).toBe(false);
    }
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
  ])('[T15] no sign, %s: never known, however late they come', (_name, text, ms) => {
    for (const words of [0, ms - 1, ms, ms + 500, 60_000, 3_600_000]) {
      expect(startOfSpeech(utterance({ words, text })), String(words)).toBe('unknown');
    }
  });

  it('[T15] a time that is no number gives no', () => {
    expect(after({ words: Number.NaN })).toBe(false);
    expect(after({ sign: Number.NaN, words: 5_000 })).toBe(false);
    expect(after({ sign: 1_000, words: Number.NaN })).toBe(false);
    expect(after({ sign: 1_000, words: 5_000, guardMs: Number.NaN })).toBe(false);
    expect(after({ words: 5_000, earlierFinal: Number.NaN })).toBe(false);
    expect(after({ sign: 1_000, words: 5_000, earlierFinal: Number.NaN })).toBe(false);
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
    ['7', 2],
    ['482156', 12],
    ['482 156', 12],
    ['It is 121', 8],
    ['१२३', 6],
    ['कॉफ़ी कितनी', 2],
  ])('[T15] %j has %i', (transcript, count) => {
    expect(countSpokenWords(transcript)).toBe(count);
  });

  it.each([
    ['a mark between digits, which may be spoken', '2.5', 5],
    ['a number with its separators', '1,140', 9],
    ['a currency sign', '₹500', 7],
    ['a percent sign', '5%', 3],
    ['signs read out as words', 'tea & bread', 3],
    ['words joined by a hyphen', 'twenty-five', 2],
    ['a number joined to its unit', '200g', 7],
    ['capitals, which may be spelt out', 'MRP', 3],
  ])('[T15] what can be spoken in more words than it shows counts as more: %s', (...given) => {
    const [, transcript, count] = given;
    expect(countSpokenWords(transcript)).toBe(count);
  });

  it.each([
    ['small letters that are spelt out', 'upi', 'u p i'],
    ['small and capital letters mixed', 'PhD', 'p h d'],
    ['a short form', 'etc.', 'et cetera'],
  ])('[T15] what it does not see: %s count as one word', (_name, written, spoken) => {
    expect(countSpokenWords(written)).toBe(1);
    expect(spoken.split(' ').length).toBeGreaterThan(1);
  });

  describe('[T15] a number, in the usual ways to say it, takes no more words than it counts for', () => {
    /** The words of a number below 1,000: "one hundred and twenty one". */
    function hundreds(value: number): string[] {
      const rest = value % 100;
      const tens = rest === 0 ? [] : rest > 20 && rest % 10 !== 0 ? ['tens', 'unit'] : ['number'];
      if (value < 100) return tens;
      return ['digit', 'hundred', ...(rest === 0 ? [] : ['and', ...tens])];
    }
    /** The words of a whole number, by the sizes at which it is cut, the largest first. */
    function spoken(value: number, sizes: readonly number[]): string[] {
      if (value === 0) return ['zero'];
      const words: string[] = [];
      let rest = value;
      for (const size of sizes) {
        const part = Math.floor(rest / size);
        rest %= size;
        if (part > 0) words.push(...(part >= 1_000 ? spoken(part, sizes) : hundreds(part)), 'size');
      }
      if (words.length > 0 && rest > 0 && rest < 100) words.push('and');
      return [...words, ...hundreds(rest)];
    }
    const MILLIONS = [1_000_000_000, 1_000_000, 1_000];
    const LAKHS = [10_000_000, 100_000, 1_000];

    /**
     * Every number below 10,000, and longer ones of up to 12 digits. In a number only three kinds of
     * digit differ by the words they take: none, a one, which makes a teen, and any other.
     */
    function* numbers(): Generator<number> {
      for (let value = 0; value < 10_000; value += 1) yield value;
      for (let length = 5; length <= 9; length += 1) {
        for (let code = 3 ** (length - 1); code < 3 ** length; code += 1) {
          yield Number(code.toString(3));
        }
      }
      for (let length = 10; length <= 12; length += 1) {
        for (let code = 0; code < 2 ** length; code += 1) {
          yield Number(code.toString(2).padStart(length, '0').replaceAll('0', '2'));
        }
      }
    }

    it.each([
      ['with millions', MILLIONS],
      ['with lakhs and crores', LAKHS],
    ])(
      '[T15] a whole number %s, the "and" in it counted, and a minus before it',
      (_name, sizes) => {
        let longest = 0;
        for (const value of numbers()) {
          const words = spoken(value, sizes).length;
          longest = Math.max(longest, words);
          for (const [written, takes] of [
            [String(value), words],
            [`-${String(value)}`, words + 1],
          ] as const) {
            const counted = countSpokenWords(written);
            if (takes > counted) {
              expect.fail(`${written} takes ${String(takes)}, counted ${String(counted)}`);
            }
          }
        }
        expect(spoken(121, sizes)).toHaveLength(5);
        expect(longest, 'long numbers were among them').toBeGreaterThanOrEqual(20);
      },
    );

    it('[T15] decimals, an amount with paise, a time and a date', () => {
      for (const [written, inWords] of [
        ['121.21', 'one hundred and twenty one point two one'],
        ['2.5', 'two and a half'],
        ['1½', 'one and a half'],
        ['₹121.21', 'one hundred and twenty one rupees and twenty one paise'],
        ['₹1.05', 'one rupee and five paise'],
        ['121%', 'one hundred and twenty one per cent'],
        ['121st', 'one hundred and twenty first'],
        ['3:45', 'a quarter to four'],
        ['3:05', 'five minutes past three'],
        ['1/12/2026', 'the first of december two thousand and twenty six'],
        ['1/2', 'one divided by two'],
        ['+91', 'plus ninety one'],
      ] as const) {
        expect(countSpokenWords(written), written).toBeGreaterThanOrEqual(
          inWords.split(' ').length,
        );
      }
    });
  });
});
