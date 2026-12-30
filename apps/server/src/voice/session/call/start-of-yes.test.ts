import { describe, expect, it } from 'vitest';

import { startOfYes, type EndedUtterance } from './certainly-after.js';

/*
 * When a yes began, held against the moment that it must have begun after (docs/FEATURES.md, section
 * 6.5; docs/TEST_PLAN.md, T06): its words must come so late that those of a yes begun before the moment
 * would have arrived by then. The times are written here as numbers, so that a change of the rule shows.
 */

const MOMENT = 1_000_000;

/** A yes of one to four words, and how long after the moment its words must come. */
const YESES = [
  ['yes', 3_120],
  ['yes please', 3_720],
  ['Yes, send it.', 4_320],
  ['yes please send it', 4_920],
] as const;

/** Every sign that can come first, by its time from the moment on; undefined for none. */
interface Given {
  readonly sign?: number | undefined;
  readonly reportsStart?: boolean;
  readonly earlierFinal?: number | undefined;
}

/** An utterance whose times are given from the moment on. */
const said = (
  words: string,
  wordsAt: number,
  { sign, reportsStart = true, earlierFinal }: Given = {},
): EndedUtterance => ({
  earlierFinalAt: earlierFinal === undefined ? null : MOMENT + earlierFinal,
  firstSign: sign === undefined ? null : { at: MOMENT + sign, reportsStart },
  wordsAt: MOMENT + wordsAt,
  words,
});
const start = (...given: Parameters<typeof said>) => startOfYes(said(...given), MOMENT);

describe('[T06] a yes is taken as begun after the moment by when its words come', () => {
  it.each(YESES)(
    '[T06] "%s" counts from %i ms after it, and not 1 ms sooner, whether nothing was reported, a start, another sign, or a sign with the words',
    (words, limit) => {
      for (const wordsAt of [limit - 1, limit]) {
        const expected = wordsAt === limit ? 'after' : 'unknown';
        expect(start(words, wordsAt), 'no sign').toBe(expected);
        for (const reportsStart of [true, false]) {
          for (const sign of [300, 1_000, wordsAt - 50, wordsAt - 49, wordsAt - 1, wordsAt]) {
            expect(
              start(words, wordsAt, { sign, reportsStart }),
              `${String(sign)}, ${String(reportsStart)}`,
            ).toBe(expected);
          }
        }
      }
    },
  );

  it('[T06] and however much later they come', () => {
    for (const [words, limit] of YESES) {
      for (const more of [1, 1_000, 60_000, 3_600_000]) {
        expect(start(words, limit + more), words).toBe('after');
        expect(start(words, limit + more, { sign: 300 }), words).toBe('after');
      }
    }
  });

  it('[T06] words that come before the moment, or with it, are not after it', () => {
    for (const wordsAt of [-5_000, -1, 0, 1]) expect(start('yes', wordsAt)).toBe('unknown');
  });
});

describe('[T06] any first sign before the moment, with it or less than 300 ms after it is against a yes', () => {
  it('[T06] whatever sign it was, however late the words come, and whatever other final prompt there was', () => {
    for (const [words, limit] of YESES) {
      for (const reportsStart of [true, false]) {
        for (const earlierFinal of [undefined, -10_000, -1, 299, 2_520, limit - 1]) {
          for (const wordsAt of [limit - 1, limit, 60_000]) {
            for (const sign of [-5_000, -1, 0, 1, 299]) {
              const given = { sign, reportsStart, earlierFinal };
              expect(start(words, wordsAt, given), JSON.stringify(given)).toBe('early');
            }
          }
        }
        expect(start(words, limit, { sign: 300, reportsStart })).toBe('after');
      }
    }
  });
});

