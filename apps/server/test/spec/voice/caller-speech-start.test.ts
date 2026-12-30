import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { EventPlaybackTracker } from '../../../src/voice/session/index.js';
import {
  START_MS,
  arrive,
  callSpeaks,
  callerSpeaks,
  cutOff,
  eventHarness,
  keyFrame,
  pauseOnStar,
  press,
  receive,
  settle,
  wordsFrame,
  type Harness,
  type WireFrame,
} from './consent-harness.js';

/*
 * When the caller began to speak, as the event tracker tells it from the platform's events. On live
 * calls one event came as the caller began and one just before the words, and sometimes both only
 * with the words. The time is told only when the events show it clearly. A start that is told too
 * late would make old words look fresh, so in every doubtful case there is none. The events say `on`
 * and `off`, as on every live call whose log tells their values.
 */

type Evented = Harness<EventPlaybackTracker>;

function openCall(): Evented {
  const h = eventHarness();
  h.flow.onKey = pauseOnStar;
  h.session.start();
  settle(h);
  return h;
}

/** Frames at their times, in milliseconds after the start of the call. */
type Timeline = readonly (readonly [number, WireFrame])[];

function run(h: Evented, timeline: Timeline): void {
  for (const [at, frame] of timeline) {
    h.scheduler.advanceTo(START_MS + at);
    receive(h, frame);
  }
}

/** The start the tracker tells, in milliseconds after the start of the call, or null. */
function startOf(h: Evented): number | null {
  const startedAt = h.tracker.callerSpeechStartedAt();
  return startedAt === null ? null : startedAt - START_MS;
}

const ON = callerSpeaks('on');
const OFF = callerSpeaks('off');
const WORDS = wordsFrame('these words are made up');

