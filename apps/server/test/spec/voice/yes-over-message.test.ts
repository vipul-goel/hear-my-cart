import { describe, expect, it } from 'vitest';

import {
  DRAFT_LIFETIME_MS,
  START_MS,
  callSpeaks,
  cutOff,
  keyFrame,
  piecePlayed,
  wordsFrame,
  type WireFrame,
} from './consent-harness.js';
import { GUARD_MS, KINDS, SIGNS, YES_MS, type Kind } from './yes-by-time-support.js';
import {
  COULD_NOT_CONFIRM,
  PLACES,
  Playing,
  STILL_CANNOT_TELL,
  TOO_EARLY,
  WAYS,
  askWithWords,
  type After,
  type Reported,
} from './yes-over-message-support.js';

/*
 * A yes whose words come while the message still plays (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06), on a real session with the real consent gate and a playback tracker of the
 * server. With the event tracker it came too early: the caller hears so, and the question comes again,
 * however often that happens within the 45 seconds. It is no doubt about the playback, so it is never
 * answered with the line of a call that cannot tell whether the message was heard. A call that really
 * cannot tell says that line and reads the question again, twice, and then that it still cannot tell,
 * and reads nothing more. Nothing here is evidence for a phone call.
 */

const YES = wordsFrame('Yes.');
const ONE = keyFrame('1');
const MOST_ROUNDS = 60;

/** From the end of the whole message, whose last sentence takes 2,200 ms, to the first yes that counts. */
const YES_AFTER_END_MS: Readonly<Record<Reported, number>> = {
  'the question by itself': GUARD_MS + YES_MS - 2_200,
  'the question and the sentence after it as one': GUARD_MS + YES_MS,
};

/** Too early, and the question again. */
const again = ({ call }: Playing): string[] => [TOO_EARLY[call.kind], call.readback];
const inDoubt = ({ call }: Playing): string[] => [COULD_NOT_CONFIRM[call.kind], call.readback];
const givenUp = ({ call }: Playing): string[] => [STILL_CANNOT_TELL[call.kind]];

const start = (kind: Kind, reported?: Reported): Playing =>
  new Playing(askWithWords(kind), reported);

/** The newest reading is heard to its end: nothing is said, sent or withdrawn meanwhile. */
function hearOut(playing: Playing): void {
  playing.toTheEnd();
  expect(playing.said(), 'nothing is said by itself').toEqual([]);
  playing.call.expectNothing('the end of the message');
}

/** The answers that count after a whole reading. */
const THEN: readonly (readonly [string, (reported: Reported) => After])[] = [
  ['a plain yes at its time', (reported) => [YES_AFTER_END_MS[reported], YES]],
  ['a fresh 1', () => [GUARD_MS, ONE]],
];

/** What the platform sends for one yes over the message, which it goes on playing. */
const YESES: readonly (readonly [string, readonly After[]])[] = [
  ['with no sign before it', [[0, YES]]],
  [
    'with its sign 2 ms before it',
    [
      [0, SIGNS.speaking],
      [1, SIGNS.stopped],
      [1, YES],
    ],
  ],
  ...(['partial', 'interim', 'start'] as const).flatMap((name) =>
    [1, 2, 3].map(
      (ms) =>
        [
          `with an unfinished prompt ("${name}") ${String(ms)} ms before it`,
          [
            [0, SIGNS[name]],
            [ms, YES],
          ],
        ] as const,
    ),
  ),
];

/** The caller answers over the newest reading. Gives what the call says to it. */
interface Way {
  readonly title: string;
  readonly reported: Reported;
  readonly answers: (playing: Playing) => string[];
}

const NOT_CUT: readonly Way[] = WAYS.flatMap((reported) =>
  PLACES.flatMap((place) =>
    YESES.map(([title, frames]) => ({
      title: `a yes ${place}, ${title}, with ${reported} reported`,
      reported,
      answers: (playing: Playing) => playing.upTo(place).caller(...frames),
    })),
  ),
);
const CUT: readonly Way[] = PLACES.flatMap((place) =>
  [0, 1, 834].map((ms) => ({
    title: `a yes ${place}, ${String(ms)} ms after the \`interrupt\` of the message`,
    reported: 'the question by itself' as const,
    answers: (playing: Playing) => playing.upTo(place).cutByVoice(YES, ms),
  })),
);

