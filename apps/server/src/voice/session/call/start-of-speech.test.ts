import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  KNOWN_START_LEAD_MS,
  UNKNOWN_START_BASE_MS,
  UNKNOWN_START_PER_WORD_MS,
  WINDOW_AT_LEAST_MS,
  certainlyBeganAfter,
  startOfSpeech,
  type UtteranceAndMoment,
} from './certainly-after.js';
import { createOpenSpeech } from './open-speech.js';

/*
 * What is said of when a spoken answer began, for the consent gate (docs/FEATURES.md, sections 6.5 and
 * 6.8; docs/TEST_PLAN.md, T06): after the moment, too early, or not known. Only the first lets a yes
 * count. The times of the rule are taken from the rule, since they are provisional; its boundaries as
 * numbers have their own tests in certainly-after.test.ts.
 */

const MOMENT = 1_000_000;
const WORDS = 'yes please';
/** How long after a moment these words are certain to be new when it is not known how they began. */
const CERTAIN_MS = UNKNOWN_START_BASE_MS + 2 * UNKNOWN_START_PER_WORD_MS;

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

describe('[T06] when a spoken answer began, against a moment', () => {
  it('[T06] after it: a start that was reported once the window was over, and long enough before the words', () => {
    const sign = WINDOW_AT_LEAST_MS;
    expect(startOfSpeech(said({ sign, words: sign + KNOWN_START_LEAD_MS }))).toBe('after');
    expect(startOfSpeech(said({ sign, words: sign + 60_000 }))).toBe('after');
  });

  it('[T06] too early: any sign of it before the moment or inside the window, however late the words come', () => {
    for (const sign of [-5_000, -1, 0, WINDOW_AT_LEAST_MS - 1]) {
      for (const reportsStart of [true, false]) {
        for (const words of [WINDOW_AT_LEAST_MS, CERTAIN_MS, 60_000]) {
          expect(startOfSpeech(said({ sign, reportsStart, words }))).toBe('early');
        }
      }
    }
  });

  it('[T06] not known: no sign, one of another kind, or one together with the words, unless the words come so late that they must be new', () => {
    const together = CERTAIN_MS - KNOWN_START_LEAD_MS;
    const open: readonly { readonly sign?: number; readonly reportsStart?: boolean }[] = [
      {},
      { sign: WINDOW_AT_LEAST_MS, reportsStart: false },
      { sign: together + 1, reportsStart: true },
    ];
    for (const signs of open) {
      expect(startOfSpeech(said({ ...signs, words: CERTAIN_MS - 1 }))).toBe('unknown');
      expect(startOfSpeech(said({ ...signs, words: CERTAIN_MS }))).toBe('after');
    }
  });

  it('[T06] after another final prompt that came once the window was over, the next words are new', () => {
    const words = WINDOW_AT_LEAST_MS + 1;
    expect(startOfSpeech(said({ words, earlierFinal: WINDOW_AT_LEAST_MS }))).toBe('after');
    expect(startOfSpeech(said({ words, earlierFinal: WINDOW_AT_LEAST_MS - 1 }))).toBe('unknown');
  });

  it('[T06] the shorter and the longer question are one rule: certain is the same as after, for every mix of times', () => {
    const times = [-1_000, 0, WINDOW_AT_LEAST_MS - 1, WINDOW_AT_LEAST_MS, 1_000, CERTAIN_MS];
    const answers = new Set<string>();
    for (const sign of [undefined, ...times]) {
      for (const reportsStart of [true, false]) {
        for (const earlierFinal of [undefined, ...times]) {
          for (const words of [0, KNOWN_START_LEAD_MS, WINDOW_AT_LEAST_MS, 1_000, CERTAIN_MS]) {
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
    const utterance = said({ sign: 1_000, words: 2_000 });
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
    clock.advanceBy(KNOWN_START_LEAD_MS);
    const ended = open.ended(WORDS);
    expect(ended.began(MOMENT)).toBe('after');
    expect(ended.began(MOMENT + 1)).toBe('early');
    expect(ended.begunBefore, 'inside the guard window that was handed in').toBe(true);
  });

  it('[T06] every moment gets its own answer from the same signs, however often and however late it is asked', () => {
    const { clock, open } = signs();
    clock.advanceBy(5_000);
    open.sign(true);
    clock.advanceBy(800);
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
    clock.advanceBy(500);
    expect(open.ended(WORDS).began(MOMENT + 1), 'an earlier sign of it').toBe('early');
    clock.advanceBy(100);
    // No sign of the next one: the final prompt before it came after the moment and its window.
    expect(open.ended(WORDS).began(MOMENT + 1)).toBe('after');
    expect(open.ended(WORDS).began(clock.now()), 'nothing is known of it').toBe('unknown');
  });

  it('[T06] with no sign at all it is not known, unless the words come late enough', () => {
    const { clock, open } = signs();
    clock.advanceBy(CERTAIN_MS);
    const ended = open.ended(WORDS);
    expect(ended.began(MOMENT)).toBe('after');
    expect(ended.began(MOMENT + 1)).toBe('unknown');
    expect(ended.begunBefore, 'nothing was marked').toBe(false);
  });
});
