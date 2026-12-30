import { describe, expect, it } from 'vitest';

import { ON_SCREEN, SENDING, TWO_PACKETS_SHOWN, withdrawn, type Caller } from './helpers/index.js';
import { ASKS, KEYS_OF_ANSWER, KINDS, QUESTIONS, type Kind } from './t06-spoken-support.js';
import {
  FRAMES,
  GUARD_MS,
  LAST_SENTENCE_MS,
  YES_COUNTS_MS,
  expectDoneOnce,
  expectNothingDone,
  questionSent,
  type Frame,
  type Question,
  type Reported,
} from './t06-yes-by-time-support.js';
import { Playing, type Place } from './t06-yes-over-message-support.js';

/*
 * A yes whose words come while the message still plays, on the app the server runs, up to the card on
 * the cashier's screen (docs/TEST_PLAN.md, T06; docs/FEATURES.md, section 6.5). With the event tracker
 * the call knows that the message is not over: the yes came too early, the caller hears so, and the
 * question comes again, as often as that happens within the 45 seconds. It is no doubt about whether
 * the message was heard, so such a yes never gets the answer of a call that cannot tell. With the
 * tracker a server has when nothing is set the call cannot tell, and says so.
 */

const TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
const COULD_NOT_CONFIRM: Readonly<Record<Kind, string>> = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};
const STILL_CANNOT_TELL: Readonly<Record<Kind, string>> = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};
const TIME_IS_UP: Readonly<Record<Kind, string>> = {
  draft:
    'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.',
  withdrawal: 'The offer to withdraw timed out. Your request was not withdrawn.',
};
const OUTCOME: Readonly<Record<Kind, readonly string[]>> = {
  draft: [SENDING, ON_SCREEN],
  withdrawal: [withdrawn('instant coffee', TWO_PACKETS_SHOWN)],
};
/** What only a call that cannot tell says, in any wording. */
const IN_DOUBT = /\bcould not confirm\b|\bstill cannot\b/i;

const LIFETIME_MS = 45_000;
const MOST_ROUNDS = 40;
const EVERY_SENTENCE: Reported = 'every sentence';

/** The question as it is read after so many answers in a row that did not count. */
const questionAfter = (kind: Kind, failures: number): string =>
  failures < 2 ? QUESTIONS[kind] : `${ASKS[kind]}${KEYS_OF_ANSWER}`;

/** Everything said after the yes with this number, counted from 1. */
const askedAgain = (kind: Kind, time: number): string[] => [
  TOO_EARLY[kind],
  questionAfter(kind, time),
];

function expectNoDoubt({ caller }: { readonly caller: Caller }): void {
  for (const line of caller.lines()) expect(line).not.toMatch(IN_DOUBT);
}

/** The newest reading is heard to its end, and nothing more is said and nothing done meanwhile. */
async function hearOut(call: Question, playing: Playing): Promise<void> {
  await playing.toTheEnd();
  expect(call.caller.heard(), 'nothing is said by itself').toEqual([]);
  expectNothingDone(call, 'the end of the message');
}

/** The answers that count once the newest reading has been heard out, each on a call of its own. */
const THEN: readonly (readonly [string, (reported: Reported) => number, Frame])[] = [
  ['a plain yes at its time', (reported) => YES_COUNTS_MS[reported], FRAMES.yes],
  ['a fresh 1 straight after the guard window', () => GUARD_MS, FRAMES.one],
];

/** The caller answers over the newest reading in one of these ways. Gives what is said to it. */
type Answers = (playing: Playing) => Promise<string[]>;

const PLACES: readonly Place[] = ['over the question', 'over the sentence after it'];
const WAYS = Object.keys(YES_COUNTS_MS) as Reported[];