describe('[T06] the start of the caller’s speech', () => {
  it('[T06] is the time of the event that opens the utterance, and is told once the words are complete', () => {
    for (const [end, words] of [
      [1_500, 1_500],
      [1_499, 1_500],
      [2_798, 2_800],
    ] as const) {
      const h = openCall();
      expect(startOf(h), 'nobody has spoken').toBeNull();
      run(h, [
        [1_000, ON],
        [end, OFF],
      ]);
      expect(startOf(h), 'the words have not come').toBeNull();
      run(h, [[words, WORDS]]);
      expect(startOf(h)).toBe(1_000);
      h.scheduler.advanceBy(60_000);
      expect(startOf(h), 'time alone changes nothing').toBe(1_000);
    }
  });

  it('[T06] is not moved by the parts of the words that come before the last', () => {
    const h = openCall();
    run(h, [
      [1_000, ON],
      [1_300, wordsFrame('these', false)],
      [1_600, wordsFrame('these words', false)],
    ]);
    expect(startOf(h)).toBeNull();
    run(h, [
      [2_000, OFF],
      [2_001, WORDS],
    ]);
    expect(startOf(h)).toBe(1_000);
  });

  const DOUBTFUL: readonly { readonly what: string; readonly timeline: Timeline }[] = [
    { what: 'no event at all', timeline: [[2_000, WORDS]] },
    {
      what: 'the opening event missing',
      timeline: [
        [1_999, OFF],
        [2_000, WORDS],
      ],
    },
    {
      what: 'the opening event twice',
      timeline: [
        [1_000, ON],
        [1_400, ON],
        [1_999, OFF],
        [2_000, WORDS],
      ],
    },
    {
      what: 'two pairs before the words',
      timeline: [
        [1_000, ON],
        [1_300, OFF],
        [1_500, ON],
        [1_999, OFF],
        [2_000, WORDS],
      ],
    },
    {
      what: 'the events in the wrong order',
      timeline: [
        [1_000, OFF],
        [1_999, ON],
        [2_000, WORDS],
      ],
    },
    ...[0, 1, 2, 3, 10, 50].map((ms) => ({
      what: `both events only with the words, ${String(ms)} ms before them`,
      timeline: [
        [2_000 - ms, ON],
        [2_000, OFF],
        [2_000, WORDS],
      ] satisfies Timeline,
    })),
    {
      what: 'the opening event right after the words',
      timeline: [
        [2_000, WORDS],
        [2_000, ON],
      ],
    },
  ];
  it.each(DOUBTFUL)('[T06] is not told with $what', ({ timeline }) => {
    const h = openCall();
    run(h, timeline);
    expect(startOf(h)).toBeNull();
  });

  it.each(
    ['ON', 'On', 'on ', '', true, 1, null, {}, ['on'], undefined].map((value) => ({ value })),
  )('[T06] is not told when the opening event says $value', ({ value }) => {
    const h = openCall();
    run(h, [
      [1_000, callerSpeaks(value)],
      [1_999, OFF],
      [2_000, WORDS],
    ]);
    expect(startOf(h)).toBeNull();
  });

  it('[T06] is not told when the opening event has a field more', () => {
    const h = openCall();
    run(h, [
      [1_000, { ...ON, extra: 'x' }],
      [1_999, OFF],
      [2_000, WORDS],
    ]);
    expect(startOf(h)).toBeNull();
  });

  it('[T06] of a later utterance is never that of an earlier one', () => {
    const first: Timeline = [
      [1_000, ON],
      [1_800, OFF],
      [1_801, WORDS],
    ];
    const LATER: readonly { readonly timeline: Timeline; readonly start: number | null }[] = [
      { timeline: [[5_000, WORDS]], start: null },
      {
        timeline: [
          [4_999, OFF],
          [5_000, WORDS],
        ],
        start: null,
      },
      {
        timeline: [
          [4_999, ON],
          [5_000, OFF],
          [5_000, WORDS],
        ],
        start: null,
      },
      {
        timeline: [
          [4_000, ON],
          [4_999, OFF],
          [5_000, WORDS],
        ],
        start: 4_000,
      },
      {
        timeline: [
          [4_000, callerSpeaks('ON')],
          [4_999, OFF],
          [5_000, WORDS],
        ],
        start: null,
      },
    ];
    for (const { timeline, start } of LATER) {
      const h = openCall();
      run(h, first);
      expect(startOf(h)).toBe(1_000);
      run(h, timeline);
      expect(startOf(h)).toBe(start);
    }
  });

  it('[T06] after a doubtful utterance the next clear one has its own start', () => {
    for (const { what, timeline } of DOUBTFUL) {
      if (what === 'the opening event right after the words') continue;
      const h = openCall();
      run(h, timeline);
      run(h, [
        [6_000, ON],
        [6_900, OFF],
        [6_901, WORDS],
      ]);
      expect(startOf(h), what).toBe(6_000);
    }
  });

  it('[T06] a sound that brought no words lends its time to no later words', () => {
    for (const sound of [[ON], [ON, OFF]]) {
      const h = openCall();
      h.scheduler.advanceTo(START_MS + 1_000);
      for (const frame of sound) receive(h, frame);
      run(h, [
        [9_000, ON],
        [9_800, OFF],
        [9_801, WORDS],
      ]);
      expect([null, 9_000]).toContain(startOf(h));
    }
  });

  it('[T06] stays the opening event’s when the speech cut the call off, or a key came meanwhile', () => {
    const cut = openCall();
    run(cut, [
      [1_000, callSpeaks('on')],
      [2_000, ON],
      [2_001, callSpeaks('off')],
      [2_001, cutOff('some words')],
      [2_900, OFF],
      [2_900, WORDS],
    ]);
    expect(startOf(cut)).toBe(2_000);
    const key = openCall();
    run(key, [
      [2_000, ON],
      [2_400, keyFrame('5')],
      [2_900, OFF],
      [2_901, WORDS],
    ]);
    expect(startOf(key)).toBe(2_000);
  });

  it('[T06] words dropped in pause mode leave no start behind for the words after it', () => {
    const h = openCall();
    press(h, '*');
    expect(h.session.paused()).toBe(true);
    run(h, [
      [1_000, ON],
      [1_800, OFF],
      [1_801, WORDS],
    ]);
    press(h, '*');
    run(h, [[4_000, WORDS]]);
    expect(startOf(h)).toBeNull();
    expect(h.flow.speeches).toHaveLength(1);
  });

  it('[T06] is already told when the call flow is handed the words', () => {
    const h = openCall();
    const seen: (number | null)[] = [];
    h.flow.onSpeech = () => seen.push(startOf(h));
    run(h, [
      [1_000, ON],
      [1_800, OFF],
    ]);
    h.scheduler.advanceTo(START_MS + 1_801);
    arrive(h, WORDS);
    settle(h);
    expect(seen).toEqual([1_000]);
  });
});

describe('[T06] the start of the caller’s speech in the recorded kinds of sequence', () => {
  const folder = new URL('../../../../../fixtures/relay/speech/', import.meta.url);
  interface Fixture {
    readonly steps: readonly { readonly at: number; readonly received?: WireFrame }[];
    readonly callerBeganAt: number | null;
  }
  const files = readdirSync(folder).filter((name) => name.endsWith('.json'));

  it.each(files)('[T06] %s: as the sequence says', (file) => {
    const { steps, callerBeganAt } = JSON.parse(
      readFileSync(new URL(file, folder), 'utf8'),
    ) as Fixture;
    const h = openCall();
    run(
      h,
      steps.flatMap(({ at, received }) =>
        received === undefined ? [] : [[at, received] as const],
      ),
    );
    expect(startOf(h)).toBe(callerBeganAt);
  });
});
