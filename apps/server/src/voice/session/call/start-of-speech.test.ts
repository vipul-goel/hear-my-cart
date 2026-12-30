import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  KNOWN_START_LEAD_MS,
  SPEECH_PER_WORD_MS,
  WINDOW_AT_LEAST_MS,
  WORDS_HANDED_OVER_MS,
  certainlyBeganAfter,
  startOfSpeech,
  type UtteranceAndMoment,
} from './certainly-after.js';
import { createOpenSpeech } from './open-speech.js';

/*
 * What is said of when an utterance began, held against a moment: after it, too early, or not known.
 * First by the rule for the first words after the link (docs/FEATURES.md, section 8 "Before pairing";
 * docs/TEST_PLAN.md, T15), which asks for a reported start. Then by the signs that the call keeps, for
 * the consent gate (section 6.5; T06): only a yes begun after the moment counts, and that goes by a
 * rule of its own, whose boundaries are tested in start-of-yes.test.ts. The times are taken from the
 * rules, since they are provisional; the boundaries of the first rule as numbers have their own tests
 * in certainly-after.test.ts.
 */

const MOMENT = 1_000_000;
const WORDS = 'yes please';
/** How long after a moment these words must come, by both rules. */
const ENOUGH_MS = WORDS_HANDED_OVER_MS + 2 * SPEECH_PER_WORD_MS;
/** Times long after a moment. By the first rule words that come then are no newer for that alone. */
const LATE = [WORDS_HANDED_OVER_MS, 3_200, ENOUGH_MS, 60_000, 3_600_000];

/** An utterance whose times are given from the moment on. */
const said = (given: {
  readonly sign?: number;
  readonly reportsStart?: boolean;
  readonly words: number;
  readonly earlierFinal?: number;
  readonly guardMs?: number;
}): UtteranceAndMoment => ({
  moment: MOMENT,
  guardMs: given.guardMs ?? 0,
  earlierFinalAt: given.earlierFinal === undefined ? null : MOMENT + given.earlierFinal,
  firstSign:
    given.sign === undefined
      ? null
      : { at: MOMENT + given.sign, reportsStart: given.reportsStart ?? true },
  wordsAt: MOMENT + given.words,
  words: WORDS,
});

describe('[T06] [T15] when an utterance began, against a moment, by the rule for the first words after the link', () => {
  it('[T06] after it: a start that was reported once the window was over, and long enough before the words, which came late enough', () => {
    expect(startOfSpeech(said({ sign: WINDOW_AT_LEAST_MS, words: ENOUGH_MS }))).toBe('after');
    expect(startOfSpeech(said({ sign: WINDOW_AT_LEAST_MS, words: 60_000 }))).toBe('after');
    const sign = ENOUGH_MS - KNOWN_START_LEAD_MS;
    expect(startOfSpeech(said({ sign, words: ENOUGH_MS }))).toBe('after');
  });

  it('[T06] not known, and not too early: a start that was reported in time, with words that came so soon that they can be older', () => {
    for (const sign of [WINDOW_AT_LEAST_MS, 1_000, WORDS_HANDED_OVER_MS]) {
      for (const words of [sign + KNOWN_START_LEAD_MS, ENOUGH_MS - 1]) {
        expect(startOfSpeech(said({ sign, words })), `${String(sign)}, ${String(words)}`).toBe(
          'unknown',
        );
      }
    }
  });

  it('[T06] too early: any sign of it before the moment or inside the window, however late the words come', () => {
    for (const sign of [-5_000, -1, 0, WINDOW_AT_LEAST_MS - 1]) {
      for (const reportsStart of [true, false]) {
        for (const words of [WINDOW_AT_LEAST_MS, ...LATE]) {
          expect(startOfSpeech(said({ sign, reportsStart, words }))).toBe('early');
        }
      }
    }
  });

  it('[T06] not known: no sign, one of another kind, or one together with the words, however late the words come', () => {
    for (const words of [WINDOW_AT_LEAST_MS + KNOWN_START_LEAD_MS, ...LATE]) {
      const together = words - KNOWN_START_LEAD_MS + 1;
      expect(startOfSpeech(said({ words })), String(words)).toBe('unknown');
      expect(
        startOfSpeech(said({ sign: WINDOW_AT_LEAST_MS, reportsStart: false, words })),
        String(words),
      ).toBe('unknown');
      expect(startOfSpeech(said({ sign: together, words })), String(words)).toBe('unknown');
      expect(startOfSpeech(said({ sign: words, words })), String(words)).toBe('unknown');
    }
  });

  it('[T06] not known: a start that was reported soon after another final prompt, which can have come before the moment or after it', () => {
    for (const earlierFinal of [-1_000, 0, WINDOW_AT_LEAST_MS, WORDS_HANDED_OVER_MS - 1]) {
      const sign = earlierFinal + WORDS_HANDED_OVER_MS;
      for (const words of [sign + ENOUGH_MS, sign + 60_000]) {
        expect(startOfSpeech(said({ earlierFinal, sign: sign - 1, words }))).toBe('unknown');
        expect(startOfSpeech(said({ earlierFinal, sign, words }))).toBe('after');
      }
    }
  });

  it('[T06] after another final prompt that came so late that its words were said after the moment, the next words are new', () => {
    const words = WORDS_HANDED_OVER_MS + 1;
    expect(startOfSpeech(said({ words, earlierFinal: WORDS_HANDED_OVER_MS }))).toBe('after');
    expect(startOfSpeech(said({ words, earlierFinal: WORDS_HANDED_OVER_MS - 1 }))).toBe('unknown');
    expect(startOfSpeech(said({ words, earlierFinal: WINDOW_AT_LEAST_MS }))).toBe('unknown');
  });

  it('[T06] the shorter and the longer question are one rule: certain is the same as after, for every mix of times', () => {
    const times = [
      -1_000,
      0,
      WINDOW_AT_LEAST_MS - 1,
      WINDOW_AT_LEAST_MS,
      1_000,
      WORDS_HANDED_OVER_MS,
      ENOUGH_MS,
    ];
    const answers = new Set<string>();
    for (const sign of [undefined, ...times]) {
      for (const reportsStart of [true, false]) {
        for (const earlierFinal of [undefined, ...times]) {
          for (const words of [0, KNOWN_START_LEAD_MS, WINDOW_AT_LEAST_MS, 1_000, ...LATE]) {
            for (const guardMs of [0, WINDOW_AT_LEAST_MS, 1_000]) {
              const utterance = said({ sign, reportsStart, words, earlierFinal, guardMs });
              const start = startOfSpeech(utterance);
              answers.add(start);
              expect(certainlyBeganAfter(utterance)).toBe(start === 'after');
            }
          }
        }
      }
    }
    expect([...answers].sort()).toEqual(['after', 'early', 'unknown']);
  });

  it('[T06] a time that is no number never gives after', () => {
    const utterance = said({ sign: 1_000, words: ENOUGH_MS });
    expect(startOfSpeech(utterance)).toBe('after');
    for (const wrong of [{ moment: Number.NaN }, { guardMs: Number.NaN }]) {
      expect(startOfSpeech({ ...utterance, ...wrong })).not.toBe('after');
    }
  });
});

