import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { WORDS_AWAITED_MS, createWordlessSound, type WordlessSound } from './wordless-sound.js';

/*
 * A sound of the caller that ended a question, and no words after it (docs/FEATURES.md, F04): when
 * the caller is asked to say it again. What the caller hears on a call is tested in
 * `spoken-answer.test.ts`.
 */

interface Rig {
  readonly scheduler: FakeScheduler;
  readonly sound: WordlessSound;
  /** How often the caller would have been asked to say it again. */
  readonly asked: () => number;
}

function rig(): Rig {
  const scheduler = createFakeScheduler(1_000_000);
  let asked = 0;
  const sound = createWordlessSound(scheduler, () => {
    asked += 1;
  });
  return { scheduler, sound, asked: () => asked };
}

describe('[F04] a sound that ended a question, with no words after it', () => {
  it('[F04] is told once, when no words have come for the whole wait', () => {
    const { scheduler, sound, asked } = rig();
    sound.questionEnded();
    scheduler.advanceBy(WORDS_AWAITED_MS - 1);
    expect(asked()).toBe(0);
    scheduler.advanceBy(1);
    expect(asked()).toBe(1);
    scheduler.advanceBy(WORDS_AWAITED_MS * 10);
    expect(asked(), 'and never again').toBe(1);
  });

  it('[F04] every further sign of the caller starts the wait again', () => {
    const { scheduler, sound, asked } = rig();
    sound.questionEnded();
    for (let sign = 0; sign < 4; sign += 1) {
      scheduler.advanceBy(WORDS_AWAITED_MS - 1);
      sound.sign();
    }
    scheduler.advanceBy(WORDS_AWAITED_MS - 1);
    expect(asked()).toBe(0);
    scheduler.advanceBy(1);
    expect(asked()).toBe(1);
  });

  it('[F04] words, a key, or anything that settles it: nothing is told', () => {
    const { scheduler, sound, asked } = rig();
    sound.questionEnded();
    scheduler.advanceBy(WORDS_AWAITED_MS - 1);
    sound.stop();
    scheduler.advanceBy(WORDS_AWAITED_MS * 10);
    expect(asked()).toBe(0);
  });

  it('[F04] a sign of the caller starts no wait of its own: no question was ended by it', () => {
    const { scheduler, sound, asked } = rig();
    sound.sign();
    scheduler.advanceBy(WORDS_AWAITED_MS * 10);
    expect(asked(), 'before any question').toBe(0);

    sound.questionEnded();
    sound.stop();
    sound.sign();
    scheduler.advanceBy(WORDS_AWAITED_MS * 10);
    expect(asked(), 'after the wait was over').toBe(0);

    sound.questionEnded();
    scheduler.advanceBy(WORDS_AWAITED_MS);
    sound.sign();
    scheduler.advanceBy(WORDS_AWAITED_MS * 10);
    expect(asked(), 'after the caller was asked').toBe(1);
  });

  it('[F03] whether words are still awaited: from the sound that ended a question until words come or the caller is asked', () => {
    const { scheduler, sound } = rig();
    expect(sound.waiting(), 'before any question').toBe(false);
    sound.sign();
    expect(sound.waiting(), 'a sign alone awaits nothing').toBe(false);
    sound.questionEnded();
    expect(sound.waiting()).toBe(true);
    scheduler.advanceBy(WORDS_AWAITED_MS - 1);
    sound.sign();
    scheduler.advanceBy(WORDS_AWAITED_MS - 1);
    expect(sound.waiting(), 'put off by a sign').toBe(true);
    scheduler.advanceBy(1);
    expect(sound.waiting(), 'the caller was asked').toBe(false);
    sound.questionEnded();
    sound.stop();
    expect(sound.waiting(), 'words came').toBe(false);
  });

  it('[F04] the next question that a sound ends is waited for anew', () => {
    const { scheduler, sound, asked } = rig();
    sound.questionEnded();
    scheduler.advanceBy(WORDS_AWAITED_MS);
    sound.questionEnded();
    scheduler.advanceBy(WORDS_AWAITED_MS);
    expect(asked()).toBe(2);
  });
});
