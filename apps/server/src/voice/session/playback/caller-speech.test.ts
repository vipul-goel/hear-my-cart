import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { MAX_WORDS_DELAY_MS, MIN_CALLER_SPEECH_MS, createCallerSpeech } from './index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  piece,
  prompt,
  trackedCall,
  type Wire,
} from './test-support.js';

/*
 * When the caller began to speak, from the platform's events. A start given too late could not be
 * noticed by whoever uses it, so every form but the one seen on live calls gives none.
 */

/** Plays messages at times counted from the start, and returns the module and its clock. */
function caller(...steps: readonly (readonly [at: number, wire: Wire])[]) {
  const clock = createFakeScheduler(0);
  const speech = createCallerSpeech(clock);
  const hear = (...more: readonly (readonly [at: number, wire: Wire])[]): void => {
    for (const [at, wire] of more) {
      clock.advanceBy(at - clock.now());
      speech.observe(inbound(wire));
    }
  };
  hear(...steps);
  return { speech, hear };
}

const FINAL = prompt('made up words');
const PARTIAL = prompt('made up', false);
/** One utterance as live calls have shown it: from `began`, with its final prompt at `ended`. */
const utterance = (began: number, ended: number): (readonly [number, Wire])[] => [
  [began, CALLER_ON],
  [ended - 1, CALLER_OFF],
  [ended, FINAL],
];

