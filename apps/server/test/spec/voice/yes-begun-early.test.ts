import { describe, expect, it } from 'vitest';

import { callSpeaks, piecePlayed } from './consent-harness.js';
import {
  HANDED_OVER_MS,
  KINDS,
  OWN_MOMENT,
  SIGNS,
  WHOLE_END,
  WHOLE_MOMENT,
  YES_MS,
  ask,
  interrupt,
  key,
  played,
  playedJoined,
  sign,
  words,
  yes,
  type At,
  type SignName,
} from './yes-by-time-support.js';

/*
 * A yes that was begun before the caller had heard the question to its end never sends or withdraws
 * anything (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). The rule rests on one assumption:
 * from the beginning of an utterance to its words the platform needs no longer than 2,520 ms and
 * 600 ms for each spoken word. Every utterance here keeps to it, begins at a time that the test
 * knows and the call does not, and is followed by its words as late as the assumption allows. Between
 * the two comes whatever a phone call can bring. Beside each order stands one in which a single
 * thing differs, and there the yes counts once.
 */

const kinds = KINDS.map((kind) => [kind] as const);

/** The last beginning that is too early: one millisecond before the moment. */
const LAST_EARLY = OWN_MOMENT - 1;
const LAST_WORDS = LAST_EARLY + YES_MS;
const FIRST_COUNTED = OWN_MOMENT + YES_MS;

/** A time at which the gate has armed and the words have not come. */
const ARMED = WHOLE_MOMENT + 100;

interface Order {
  readonly title: string;
  /** What comes between the beginning and the words. */
  readonly between: readonly At[];
}

/** What tells the call nothing of an earlier beginning, so that only the time of the words is left. */
const NOTHING_LOST: readonly Order[] = [
  { title: 'nothing at all', between: [] },
  { title: 'one later sound reported', between: [sign('speaking', ARMED)] },
  {
    title: 'two later sounds reported',
    between: [sign('speaking', WHOLE_END + 50), sign('stopped', ARMED), sign('speaking', ARMED)],
  },
  { title: 'a report only 2 ms', between: [sign('speaking', LAST_WORDS - 2)] },
  { title: 'a report that cannot be read', between: [sign('unreadable', ARMED)] },
  { title: 'unfinished words', between: [sign('partial', ARMED)] },
  { title: 'unfinished words marked "interim"', between: [sign('interim', ARMED)] },
  { title: 'unfinished words marked "start"', between: [sign('start', ARMED)] },
  {
    title: 'unfinished words in the last guard window',
    between: [sign('interim', WHOLE_END + 10), sign('interim', ARMED)],
  },
  { title: 'a final prompt that is empty', between: [words('', ARMED)] },
  { title: 'a final prompt with no word in it', between: [words('...', ARMED)] },
  {
    title: 'a final prompt with no word in it, and then a second sound',
    between: [words('...', ARMED), sign('speaking', ARMED + 50)],
  },
];

describe.each(kinds)(
  '[T06] a %s: a yes begun just before the moment, reported by nothing',
  (kind) => {
    it.each(NOTHING_LOST.map(({ title, between }) => [title, between] as const))(
      '[T06] with %s before its words, it does nothing',
      (_title, between) => {
        ask(kind)
          .run(...played(kind), ...between, yes(LAST_WORDS))
          .expectAskedAgain();
        ask(kind)
          .run(...played(kind), ...between, yes(FIRST_COUNTED))
          .expectOnce('with the words one millisecond later');
      },
    );

    it.each([
      ['the last instant of the question', 0],
      ['one second before the end of the question', -1_000],
    ])(
      '[T06] begun at %s, with its words as late as they can be, it does nothing',
      (_when, begun) => {
        const at = begun + YES_MS;
        for (const between of [[], [sign('speaking', ARMED)]].filter((signs) =>
          signs.every((each) => each.at < at),
        )) {
          ask(kind)
            .run(...played(kind), ...between, yes(at))
            .expectNothing();
        }
        ask(kind)
          .run(...played(kind), yes(FIRST_COUNTED))
          .expectOnce('begun after the moment');
      },
    );
  },
);