const OVER_IT: readonly (readonly [title: string, reported: Reported, answers: Answers])[] = [
  ...WAYS.flatMap((reported) =>
    PLACES.map(
      (place) =>
        [
          `a yes ${place}, which goes on playing, with ${reported} reported`,
          reported,
          async (playing: Playing) => {
            await playing.upTo(place);
            return playing.caller([0, FRAMES.yes]);
          },
        ] as const,
    ),
  ),
  ...PLACES.map(
    (place) =>
      [
        `a yes ${place} whose only sign comes 2 ms before its words`,
        EVERY_SENTENCE,
        async (playing: Playing) => {
          await playing.upTo(place);
          return playing.caller([0, FRAMES.callerBegins], [1, FRAMES.callerStops], [1, FRAMES.yes]);
        },
      ] as const,
  ),
  ...PLACES.flatMap((place) =>
    [1, 2, 3].map(
      (ms) =>
        [
          `a yes ${place}, with an unfinished prompt ${String(ms)} ms before it`,
          EVERY_SENTENCE,
          async (playing: Playing) => {
            await playing.upTo(place);
            return playing.caller([0, FRAMES.interim], [ms, FRAMES.yes]);
          },
        ] as const,
    ),
  ),
  ...PLACES.map(
    (place) =>
      [
        `a yes ${place} that cuts the message off, with an \`interrupt\``,
        EVERY_SENTENCE,
        async (playing: Playing) => {
          await playing.upTo(place);
          return playing.cutByVoice('Yes.');
        },
      ] as const,
  ),
];

describe.each(KINDS)('[T06] a %s on the real app: a yes over the message', (kind) => {
  it.each(OVER_IT)(
    '[T06] %s: once, three and four times in a row it came too early and the question comes again, and then a plain yes or a fresh 1 does it once',
    async (_title, reported, answers) => {
      for (const times of [1, 3, 4]) {
        for (const [what, atMs, frame] of THEN) {
          const call = await questionSent(kind);
          const playing = new Playing(call, reported);
          for (let time = 1; time <= times; time += 1) {
            expect(await answers(playing), `yes ${String(time)}`).toEqual(askedAgain(kind, time));
            expectNothingDone(call, `yes ${String(time)}`);
          }
          await hearOut(call, playing);
          expect(await playing.caller([atMs(reported), frame]), what).toEqual(OUTCOME[kind]);
          expectDoneOnce(call, `${what} after ${String(times)}`);
          expectNoDoubt(call);
        }
      }
    },
  );

  it.each(OVER_IT)(
    '[T06] %s: after the next reading a yes 1 ms before its time does nothing, and the caller hears that it came too early',
    async (_title, reported, answers) => {
      const call = await questionSent(kind);
      const playing = new Playing(call, reported);
      expect(await answers(playing)).toEqual(askedAgain(kind, 1));
      await hearOut(call, playing);
      const said = await playing.caller([YES_COUNTS_MS[reported] - 1, FRAMES.yes]);
      expect(said).toEqual(askedAgain(kind, 2));
      expectNothingDone(call, '1 ms before its time');
      await hearOut(call, playing);
      expect(await playing.caller([YES_COUNTS_MS[reported], FRAMES.yes])).toEqual(OUTCOME[kind]);
      expectDoneOnce(call, 'at its time');
      expectNoDoubt(call);
    },
  );

  const AT_ONCE: readonly (readonly [string, readonly (readonly [number, Frame])[]])[] = [
    ['a yes', [[100, FRAMES.yes]]],
    ...[1, 2, 3].map(
      (ms) =>
        [
          `a yes with an unfinished prompt ${String(ms)} ms before it`,
          [
            [60, FRAMES.interim],
            [ms, FRAMES.yes],
          ],
        ] as const,
    ),
  ];

  it.each(AT_ONCE)(
    '[T06] %s before the first sound of the message: it came too early, and then a plain yes or a fresh 1 does it once',
    async (_title, frames) => {
      for (const [what, atMs, frame] of THEN) {
        const call = await questionSent(kind);
        const playing = new Playing(call);
        expect(await playing.caller(...frames)).toEqual(askedAgain(kind, 1));
        await hearOut(call, playing);
        expect(await playing.caller([atMs(EVERY_SENTENCE), frame]), what).toEqual(OUTCOME[kind]);
        expectDoneOnce(call, what);
        expectNoDoubt(call);
      }
    },
  );

  it.each(AT_ONCE)(
    '[T06] %s before the first sound of the message, four times in a row: it came too early each time, and nothing is sent or withdrawn',
    async (_title, frames) => {
      const call = await questionSent(kind);
      const playing = new Playing(call);
      for (let time = 1; time <= 4; time += 1) {
        const said = await playing.caller(...frames);
        expect(said, `yes ${String(time)}`).toEqual(askedAgain(kind, time));
        expectNothingDone(call, `yes ${String(time)}`);
      }
      expectNoDoubt(call);
    },
  );

  it.each(OVER_IT.filter(([title]) => !title.includes('interrupt')))(
    '[T06] %s, over every reading until the 45 seconds are over: too early each time, and then the caller hears that the time is up',
    async (_title, reported, answers) => {
      const call = await questionSent(kind);
      const askedAt = call.world.now();
      const playing = new Playing(call, reported);
      for (let time = 1; ; time += 1) {
        if (time > MOST_ROUNDS) throw new Error('The time of the question is never up.');
        const said = await answers(playing);
        if (said.includes(TIME_IS_UP[kind])) {
          expect(time, 'more than the two readings of a call in doubt').toBeGreaterThan(4);
          expect(call.world.now() - askedAt).toBeGreaterThanOrEqual(LIFETIME_MS);
          expect(said[0], 'nothing is said before it').toBe(TIME_IS_UP[kind]);
          break;
        }
        expect(said, `yes ${String(time)}`).toEqual(askedAgain(kind, time));
        expectNothingDone(call, `yes ${String(time)}`);
      }
      expectNoDoubt(call);
      await call.world.pass(LIFETIME_MS);
      call.caller.heard();
      expectNothingDone(call, 'a yes after the time was up');
    },
  );
});