const titled = (ways: readonly Way[]) => ways.map((way) => [way.title, way] as const);

describe.each(KINDS)('[T06] a %s: a yes over the message with the event tracker', (kind) => {
  it.each(titled([...NOT_CUT, ...CUT]))(
    '[T06] %s: once, three and four times in a row the caller hears that it came too early and the question, and after the next whole reading a plain yes or a fresh 1 counts once',
    (_title, { reported, answers }) => {
      for (const times of [1, 3, 4]) {
        for (const [what, answer] of THEN) {
          const playing = start(kind, reported);
          for (let time = 1; time <= times; time += 1) {
            expect(answers(playing), `yes ${String(time)}`).toEqual(again(playing));
            playing.call.expectNothing(`yes ${String(time)}`);
          }
          hearOut(playing);
          expect(playing.caller(answer(reported)), what).toEqual([]);
          playing.call.expectOnce(`${what} after ${String(times)}`);
        }
      }
    },
  );

  it.each(titled([...NOT_CUT, ...CUT]))(
    '[T06] %s: 1 ms before its time after the next whole reading a yes does nothing, and at its time after the one that follows it counts once',
    (_title, { reported, answers }) => {
      const playing = start(kind, reported);
      expect(answers(playing)).toEqual(again(playing));
      hearOut(playing);
      expect(playing.caller([YES_AFTER_END_MS[reported] - 1, YES])).toEqual(again(playing));
      hearOut(playing);
      expect(playing.caller([YES_AFTER_END_MS[reported], YES])).toEqual([]);
      playing.call.expectOnce();
    },
  );

  it.each(YESES)(
    '[T06] a yes before the first sound of the message, %s, once and twice: too early each time, and then a plain yes or a fresh 1 counts once',
    (_title, frames) => {
      for (const beforeMs of [0, 1, 100]) {
        for (const times of [1, 2]) {
          for (const [what, answer] of THEN) {
            const playing = atOnce(frames, beforeMs, times);
            hearOut(playing);
            expect(playing.caller(answer('the question by itself')), what).toEqual([]);
            playing.call.expectOnce(`${what} after ${String(times)}`);
          }
        }
      }
    },
  );

  // Four or five whole readings then wait to be played in one go. That takes longer than the call
  // waits in silence for the newest one alone, so the silence brings a reading of its own. The offer
  // is longer than the request, and the call waits longer for it: there it takes four yeses.
  const SILENCE_SPEAKS_AFTER: Readonly<Record<Kind, number>> = { draft: 3, withdrawal: 4 };
  it.each(YESES)(
    '[T06] a yes before the first sound of the message, %s, three and four times in a row: too early each time; when all of it takes too long to play the call reads the question once more by itself, and after the last reading a plain yes or a fresh 1 counts once',
    (_title, frames) => {
      for (const beforeMs of [0, 1, 100]) {
        for (const times of [3, 4]) {
          for (const [what, answer] of THEN) {
            const playing = atOnce(frames, beforeMs, times);
            playing.toTheEnd();
            expect(playing.said(), `by itself after ${String(times)}`).toEqual(
              times < SILENCE_SPEAKS_AFTER[kind] ? [] : inDoubt(playing),
            );
            playing.call.expectNothing('the end of the message');
            expect(playing.caller(answer('the question by itself')), what).toEqual([]);
            playing.call.expectOnce(`${what} after ${String(times)}`);
          }
        }
      }
    },
  );

  /** So many yeses before the first sound, each of which came too early. */
  function atOnce(frames: readonly After[], beforeMs: number, times: number): Playing {
    const [first, ...rest] = frames;
    if (first === undefined) throw new Error('This way sends nothing.');
    const playing = start(kind);
    for (let time = 1; time <= times; time += 1) {
      const said = playing.caller([beforeMs, first[1]], ...rest);
      expect(said, `yes ${String(time)}`).toEqual(again(playing));
      playing.call.expectNothing(`yes ${String(time)}`);
    }
    return playing;
  }

  it('[T06] at every tenth of a second of the message, from its sending to its last piece, a yes came too early', () => {
    // 270 ms before the first sound, and then 5,000 ms of speech.
    for (let at = 0; at < 5_270; at += 100) {
      const playing = start(kind);
      if (at < 270) playing.pass(at);
      else playing.playFor(at - 270);
      expect(playing.caller([0, YES]), `${String(at)} ms after it was sent`).toEqual(
        again(playing),
      );
      playing.call.expectNothing();
    }
  });

  it.each(titled(NOT_CUT))(
    '[T06] %s, over every reading for 45 seconds: too early each time, never the line of a call that cannot tell, and then the time is up',
    (_title, { reported, answers }) => {
      const playing = start(kind, reported);
      const { flow, scheduler } = playing.call.h;
      const from = scheduler.now();
      for (let time = 1; flow.endings.length === 0; time += 1) {
        if (time > MOST_ROUNDS) throw new Error('The time of the question is never up.');
        const said = answers(playing);
        if (flow.endings.length > 0) {
          expect(time, 'far more than two readings').toBeGreaterThan(5);
          break;
        }
        expect(said, `yes ${String(time)}`).toEqual(again(playing));
      }
      expect(flow.reasons()).toEqual(['expired']);
      expect(scheduler.now() - from).toBeGreaterThanOrEqual(DRAFT_LIFETIME_MS);
      expect(flow.consents).toEqual([]);
      expect(playing.call.h.port.count(COULD_NOT_CONFIRM[kind])).toBe(0);
      expect(playing.call.h.port.count(STILL_CANNOT_TELL[kind])).toBe(0);
    },
  );
});

