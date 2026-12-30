import { RequestIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  prompt,
  sentencesOf,
} from '../playback/test-support.js';
import {
  MAX_UNCERTAIN_READINGS,
  REPLAY_HOLD_LIMIT_MS,
  type ConfirmationRequest,
} from '../types.js';
import { WINDOW_AT_LEAST_MS } from './certainly-after.js';
import {
  FIRST_PIECE,
  GIVEN_UP,
  GUARD_MS,
  PLAYED,
  READBACK,
  TOO_EARLY,
  UNCERTAIN,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  pending,
  questionEnds,
  restMs,
  spokenForMs,
  type CallHarness,
  type Played,
} from './test-support.js';

/*
 * A caller who answers before the question has been said to its end, and one who makes a sound before
 * answering, as the platform sends it to a call (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06). On a call that can tell what became of its question, every such yes gets the question again,
 * and the caller only has to let it finish: whether the platform cuts the message off for that yes, or
 * goes on with it. On one that never can, the caller hears before long that nothing can come of it.
 */

/** Where in what the call says the caller's voice cuts in. `lines` were sent last. */
const CUTS: readonly {
  readonly where: string;
  readonly cut: (h: CallHarness, lines: readonly string[]) => void;
}[] = [
  {
    where: 'before any of it was heard',
    cut: (h) => {
      h.scheduler.advanceBy(150);
      h.hear(CALLER_ON);
      h.scheduler.advanceBy(2);
      h.hear(INTERRUPT);
    },
  },
  {
    where: 'in its first words',
    cut: (h, [first = '']) => {
      h.scheduler.advanceBy(300);
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(400);
      h.hear(CALLER_ON, ...cutOff(first.split(' ').slice(0, 2).join(' ')));
    },
  },
  {
    where: 'in its last words',
    cut: (h, lines) => {
      const pieces = lines.flatMap(sentencesOf);
      h.scheduler.advanceBy(300);
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(1_500);
      h.hear(...pieces.slice(0, -1).map(piece));
      h.scheduler.advanceBy(300);
      h.hear(CALLER_ON, ...cutOff(pieces.at(-1)?.split(' ')[0]));
    },
  },
];
const IN_TURN = { where: 'at another place each time', cut: null };

/**
 * More yeses than fit into the time of one confirmation: the words of each take 600 ms here, which
 * makes at most 75 in 45 seconds.
 */
const MOST_ROUNDS = 100;

/** The words come once the caller has said them. */
function saysYes(h: CallHarness): void {
  h.scheduler.advanceBy(spokenForMs('yes'));
  h.hear(CALLER_OFF, prompt('yes'));
  h.send();
}

/** A call whose question has just been sent. */
function asked(track: Parameters<typeof harness>[0]): CallHarness {
  const h = harness(track);
  h.ask();
  h.send();
  expect(h.fresh()).toEqual([READBACK]);
  return h;
}

/** What the flow was told but the reports that the caller is active. */
const told = (h: CallHarness): string[] => h.told.filter((what) => what !== 'caller active');