describe('[T06] the signs of one answer, held against a moment that is named once it is over', () => {
  const GUARD_MS = 1_000;

  function signs() {
    const clock = createFakeScheduler(MOMENT);
    const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
    return { clock, open };
  }

  it('[T06] the moment is taken as it is, with only the rule’s own shortest window after it: the longer guard window is for the other question', () => {
    const { clock, open } = signs();
    open.startsAfresh();
    clock.advanceBy(WINDOW_AT_LEAST_MS);
    open.sign(true);
    clock.advanceBy(ENOUGH_MS - WINDOW_AT_LEAST_MS);
    const ended = open.ended(WORDS);
    expect(ended.began(MOMENT)).toBe('after');
    expect(ended.began(MOMENT + 1)).toBe('early');
    expect(ended.begunBefore, 'inside the guard window that was handed in').toBe(true);
  });

  it('[T06] every moment gets its own answer from the same signs, however often and however late it is asked', () => {
    const { clock, open } = signs();
    clock.advanceBy(5_000);
    open.sign(true);
    clock.advanceBy(ENOUGH_MS);
    const ended = open.ended(WORDS);
    // The next utterance has begun, and ended, by the time the first one is asked about.
    open.sign(false);
    clock.advanceBy(10_000);
    open.ended(WORDS);
    const began = MOMENT + 5_000;
    for (let asked = 0; asked < 2; asked += 1) {
      expect(ended.began(began - WINDOW_AT_LEAST_MS)).toBe('after');
      expect(ended.began(began - WINDOW_AT_LEAST_MS + 1)).toBe('early');
      expect(ended.began(began + 1), 'it began before').toBe('early');
    }
    expect(Object.isFrozen(ended)).toBe(true);
  });

  it('[T06] the first sign decides, and each answer starts with none of its own', () => {
    const { clock, open } = signs();
    open.sign(false);
    clock.advanceBy(2_000);
    open.sign(true);
    clock.advanceBy(501);
    expect(open.ended(WORDS).began(MOMENT + 1), 'an earlier sign of it').toBe('early');
    // No sign of the next one: it goes by the time of its words, and by the words before it.
    clock.advanceBy(ENOUGH_MS);
    const next = open.ended(WORDS);
    const early = clock.now() - ENOUGH_MS;
    expect(next.began(MOMENT + 1)).toBe('after');
    expect(next.began(early)).toBe('after');
    expect(next.began(early + 1), 'and 1 ms too soon after this one').toBe('unknown');
    clock.advanceBy(100);
    expect(open.ended(WORDS).began(MOMENT + 1), 'too soon after other words').toBe('unknown');
    expect(open.ended(WORDS).began(clock.now()), 'nothing is known of it').toBe('unknown');
  });

  it('[T06] with no sign at all the time of the words decides', () => {
    for (const words of LATE) {
      const { clock, open } = signs();
      clock.advanceBy(words);
      const ended = open.ended(WORDS);
      expect(ended.began(MOMENT), String(words)).toBe(words >= ENOUGH_MS ? 'after' : 'unknown');
      expect(ended.began(MOMENT + 1), String(words)).toBe(words > ENOUGH_MS ? 'after' : 'unknown');
      expect(ended.begunBefore, 'nothing was marked').toBe(false);
    }
  });
});