describe.each(kinds)('[T06] a %s: a yes whose early beginning was reported', (kind) => {
  const BEGUN: readonly (readonly [string, number])[] = [
    ['over the question', -1],
    ['as the question ends', 0],
    ['just before the moment', LAST_EARLY],
    ['with the moment', OWN_MOMENT],
  ];

  it.each(BEGUN)(
    '[T06] reported %s, it does nothing, and a second sound changes nothing',
    (_when, begun) => {
      const between: readonly (readonly At[])[] = [
        [],
        [sign('speaking', ARMED)],
        [sign('stopped', ARMED), sign('speaking', ARMED + 50)],
        [sign('interim', ARMED)],
        [sign('start', ARMED)],
        [words('', ARMED)],
        [words('...', ARMED), sign('speaking', ARMED + 50)],
      ];
      for (const rest of between) {
        ask(kind)
          .run(...played(kind), sign('speaking', begun), ...rest, yes(begun + YES_MS))
          .expectNothing();
        // The words come later than the platform should need. The early sign is still enough.
        ask(kind)
          .run(...played(kind), sign('speaking', begun), ...rest, yes(FIRST_COUNTED + 500))
          .expectNothing('with later words');
        ask(kind)
          .run(...played(kind), ...rest, yes(FIRST_COUNTED + 500))
          .expectOnce('without the early sign');
      }
    },
  );
});

describe.each(kinds)('[T06] a %s: other words before the yes', (kind) => {
  /** "Um" and "yes" were both begun early, and each came as a final prompt of its own. */
  const um = words('Um.', ARMED);

  it('[T06] "um" as a final prompt of its own takes the early sign with it, and the yes after it does nothing', () => {
    ask(kind)
      .run(...played(kind), sign('speaking', LAST_EARLY), um, yes(LAST_WORDS))
      .expectNothing();
  });

  it.each(['speaking', 'interim', 'start'] as const satisfies readonly SignName[])(
    '[T06] nor when a second report ("%s") after "um" looks like the beginning of the yes, even with words that have their time',
    (name) => {
      const second = sign(name, ARMED + 50);
      for (const at of [LAST_WORDS, FIRST_COUNTED]) {
        ask(kind)
          .run(...played(kind), sign('speaking', LAST_EARLY), um, second, yes(at))
          .expectNothing();
      }
      ask(kind)
        .run(...played(kind), second, yes(FIRST_COUNTED))
        .expectOnce('without "um" and the early sign');
    },
  );

  it('[T06] "um" less than 2,520 ms before the first sign of the yes makes it uncertain, and 2,520 ms before does not', () => {
    const next = ARMED + HANDED_OVER_MS;
    ask(kind)
      .run(...played(kind), um, sign('speaking', next - 1), yes(next + 1_000))
      .expectNothing();
    ask(kind)
      .run(...played(kind), um, sign('speaking', next), yes(next + 1_000))
      .expectOnce();
  });

  it('[T06] the same is counted to the words when no sign came', () => {
    const next = ARMED + HANDED_OVER_MS;
    ask(kind)
      .run(...played(kind), um, yes(next - 1))
      .expectNothing();
    ask(kind)
      .run(...played(kind), um, yes(next))
      .expectOnce();
  });

  it('[T06] the first of two sentences, begun early, came long after the moment: it proves nothing about the yes after it', () => {
    // One utterance of two sentences: begun early, and handed over one sentence after the other.
    for (const [first, second] of [
      [ARMED, LAST_WORDS],
      [FIRST_COUNTED, FIRST_COUNTED + 600],
    ] as const) {
      ask(kind)
        .run(...played(kind), sign('speaking', LAST_EARLY), words('I see.', first), yes(second))
        .expectNothing();
    }
    ask(kind)
      .run(...played(kind), yes(FIRST_COUNTED + 600))
      .expectOnce('without the first sentence');
  });

  it('[T06] a final prompt with no word in it takes no early sign with it', () => {
    for (const empty of ['', '...']) {
      ask(kind)
        .run(
          ...played(kind),
          sign('speaking', LAST_EARLY),
          words(empty, ARMED),
          sign('speaking', ARMED + 50),
          yes(FIRST_COUNTED),
        )
        .expectNothing();
      ask(kind)
        .run(...played(kind), words(empty, ARMED), sign('speaking', ARMED + 50), yes(FIRST_COUNTED))
        .expectOnce('without the early sign');
    }
  });
});