describe('[T06] a caller who says yes over the question each time', () => {
  it.each([...CUTS, IN_TURN])(
    '[T06] $where, on a call whose tracker tells of its lines: the question is asked again every time until the time is up, and never that nothing can come of it',
    ({ cut }) => {
      const h = asked(eventTracker);
      let lines: readonly string[] = [READBACK];
      let yeses = 0;
      for (let round = 0; pending(h) !== null; round += 1) {
        // A question that never ran out would otherwise hang the test on a fake clock.
        if (round === MOST_ROUNDS) {
          throw new Error(`The question still waits. Said last: ${lines.join(' ')}`);
        }
        (cut ?? CUTS[yeses % CUTS.length]?.cut)?.(h, lines);
        if (pending(h) === null) break;
        expect(pending(h), 'the question is cut off').toMatchObject({ reading: false });
        saysYes(h);
        if (pending(h) === null) break;
        yeses += 1;
        lines = h.fresh();
        expect(lines, `for yes ${String(yeses)}`).toEqual([TOO_EARLY, READBACK]);
      }
      expect(yeses, 'far more than the limit').toBeGreaterThan(4 * MAX_UNCERTAIN_READINGS);
      expect(told(h).slice(0, yeses)).toEqual(
        Array.from({ length: yeses }, () => 'answer not-armed'),
      );
      expect(h.told).toContain('expired');
      expect(h.told).not.toContain('consented');
      h.scheduler.advanceBy(60_000);
      expect(h.fresh()).not.toContain(GIVEN_UP);
    },
  );

  it('[T06] and once that caller lets it finish, a yes counts', () => {
    const h = asked(eventTracker);
    let lines: readonly string[] = [READBACK];
    for (let yes = 0; yes < 3 * MAX_UNCERTAIN_READINGS; yes += 1) {
      CUTS[yes % CUTS.length]?.cut(h, lines);
      saysYes(h);
      lines = h.fresh();
      expect(lines).toEqual([TOO_EARLY, READBACK]);
    }
    h.scheduler.advanceBy(300);
    h.hear(...playedOut(...lines));
    h.scheduler.advanceBy(GUARD_MS + WELL_AFTER_MS);
    h.hear(CALLER_ON);
    saysYes(h);
    expect(told(h).slice(-2)).toEqual(['consented', 'answer consented']);
  });

  it.each([...CUTS, IN_TURN])(
    '[T06] $where, on a call whose tracker never tells of a line: the question is asked again twice, and then the caller hears that nothing can come of it, at every further yes',
    ({ cut }) => {
      const h = asked(() => createFailClosedPlaybackTracker());
      let lines: readonly string[] = [READBACK];
      const heard: (readonly string[])[] = [];
      for (let yes = 0; yes < MAX_UNCERTAIN_READINGS + 3; yes += 1) {
        (cut ?? CUTS[yes % CUTS.length]?.cut)?.(h, lines);
        saysYes(h);
        lines = h.fresh();
        heard.push(lines);
      }
      expect(heard).toEqual([
        ...Array.from({ length: MAX_UNCERTAIN_READINGS }, () => [TOO_EARLY, READBACK]),
        ...Array.from({ length: 3 }, () => [GIVEN_UP]),
      ]);
      expect(new Set(told(h))).toEqual(new Set(['answer not-armed']));
      // Nothing is read by itself any more, and the request runs out.
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 3);
      expect(h.fresh()).toEqual([]);
      h.scheduler.advanceBy(60_000);
      expect(h.told.at(-1)).toBe('expired');
      expect(h.fresh()).toEqual([]);
    },
  );
});

/**
 * The platform's side of a call whose speech goes on while the caller speaks: whatever is sent while a
 * stretch plays is said in it, after what is still to be said.
 */
interface Platform {
  /** These lines were sent. */
  takes(lines: readonly string[]): void;
  /** Goes on until so many sentences are left, of which the first is being said then. */
  saysUntilLeft(sentences: number): void;
  /** The voice of the caller cuts off what is left. */
  cutsOff(): void;
  /** Says what is left, and the stretch ends by itself. */
  finishes(): void;
}

function platformOf(h: CallHarness, lines: readonly string[]): Platform {
  let left = lines.flatMap(sentencesOf);
  let open = false;
  const platform: Platform = {
    takes(more) {
      left.push(...more.flatMap(sentencesOf));
    },
    saysUntilLeft(sentences) {
      if (!open) {
        h.scheduler.advanceBy(300);
        h.hear(SPEECH_ON);
        open = true;
      }
      const now = left.slice(0, Math.max(0, left.length - sentences));
      left = left.slice(now.length);
      for (const words of now) {
        h.scheduler.advanceBy(400);
        h.hear(piece(words));
      }
    },
    cutsOff() {
      h.hear(CALLER_ON, ...(open ? cutOff(left[0]?.split(' ')[0] ?? '') : [INTERRUPT]));
      left = [];
      open = false;
    },
    finishes() {
      platform.saysUntilLeft(0);
      h.hear(SPEECH_OFF);
      open = false;
    },
  };
  return platform;
}