describe.each(KINDS)(
  '[T06] a %s on the real app: what comes with a yes over the message',
  (kind) => {
    /** Frames in the last sentence of the message, which plays on. */
    const WITH: readonly (readonly [string, readonly (readonly [number, Frame])[]])[] = [
      ['nothing else', [[0, FRAMES.yes]]],
      [
        'another yes right after it',
        [
          [0, FRAMES.yes],
          [5, FRAMES.yes],
        ],
      ],
      [
        'a 1 right before it',
        [
          [0, FRAMES.one],
          [5, FRAMES.yes],
        ],
      ],
      [
        'a 1 right after it',
        [
          [0, FRAMES.yes],
          [5, FRAMES.one],
        ],
      ],
      [
        'a 5 right before it',
        [
          [0, FRAMES.five],
          [5, FRAMES.yes],
        ],
      ],
      [
        'an "um" right before it',
        [
          [0, FRAMES.um],
          [5, FRAMES.yes],
        ],
      ],
      [
        'a final prompt without words right before it',
        [
          [0, FRAMES.noWords],
          [5, FRAMES.yes],
        ],
      ],
      [
        'a report that the caller began, 500 ms before',
        [
          [0, FRAMES.callerBegins],
          [500, FRAMES.yes],
        ],
      ],
      [
        'the turn state "start" right before it',
        [
          [0, FRAMES.start],
          [2, FRAMES.yes],
        ],
      ],
      [
        'a report that the caller stopped, right after it',
        [
          [0, FRAMES.yes],
          [1, FRAMES.callerStops],
        ],
      ],
      [
        'an `interrupt` right before it',
        [
          [0, FRAMES.interrupt],
          [1, FRAMES.yes],
        ],
      ],
      [
        'an `interrupt` right after it',
        [
          [0, FRAMES.yes],
          [1, FRAMES.interrupt],
        ],
      ],
      [
        'a report that the call stopped, right after it',
        [
          [0, FRAMES.yes],
          [1, FRAMES.callStops],
        ],
      ],
    ];

    it.each(WITH)(
      '[T06] %s: it never counts, neither at once nor when the message is over nor in the silence after it',
      async (_title, frames) => {
        for (const place of PLACES) {
          const call = await questionSent(kind);
          const playing = new Playing(call);
          await playing.upTo(place);
          await playing.caller(...frames);
          expectNothingDone(call, `${place}: at once`);
          await playing.toTheEnd();
          call.caller.heard();
          expectNothingDone(call, `${place}: when everything has played`);
          await call.world.pass(LIFETIME_MS);
          call.caller.heard();
          expectNothingDone(call, `${place}: in the silence after it`);
        }
      },
    );

    it('[T06] words that come 4 seconds after the question count once when the message is over by then, and do nothing while the sentence after the question still plays', async () => {
      const after = await questionSent(kind);
      const heard = new Playing(after);
      await heard.toTheEnd();
      const late = 4_000 - LAST_SENTENCE_MS;
      expect(await heard.caller([late, FRAMES.yes])).toEqual(OUTCOME[kind]);
      expectDoneOnce(after, 'after the message');

      // The same time, on a platform that is slow to end the sentence.
      const over = await questionSent(kind);
      const playing = new Playing(over);
      await playing.toTheEndOfTheQuestion();
      expect(await playing.caller([4_000, FRAMES.yes])).toEqual(askedAgain(kind, 1));
      await hearOut(over, playing);
      expectNothingDone(over, 'over the sentence');
    });

    // The cut reports a voice whose words never come. That sign is older than the new reading, and
    // the next words are taken to belong to it (docs/TRD.md, section 9.1), so they do not count.
    it('[T06] the words first and 2 ms later the platform cuts everything off: the question comes again by itself, the call never says that it cannot tell, the next yes came too early because of the voice before it, and the one after that does it once', async () => {
      for (const place of PLACES) {
        const call = await questionSent(kind);
        const playing = new Playing(call);
        await playing.upTo(place);
        expect(await playing.caller([0, FRAMES.yes])).toEqual(askedAgain(kind, 1));
        await call.world.pass(2);
        const said = await playing.cutBySound();
        for (let round = 0; said.length === 0; round += 1) {
          if (round > MOST_ROUNDS) throw new Error('The question does not come again.');
          await call.world.pass(250);
          said.push(...call.caller.heard());
        }
        expect(said).toEqual([QUESTIONS[kind]]);
        await hearOut(call, playing);
        const next = await playing.caller([YES_COUNTS_MS[EVERY_SENTENCE], FRAMES.yes]);
        expect(next).toEqual(askedAgain(kind, 2));
        await hearOut(call, playing);
        const yes = await playing.caller([YES_COUNTS_MS[EVERY_SENTENCE], FRAMES.yes]);
        expect(yes).toEqual(OUTCOME[kind]);
        expectDoneOnce(call, 'the yes after that');
        expectNoDoubt(call);
      }
    });
  },
);