describe.each(kinds)('[T06] a %s: a key between the beginning and the words', (kind) => {
  it.each([
    ['in the last guard window', WHOLE_END + 100],
    ['after the gate armed', ARMED],
  ])('[T06] a 5 %s: the yes begun early does nothing', (_when, at) => {
    for (const early of [[], [sign('speaking', LAST_EARLY)]]) {
      ask(kind)
        .run(...played(kind), ...early, key('5', at), yes(LAST_WORDS))
        .expectNothing();
    }
    ask(kind)
      .run(...played(kind), yes(FIRST_COUNTED))
      .expectOnce('without the key, begun after the moment');
  });
});

describe.each(kinds)('[T06] a %s: only the end of the whole message is known', (kind) => {
  // The gate arms with the moment here, so the caller has begun over the message or right after it.
  const early = WHOLE_MOMENT - 1;
  const inTime = WHOLE_MOMENT + YES_MS;

  it.each([
    ['nothing', []],
    ['a sound', [sign('speaking', WHOLE_MOMENT + 400)]],
    ['unfinished words', [sign('interim', WHOLE_MOMENT + 400)]],
    ['an empty final prompt', [words('', WHOLE_MOMENT + 400)]],
  ] as const)(
    '[T06] with %s between, a yes begun just before the moment does nothing',
    (_title, between) => {
      ask(kind)
        .run(...playedJoined(kind), ...between, yes(early + YES_MS))
        .expectAskedAgain();
      ask(kind)
        .run(...playedJoined(kind), ...between, yes(inTime))
        .expectOnce('with the words one millisecond later');
    },
  );

  it('[T06] a yes begun over the sentence after the question does nothing there either', () => {
    ask(kind)
      .run(...playedJoined(kind), yes(WHOLE_END - 100 + YES_MS))
      .expectAskedAgain();
  });
});

/** Every test of a walk runs the same walks: numbers from a seed, never from the clock. */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed * 7_919 + 104_729;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

describe.each(kinds)('[T06] a %s: many orders of events', (kind) => {
  const WALKS = 1_500;

  /** What can come between, at a time in between. A yes alone gives consent, so no 1 is among them. */
  const EVENTS: readonly ((at: number) => At)[] = [
    ...(Object.keys(SIGNS) as SignName[]).map((name) => (at: number) => sign(name, at)),
    (at) => words('', at),
    (at) => words('...', at),
    (at) => words('Um.', at),
    (at) => words('I see.', at),
    (at) => key('5', at),
    (at) => interrupt(at),
    (at) => ({ at, frame: callSpeaks('off') }),
    (at) => ({ at, frame: piecePlayed('Something quite different.') }),
    (at) => ({ at, frame: { type: 'error', description: 'Made-up error' } }),
  ];

  interface Walk {
    readonly between: readonly At[];
    readonly wordsAt: number;
  }

  function walk(seed: number): Walk {
    const below = numbersFrom(seed);
    const begun = LAST_EARLY - below(seed % 2 === 0 ? 300 : 900);
    const wordsAt = begun + YES_MS - (seed % 3 === 0 ? below(400) : 0);
    const reported = below(4) === 0 ? [sign('speaking', begun)] : [];
    const count = below(5);
    const between = Array.from({ length: count }, () => {
      const make = EVENTS[below(EVENTS.length)];
      if (make === undefined) throw new Error('No such event.');
      // Mostly after the message, where the events leave the reading whole.
      const from = below(5) === 0 ? begun : WHOLE_END;
      return make(from + below(wordsAt - from));
    });
    return { between: [...reported, ...between], wordsAt };
  }

  const walks = Array.from({ length: WALKS }, (_, index) => walk(index + 1));

  it('[T06] a yes begun before the moment never sends or withdraws anything, whatever comes between', () => {
    for (const [index, { between, wordsAt }] of walks.entries()) {
      const call = ask(kind).run(...played(kind), ...between, yes(wordsAt));
      expect(call.consents(), `walk ${String(index + 1)}`).toBe(0);
      call.to(wordsAt + 8_000);
      expect(call.consents(), `walk ${String(index + 1)}, in the silence after it`).toBe(0);
    }
  });

  it('[T06] in the same orders a yes whose words come in good time counts, once each, in many of them', () => {
    let counted = 0;
    for (const { between } of walks) {
      const call = ask(kind).run(...played(kind), ...between, yes(WHOLE_MOMENT + 2 * YES_MS));
      expect(call.consents()).toBeLessThanOrEqual(1);
      counted += call.consents();
    }
    expect(counted).toBeGreaterThan(WALKS / 5);
  });
});