describe('[F06] the start of the caller’s speech', () => {
  it('[F06] is the time of the event that opened the utterance, once its final prompt has come', () => {
    const { speech, hear } = caller([1_000, CALLER_ON]);
    expect(speech.startedAt()).toBeNull();
    hear([2_499, CALLER_OFF]);
    expect(speech.startedAt()).toBeNull();
    hear([2_500, FINAL]);
    expect(speech.startedAt()).toBe(1_000);
  });

  it('[F06] is that of the utterance whose final prompt came last: it stays through the next one until its prompt, and never falls back to an older one', () => {
    const { speech, hear } = caller(...utterance(1_000, 2_500));
    hear([4_000, CALLER_ON], [4_800, CALLER_OFF]);
    expect(speech.startedAt()).toBe(1_000);
    hear([4_801, FINAL]);
    expect(speech.startedAt()).toBe(4_000);
    hear([9_000, FINAL]);
    expect(speech.startedAt()).toBeNull();
  });

  it('[F06] is not disturbed by partial prompts, keys, interrupts or events about what the call says', () => {
    const { speech } = caller(
      [500, SPEECH_ON],
      [900, piece('Your total')],
      [1_000, CALLER_ON],
      [1_002, SPEECH_OFF],
      [1_002, INTERRUPT],
      [1_200, PARTIAL],
      [1_300, keyPress()],
      [1_400, { type: 'info', name: 'somethingElse', value: 'on' }],
      [1_500, PARTIAL],
      [2_499, CALLER_OFF],
      [2_500, FINAL],
    );
    expect(speech.startedAt()).toBe(1_000);
  });

  it.each([
    { name: 'exactly as long as the bound', ms: MIN_CALLER_SPEECH_MS, known: true },
    { name: 'one millisecond shorter', ms: MIN_CALLER_SPEECH_MS - 1, known: false },
    { name: 'as short as live calls have shown both events together', ms: 3, known: false },
    { name: 'no time at all', ms: 0, known: false },
    { name: 'as short as the shortest utterance of the live calls', ms: 549, known: true },
  ])('[F06] with $name from the first event to the prompt: known is $known', ({ ms, known }) => {
    const { speech } = caller([1_000, CALLER_ON], [1_000 + ms, CALLER_OFF], [1_000 + ms, FINAL]);
    expect(speech.startedAt()).toBe(known ? 1_000 : null);
  });

  it.each([
    { name: 'no time at all', ms: 0, known: true },
    { name: 'as long as live calls have shown at most', ms: 2, known: true },
    { name: 'exactly as long as the bound', ms: MAX_WORDS_DELAY_MS, known: true },
    { name: 'one millisecond longer', ms: MAX_WORDS_DELAY_MS + 1, known: false },
    { name: 'as long as somebody needs to say a word', ms: 549, known: false },
    { name: 'much longer', ms: 20_000, known: false },
  ])('[F06] with $name from the second event to the prompt: known is $known', ({ ms, known }) => {
    const { speech, hear } = caller([1_000, CALLER_ON], [2_000, CALLER_OFF], [2_000 + ms, FINAL]);
    expect(speech.startedAt()).toBe(known ? 1_000 : null);
    hear(...utterance(30_000, 31_000));
    expect(speech.startedAt()).toBe(30_000);
  });

  it('[F06] the bound for that is far from what live calls have shown, on both sides', () => {
    // The closing event came 0 to 2 ms before its prompt, and the shortest utterance took 549 ms.
    expect(MAX_WORDS_DELAY_MS).toBeGreaterThanOrEqual(2 * 10);
    expect(MAX_WORDS_DELAY_MS).toBeLessThanOrEqual(549 / 10);
  });

  it('[F06] a sound without words does not lend its beginning to words that come later with no event of their own', () => {
    const { speech, hear } = caller([1_000, CALLER_ON], [1_600, CALLER_OFF]);
    hear([7_000, PARTIAL], [7_900, FINAL]);
    expect(speech.startedAt()).toBeNull();
    hear([9_000, FINAL]);
    expect(speech.startedAt()).toBeNull();
  });

  it('[F06] is not known when any other message comes between the second event and the prompt, however soon', () => {
    const between: readonly Wire[] = [
      PARTIAL,
      keyPress(),
      INTERRUPT,
      SPEECH_ON,
      SPEECH_OFF,
      piece('Your total'),
      { type: 'info', name: 'somethingElse', value: 'on' },
      { type: 'error', description: 'made up' },
      { type: 'somethingNew' },
    ];
    for (const wire of between) {
      const { speech, hear } = caller(
        [1_000, CALLER_ON],
        [2_000, CALLER_OFF],
        [2_000, wire],
        [2_000, FINAL],
      );
      expect(speech.startedAt(), JSON.stringify(wire)).toBeNull();
      hear(...utterance(5_000, 6_000));
      expect(speech.startedAt(), JSON.stringify(wire)).toBe(5_000);
    }
  });

  const speaking = (value: unknown): Wire => ({ type: 'info', name: 'clientSpeaking', value });
  it.each<{ name: string; steps: readonly (readonly [number, Wire])[] }>([
    { name: 'no event at all', steps: [] },
    { name: 'the first event is missing', steps: [[2_499, CALLER_OFF]] },
    { name: 'the second event is missing', steps: [[1_000, CALLER_ON]] },
    {
      name: 'the first event comes twice',
      steps: [
        [1_000, CALLER_ON],
        [1_100, CALLER_ON],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'the second event comes twice',
      steps: [
        [1_000, CALLER_ON],
        [2_000, CALLER_OFF],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'the events come the other way round',
      steps: [
        [1_000, CALLER_OFF],
        [2_499, CALLER_ON],
      ],
    },
    {
      name: 'the caller stops and begins again before the prompt',
      steps: [
        [1_000, CALLER_ON],
        [1_500, CALLER_OFF],
        [1_800, CALLER_ON],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'an event with another value among them',
      steps: [
        [1_000, CALLER_ON],
        [1_500, speaking('maybe')],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'an event with one more field',
      steps: [
        [1_000, { ...CALLER_ON, at: 1 }],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'the first event with a value in capital letters',
      steps: [
        [1_000, speaking('ON')],
        [2_499, CALLER_OFF],
      ],
    },
    {
      name: 'the second event with a value that is no text',
      steps: [
        [1_000, CALLER_ON],
        [2_499, speaking(false)],
      ],
    },
  ])('[F06] is not known when $name, and the next utterance is known again', ({ steps }) => {
    const { speech, hear } = caller(...steps, [2_500, FINAL]);
    expect(speech.startedAt()).toBeNull();
    hear(...utterance(5_000, 6_000));
    expect(speech.startedAt()).toBe(5_000);
  });

  it('[F06] the caller is speaking from the first event to the second, or to the final prompt when that comes without it', () => {
    const { speech, hear } = caller();
    expect(speech.speaking()).toBe(false);
    hear([1_000, CALLER_ON], [1_200, PARTIAL], [1_300, INTERRUPT]);
    expect(speech.speaking()).toBe(true);
    hear([2_000, CALLER_OFF]);
    expect(speech.speaking()).toBe(false);
    hear([3_000, CALLER_ON], [4_000, FINAL]);
    expect(speech.speaking()).toBe(false);
    hear([5_000, CALLER_ON], [5_100, speaking('maybe')]);
    expect(speech.speaking()).toBe(false);
  });

  it('[F06] the event tracker gives it, and it changes no answer about playback', () => {
    const call = trackedCall(0);
    expect(call.tracker.callerSpeechStartedAt()).toBeNull();
    call.scheduler.advanceBy(1_000);
    call.hear(CALLER_ON);
    call.scheduler.advanceBy(800);
    call.hear(CALLER_OFF, FINAL);
    expect(call.tracker.callerSpeechStartedAt()).toBe(1_000);
    expect(call.told).toEqual([]);
    expect(call.judged()).toEqual([]);
  });
});