describe('[T06] a request on the real app with no tracker set: a yes over the message', () => {
  it.each(PLACES)(
    '[T06] %s: the call could not confirm that the message finished, twice, and then says that it still cannot tell and reads nothing again',
    async (place) => {
      const call = await questionSent('draft', { tracker: 'default' });
      const playing = new Playing(call);
      for (const time of [1, 2]) {
        await playing.upTo(place);
        const said = await playing.caller([0, FRAMES.yes]);
        expect(said, `yes ${String(time)}`).toEqual([
          COULD_NOT_CONFIRM.draft,
          questionAfter('draft', time),
        ]);
      }
      await playing.upTo(place);
      expect(await playing.caller([0, FRAMES.yes])).toEqual([STILL_CANNOT_TELL.draft]);
      await playing.toTheEnd();
      expect(await playing.caller([3_600, FRAMES.yes])).toEqual([STILL_CANNOT_TELL.draft]);
      expectNothingDone(call, 'four yeses');
    },
  );

  it('[T06] one that cuts the message off came too early, which counts towards the same two readings', async () => {
    const call = await questionSent('draft', { tracker: 'default' });
    const playing = new Playing(call);
    for (const time of [1, 2]) {
      await playing.upTo('over the question');
      expect(await playing.cutByVoice('Yes.'), `yes ${String(time)}`).toEqual(
        askedAgain('draft', time),
      );
    }
    await playing.upTo('over the question');
    expect(await playing.cutByVoice('Yes.')).toEqual([STILL_CANNOT_TELL.draft]);
    expectNothingDone(call, 'three yeses');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A stretch of speech that opens and never closes
 * ------------------------------------------------------------------------------------------ */

/**
 * How often the question is read again before the 45 seconds are up, with the real lines: the call
 * waits for as long as it takes to say them. An offer follows the line on how the request stands. The
 * limit of two readings itself is reached with a shorter question, in the tests of the call session.
 */
const READINGS_IN_TIME: Readonly<Record<Kind, number>> = { draft: 2, withdrawal: 1 };

describe.each(KINDS)('[T06] a %s on the real app: speech whose end is never reported', (kind) => {
  it.each([
    ['only its beginning is', false],
    ['the question is, and nothing after it', true],
  ])(
    '[T06] %s: a silent caller hears that it could not be confirmed and the question again, no more than twice, and then that the time is up; nothing is done',
    async (_title, questionHeard) => {
      const call = await questionSent(kind);
      const { world, caller } = call;
      if (questionHeard) await new Playing(call).toTheEndOfTheQuestion();
      else await caller.relay.startPlaying({ pass: (ms) => world.pass(ms) });
      await world.pass(LIFETIME_MS);
      expect(caller.heard()).toEqual([
        ...Array.from({ length: READINGS_IN_TIME[kind] }, () => [
          COULD_NOT_CONFIRM[kind],
          QUESTIONS[kind],
        ]).flat(),
        TIME_IS_UP[kind],
      ]);
      expectNothingDone(call, 'the silence');
    },
  );
});