describe.each(KINDS)('[T06] a %s: whatever comes with a yes over the message', (kind) => {
  const WITH: readonly (readonly [string, readonly After[]])[] = [
    [
      'another yes',
      [
        [0, YES],
        [10, YES],
      ],
    ],
    [
      'a 1 before it',
      [
        [0, ONE],
        [10, YES],
      ],
    ],
    [
      'a 1 after it',
      [
        [0, YES],
        [10, ONE],
      ],
    ],
    [
      'a 5 before it',
      [
        [0, keyFrame('5')],
        [10, YES],
      ],
    ],
    [
      'other finished words before it',
      [
        [0, wordsFrame('Um.')],
        [10, YES],
      ],
    ],
    [
      'a final prompt without words before it',
      [
        [0, wordsFrame('')],
        [10, YES],
      ],
    ],
    [
      'an `interrupt` before it',
      [
        [0, cutOff('Made-up')],
        [1, YES],
      ],
    ],
    [
      'an `interrupt` after it',
      [
        [0, YES],
        [1, cutOff('Made-up')],
      ],
    ],
    [
      'a speaking event that cannot be read',
      [
        [0, SIGNS.unreadable],
        [1, YES],
      ],
    ],
    [
      'a report that the call stopped, before it',
      [
        [0, callSpeaks('off')],
        [1, YES],
      ],
    ],
    [
      'a report that the call stopped, after it',
      [
        [0, YES],
        [1, callSpeaks('off')],
      ],
    ],
    [
      'a piece that was never said',
      [
        [0, piecePlayed('Something else.')],
        [1, YES],
      ],
    ],
  ];

  it.each(WITH)(
    '[T06] %s: nothing is sent or withdrawn, neither then nor when all has played nor in the silence after it',
    (_title, frames) => {
      for (const place of PLACES) {
        const playing = start(kind);
        const { flow } = playing.call.h;
        playing.upTo(place).caller(...frames);
        expect(flow.consents, `${place}: at once`).toEqual([]);
        playing.toTheEnd();
        expect(flow.consents, `${place}: when all has played`).toEqual([]);
        playing.pass(DRAFT_LIFETIME_MS);
        expect(flow.consents, `${place}: in the silence`).toEqual([]);
      }
    },
  );

  it('[T06] words that come 4 seconds after the question do nothing while the sentence after it still plays, and count once when the message is over by then', () => {
    const over = start(kind).toTheEndOfTheQuestion();
    // The sentence takes 2,200 ms here: it is held for longer by a platform that is slow to end it.
    expect(over.caller([4_000, YES])).toEqual(again(over));
    over.call.expectNothing('the sentence still played');
    const after = start(kind).toTheEnd();
    expect(after.caller([1_800, YES])).toEqual([]);
    after.call.expectOnce('the same time, after the message');
  });
});