describe('[T06] another final prompt never speaks for a yes, and one shortly before it speaks against it', () => {
  it('[T06] it must have come 2,520 ms before the first sign, wherever the moment lies between them', () => {
    for (const sign of [300, 1_000, 2_519, 2_520, 5_000]) {
      for (const reportsStart of [true, false]) {
        for (const wordsAt of [Math.max(sign, 3_120), 60_000]) {
          const after = (gap: number) =>
            start('yes', wordsAt, { sign, reportsStart, earlierFinal: sign - gap });
          expect(after(2_520), String(sign)).toBe('after');
          for (const gap of [0, 1, 400, 2_519]) expect(after(gap), String(gap)).toBe('unknown');
        }
      }
    }
  });

  it('[T06] and 2,520 ms before the words when there was no sign', () => {
    for (const wordsAt of [3_120, 5_000, 60_000]) {
      const after = (gap: number) => start('yes', wordsAt, { earlierFinal: wordsAt - gap });
      expect(after(2_520), String(wordsAt)).toBe('after');
      for (const gap of [0, 1, 400, 2_519]) expect(after(gap), String(gap)).toBe('unknown');
    }
  });

  it('[T06] one that came long after the moment proves nothing for words that came too soon', () => {
    // "Yes" is over by then, and what follows it can only be new: the rule asks for its time all the same.
    expect(start('yes please send it', 4_919, { earlierFinal: 2_399 })).toBe('unknown');
    expect(start('yes please send it', 4_920, { earlierFinal: 2_400 })).toBe('after');
    for (const earlierFinal of [2_520, 3_000, 3_119]) {
      expect(start('yes', 3_119, { earlierFinal }), String(earlierFinal)).toBe('unknown');
    }
  });
});

describe('[T06] what cannot be judged is not known, or too early, and never after', () => {
  it('[T06] a time that is no number', () => {
    const none = Number.NaN;
    const good = said('yes', 10_000, { sign: 5_000, earlierFinal: 1_000 });
    expect(startOfYes(good, MOMENT)).toBe('after');
    expect(startOfYes(good, none)).not.toBe('after');
    expect(startOfYes({ ...good, firstSign: null }, none)).toBe('unknown');
    expect(startOfYes({ ...good, wordsAt: none }, MOMENT)).toBe('unknown');
    expect(startOfYes({ ...good, earlierFinalAt: none }, MOMENT)).toBe('unknown');
    expect(startOfYes({ ...good, firstSign: { at: none, reportsStart: true } }, MOMENT)).not.toBe(
      'after',
    );
  });
});

describe('[T06] a yes begun before the moment, on a platform that takes at most 2,520 ms and 600 ms for each word', () => {
  it('[T06] is never taken as begun after it, whatever was reported of it, of a sound after it and of other words', () => {
    let judged = 0;
    let after = 0;
    for (const [words, limit] of YESES) {
      const signs = [undefined, -2_000, -1, 0, 299, 300, 700, 1_500, 2_520, limit - 50, limit - 1];
      const others = [undefined, -9_000, -2_521, -2_520, -1, 0, 1, 599, 600, 1_500, 2_520, 3_100];
      for (const beganAt of [-limit, -2_000, -300, -50, -1]) {
        for (const tookMs of [1, 300, 1_000, 2_020, 2_519, 2_520, limit - 1, limit]) {
          const wordsAt = beganAt + tookMs;
          for (const sign of signs) {
            for (const earlierFinal of others) {
              for (const reportsStart of [true, false]) {
                if ((sign ?? wordsAt) > wordsAt || (earlierFinal ?? wordsAt) > wordsAt) continue;
                judged += 1;
                const given = { sign, reportsStart, earlierFinal };
                const name = `${words}, ${String(beganAt)}, ${String(wordsAt)}`;
                expect(start(words, wordsAt, given), `${name}, ${JSON.stringify(given)}`).not.toBe(
                  'after',
                );
                // The same reports of a yes whose words come later than that, which was begun after it.
                if (start(words, wordsAt + limit, given) === 'after') after += 1;
              }
            }
          }
        }
      }
    }
    expect(judged).toBeGreaterThan(5_000);
    expect(after, 'and the same reports do let a later one count').toBeGreaterThan(1_000);
  });
});