describe('[T06] a caller who says yes over the message, which goes on all the same', () => {
  const REQUESTS: readonly Partial<ConfirmationRequest>[] = [
    {},
    { subject: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') } },
  ];

  /** Where the yes comes in what the platform has to say. The question and a sentence end it. */
  const PLACES: readonly {
    readonly place: string;
    readonly reach: (h: CallHarness, platform: Platform) => void;
  }[] = [
    {
      place: 'before the first sound of it',
      reach: (h) => {
        h.scheduler.advanceBy(150);
      },
    },
    {
      place: 'over whatever is being said',
      reach: (_, platform) => {
        platform.saysUntilLeft(Infinity);
      },
    },
    {
      place: 'over its question',
      reach: (_, platform) => {
        platform.saysUntilLeft(2);
      },
    },
    {
      place: 'over the sentence after its question',
      reach: (_, platform) => {
        platform.saysUntilLeft(1);
      },
    },
    {
      place: 'after its last words, before the end of the speech is reported',
      reach: (_, platform) => {
        platform.saysUntilLeft(0);
      },
    },
  ];

  /** How the platform tells of the yes. */
  const WAYS: readonly {
    readonly way: string;
    readonly says: (h: CallHarness, platform: Platform, round: number) => void;
  }[] = [
    {
      way: 'told by its words alone',
      says: (h) => {
        h.scheduler.advanceBy(spokenForMs('yes'));
        h.hear(prompt('yes'));
      },
    },
    {
      way: 'told with when the caller spoke',
      says: (h) => {
        h.hear(CALLER_ON);
        h.scheduler.advanceBy(spokenForMs('yes'));
        h.hear(CALLER_OFF, prompt('yes'));
      },
    },
    ...[1, 2, 3].map((ms) => ({
      way: `with an unfinished prompt ${String(ms)} ms before its words`,
      says: (h: CallHarness): void => {
        h.scheduler.advanceBy(spokenForMs('yes'));
        h.hear(prompt('Yes', false));
        h.scheduler.advanceBy(ms);
        h.hear(prompt('yes'));
      },
    })),
    {
      way: 'and is cut off after all every second time',
      says: (h, platform, round) => {
        if (round % 2 === 1) platform.cutsOff();
        h.scheduler.advanceBy(spokenForMs('yes'));
        h.hear(CALLER_OFF, prompt('yes'));
      },
    },
  ];
  type Place = (typeof PLACES)[number];
  type Way = (typeof WAYS)[number];
  const CASES = PLACES.flatMap((place) => WAYS.map((way) => ({ ...place, ...way })));

  /** The question was sent, and the platform is about to say it. */
  const begun = (request: Partial<ConfirmationRequest>): [CallHarness, Platform] => {
    const h = harness(eventTracker);
    h.ask(request);
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    return [h, platformOf(h, [READBACK])];
  };

  /** One yes there. False when the time of the question was up before its words came. */
  const saysYesThere = (
    [h, platform]: [CallHarness, Platform],
    { reach, says }: Pick<Place, 'reach'> & Pick<Way, 'says'>,
    round: number,
  ): boolean => {
    reach(h, platform);
    says(h, platform, round);
    if (pending(h) === null) return false;
    h.send();
    const lines = h.fresh();
    expect(lines, `for yes ${String(round + 1)}`).toEqual([TOO_EARLY, READBACK]);
    platform.takes(lines);
    return true;
  };

  it.each(CASES)(
    '[T06] $place, $way: the caller hears that it came too early and the question again, every time until the time is up',
    (yes) => {
      for (const request of REQUESTS) {
        const call = begun(request);
        const [h] = call;
        let yeses = 0;
        while (saysYesThere(call, yes, yeses)) {
          yeses += 1;
          // A question that never ran out would otherwise hang the test on a fake clock.
          if (yeses === MOST_ROUNDS) throw new Error('The question still waits.');
        }
        expect(yeses, 'far more than the limit').toBeGreaterThan(4 * MAX_UNCERTAIN_READINGS);
        expect(told(h).slice(0, yeses + 1)).toEqual([
          ...Array.from({ length: yeses }, () => 'answer not-armed'),
          'expired',
        ]);
        h.scheduler.advanceBy(60_000);
        expect(h.fresh()).toEqual([]);
        expect(h.told).not.toContain('consented');
      }
    },
  );

  it.each(CASES)(
    '[T06] $place, $way: once the caller lets the new reading finish, a plain yes or a 1 sends exactly once',
    (yes) => {
      for (const request of REQUESTS) {
        for (const times of [1, 3, 4, 7]) {
          for (const answer of ['yes', '1'] as const) {
            const call = begun(request);
            const [h, platform] = call;
            for (let round = 0; round < times; round += 1) {
              expect(saysYesThere(call, yes, round)).toBe(true);
            }
            platform.finishes();
            expect(pending(h)).toMatchObject({ state: 'reading', reading: true });
            h.scheduler.advanceBy(GUARD_MS);
            const earlier = told(h);
            expect(earlier).toEqual(Array.from({ length: times }, () => 'answer not-armed'));
            expect(pending(h)?.state).toBe('armed');

            if (answer === 'yes') {
              h.scheduler.advanceBy(WELL_AFTER_MS);
              h.hear(CALLER_ON);
              saysYes(h);
            } else {
              h.hear(keyPress('1'));
            }
            expect(told(h).slice(times)).toEqual([
              'consented',
              answer === 'yes' ? 'answer consented' : 'key consented',
            ]);
            expect(pending(h)).toBeNull();

            h.scheduler.advanceBy(WELL_AFTER_MS);
            h.hear(keyPress('1'), CALLER_ON);
            saysYes(h);
            h.scheduler.advanceBy(60_000);
            expect(told(h).filter((what) => what === 'consented')).toHaveLength(1);
            expect(h.fresh()).toEqual([]);
          }
        }
      }
    },
  );

  it('[T06] the words of such a yes do not count when they come after the message, however late', () => {
    for (const request of REQUESTS) {
      for (const wordsAfterMs of [0, GUARD_MS - 1, GUARD_MS, 1_000, 3_120, 4_500]) {
        const [h, platform] = begun(request);
        platform.saysUntilLeft(1);
        h.hear(CALLER_ON);
        platform.finishes();
        h.scheduler.advanceBy(wordsAfterMs);
        h.hear(CALLER_OFF, prompt('yes'));
        h.send();
        expect(told(h)).toEqual([
          wordsAfterMs < GUARD_MS ? 'answer not-armed' : 'answer began-early',
        ]);
        expect(h.fresh(), `${String(wordsAfterMs)} ms after it`).toEqual([TOO_EARLY, READBACK]);
      }
    }
  });
});

describe('[T06] speech that begins and is never seen to end', () => {
  /**
   * The question is being said, as far as the platform tells for the rest of the call. It lasts for
   * long enough here to see all that a silence can come to.
   */
  const LASTS_SECONDS = 120;
  const neverEnds = (): CallHarness => {
    const h = harness(eventTracker);
    h.ask({ expiresAt: h.scheduler.now() + LASTS_SECONDS * 1_000 });
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(300);
    h.hear(SPEECH_ON, piece(FIRST_PIECE));
    return h;
  };
  /** What a caller who says nothing hears in so many seconds: what was said at once goes together. */
  const heardInSilence = (h: CallHarness, seconds: number): string[][] => {
    const heard: string[][] = [];
    for (let second = 0; second < seconds; second += 1) {
      h.scheduler.advanceBy(1_000);
      const lines = h.fresh();
      if (lines.length > 0) heard.push(lines);
    }
    return heard;
  };
  const DOUBTS = Array.from({ length: MAX_UNCERTAIN_READINGS }, () => [UNCERTAIN, READBACK]);

  it('[T06] a silent caller hears that it cannot be told and the question again, up to the limit, and then that nothing can come of it', () => {
    const h = neverEnds();
    expect(heardInSilence(h, LASTS_SECONDS)).toEqual([...DOUBTS, [GIVEN_UP]]);
    expect(told(h)).toEqual(['expired']);
  });

  it('[T06] a yes over it takes nothing from that limit, and once the call has given up it gets what it got before', () => {
    for (const yeses of [1, MAX_UNCERTAIN_READINGS + 1]) {
      const h = neverEnds();
      for (let yes = 0; yes < yeses; yes += 1) {
        h.hear(CALLER_ON);
        saysYes(h);
        expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
      }
      expect(heardInSilence(h, LASTS_SECONDS / 2)).toEqual([...DOUBTS, [GIVEN_UP]]);

      for (let yes = 0; yes < 3; yes += 1) {
        h.hear(CALLER_ON);
        saysYes(h);
        expect(h.fresh()).toEqual([GIVEN_UP]);
      }
      expect(told(h)).toEqual([
        ...Array.from({ length: yeses }, () => 'answer not-armed'),
        ...Array.from({ length: 3 }, () => 'answer uncertain'),
      ]);
    }
  });

  it('[T06] a 1 over it is told that it cannot be told, every time, with a yes over it before or not', () => {
    for (const yeses of [0, 1, 4]) {
      const h = neverEnds();
      for (let yes = 0; yes < yeses; yes += 1) {
        h.hear(CALLER_ON);
        saysYes(h);
        expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
      }
      for (let press = 0; press < MAX_UNCERTAIN_READINGS + 3; press += 1) {
        h.scheduler.advanceBy(500);
        h.hear(keyPress('1'));
        h.send();
        expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
      }
      expect(told(h).slice(yeses)).toEqual(
        Array.from({ length: MAX_UNCERTAIN_READINGS + 3 }, () => 'key reprompted'),
      );
    }
  });

  it('[T06] a yes after a key over it is in doubt until the platform has reported the whole cut-off, and came too early after that', () => {
    const during = neverEnds();
    during.hear(keyPress('1'));
    during.send();
    expect(during.fresh()).toEqual([UNCERTAIN, READBACK]);
    during.hear(prompt('yes'));
    during.send();
    expect(during.fresh()).toEqual([UNCERTAIN, READBACK]);

    const later = neverEnds();
    later.hear(keyPress('1'));
    later.send();
    expect(later.fresh()).toEqual([UNCERTAIN, READBACK]);
    later.hear(...cutOff('Press'));
    later.hear(CALLER_ON);
    saysYes(later);
    expect(later.fresh()).toEqual([TOO_EARLY, READBACK]);
    for (const h of [during, later]) expect(h.told).not.toContain('consented');
  });
});

describe('[T06] a sound of the caller that no words follow belongs to the next words', () => {
  /** The question is being said. What the caller does comes before a yes to it could count. */
  const said = (): CallHarness => {
    const h = harness(eventTracker);
    h.asking();
    return h;
  };
  /** Long after anything before it, the caller says yes, and the platform tells when it began. */
  const yes = (h: CallHarness): void => {
    h.scheduler.advanceBy(WELL_AFTER_MS);
    h.hear(CALLER_ON);
    saysYes(h);
  };
  /** The question was cut off. Nothing more comes of the caller, and it is read again to its end. */
  const readAgain = (h: CallHarness): void => {
    expect(pending(h)).toMatchObject({ state: 'reading', reading: false });
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(300);
    h.hear(...playedOut(READBACK));
  };
  /** Some time after the guard window, when a 1 counts already, and a yes begun then does not yet. */
  const SOON_AFTER_GUARD_MS = GUARD_MS + WINDOW_AT_LEAST_MS / 2;
  const SOUNDS: readonly {
    readonly sound: string;
    readonly make: (h: CallHarness, played: Played) => void;
  }[] = [
    {
      sound: 'a cough in the last words of the question',
      make: (h, played) => {
        h.hear(CALLER_ON, CALLER_OFF);
        questionEnds(h, played);
      },
    },
    {
      sound: 'a cough right after the question',
      make: (h, played) => {
        questionEnds(h, played);
        h.scheduler.advanceBy(GUARD_MS - 100);
        h.hear(CALLER_ON, CALLER_OFF);
      },
    },
    {
      sound: 'a cough just before a yes could count',
      make: (h, played) => {
        questionEnds(h, played);
        h.scheduler.advanceBy(SOON_AFTER_GUARD_MS);
        h.hear(CALLER_ON, CALLER_OFF);
      },
    },
    {
      sound: 'a "Yes" that never came to its end, begun just before a yes could count',
      make: (h, played) => {
        questionEnds(h, played);
        h.scheduler.advanceBy(SOON_AFTER_GUARD_MS);
        h.hear(CALLER_ON, prompt('Yes', false));
      },
    },
    {
      sound: 'a "Yes" that never came to its end, begun in the guard window, which cut it off',
      make: (h, played) => {
        questionEnds(h, played);
        h.scheduler.advanceBy(GUARD_MS - 100);
        h.hear(CALLER_ON, prompt('Yes', false));
        readAgain(h);
      },
    },
    {
      sound: 'a "Yes" that never came to its end, begun in the last words, which cut them off',
      make: (h, played) => {
        h.hear(CALLER_ON, prompt('Yes', false));
        questionEnds(h, played);
        readAgain(h);
      },
    },
    {
      sound: 'an interruption with no words, after which the question was read again',
      make: (h) => {
        h.hear(piece(FIRST_PIECE), CALLER_ON, ...cutOff('Press'), CALLER_OFF);
        readAgain(h);
      },
    },
  ];

  it.each(SOUNDS)(
    '[T06] $sound: the next yes counts as begun early and gets the question again; the yes after that counts',
    ({ make }) => {
      for (const played of PLAYED) {
        const h = said();
        make(h, played);
        h.scheduler.advanceBy(restMs(played) + GUARD_MS);
        expect(pending(h)?.state, played).toBe('armed');
        yes(h);
        expect(told(h), played).toEqual(['answer began-early']);
        const lines = h.fresh();
        expect(lines).toEqual([TOO_EARLY, READBACK]);
        h.scheduler.advanceBy(300);
        h.hear(...playedOut(...lines));
        h.scheduler.advanceBy(GUARD_MS);
        yes(h);
        expect(told(h).slice(1)).toEqual(['consented', 'answer consented']);
      }
    },
  );

  it('[T06] a sound made once a yes could count takes nothing from the next yes', () => {
    for (const played of PLAYED) {
      const h = said();
      questionEnds(h, played);
      h.scheduler.advanceBy(GUARD_MS + WINDOW_AT_LEAST_MS);
      h.hear(CALLER_ON, CALLER_OFF);
      yes(h);
      expect(told(h), played).toEqual(['consented', 'answer consented']);
    }
  });

  it('[T06] a 1 is not asked when anything began', () => {
    for (const played of PLAYED) {
      for (const { sound, make } of SOUNDS) {
        const h = said();
        make(h, played);
        h.scheduler.advanceBy(restMs(played) + GUARD_MS);
        h.hear(keyPress('1'));
        expect(told(h), `${sound}, ${played}`).toEqual(['consented', 'key consented']);
      }
    }
  });
});