/** The limit of a call that cannot tell: two more readings, and then the line alone. */
function expectLimit(answers: (playing: Playing) => string[], playing: Playing): void {
  for (const time of [1, 2]) {
    expect(answers(playing), `time ${String(time)}`).toEqual(inDoubt(playing));
  }
  for (const time of [3, 4]) {
    expect(answers(playing), `time ${String(time)}`).toEqual(givenUp(playing));
  }
  playing.call.expectNothing();
}

describe.each(KINDS)('[T06] a %s: a yes over the message when the call cannot tell', (kind) => {
  it.each(PLACES)(
    '[T06] with the default tracker, %s: it could not be confirmed, twice with the question again, and then nothing is read any more',
    (place) => {
      const playing = new Playing(askWithWords(kind, { defaultTracker: true }));
      expectLimit((each) => each.upTo(place).caller([0, YES]), playing);
    },
  );

  const DOUBTS: readonly (readonly [string, WireFrame])[] = [
    ['a piece that was never said', piecePlayed('Something else.')],
    ['a second report that the call began to speak', callSpeaks('on')],
    ['a report that cannot be read', callSpeaks('started')],
  ];
  it.each(DOUBTS)(
    '[T06] with the event tracker after %s: the same, since the playback itself is in doubt',
    (_title, doubt) => {
      const playing = start(kind).upTo('over the question');
      expect(playing.caller([0, doubt])).toEqual([]);
      expectLimit((each) => each.upTo('over the question').caller([0, YES]), playing);
    },
  );
});

/** Nothing is reported any more, and the caller says nothing until just before the 45 seconds are up. */
function silence(playing: Playing): string[] {
  playing.pass(START_MS + DRAFT_LIFETIME_MS - 100 - playing.call.h.scheduler.now());
  return playing.said();
}

describe.each(KINDS)('[T06] a %s: speech whose end is never reported', (kind) => {
  const HEARD: readonly (readonly [string, (playing: Playing) => Playing])[] = [
    ['only its beginning is', (playing) => playing.open()],
    ['every piece is', (playing) => playing.withoutTheClose()],
  ];

  /** So short that all its readings and the line after them fit into the 45 seconds. */
  const short = (): Playing => new Playing(askWithWords(kind, { readback: 'Take it off?' }));

  it.each(HEARD)(
    '[T06] %s: a silent caller hears twice that it could not be confirmed and the question again, then that the call still cannot tell, and a yes after that gets the same line',
    (_title, plays) => {
      const playing = plays(short());
      const said = silence(playing);
      expect(said).toEqual([...inDoubt(playing), ...inDoubt(playing), ...givenUp(playing)]);
      expect(playing.caller([0, YES])).toEqual(givenUp(playing));
      playing.call.expectNothing();
    },
  );

  it.each([1, 2])(
    '[T06] a yes over the message before the silence, said so many times: %i. It takes neither of the two readings away',
    (yeses) => {
      const playing = short().open();
      for (let time = 1; time <= yeses; time += 1) {
        expect(playing.caller([500, YES]), `yes ${String(time)}`).toEqual(again(playing));
      }
      const said = silence(playing);
      expect(said).toEqual([...inDoubt(playing), ...inDoubt(playing)]);
      playing.call.expectNothing();
    },
  );
});
