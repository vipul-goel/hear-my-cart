import { describe, expect, it } from 'vitest';

import { createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  prompt,
  sentencesOf,
} from '../playback/test-support.js';
import { MAX_UNCERTAIN_READINGS, REPLAY_HOLD_LIMIT_MS } from '../types.js';
import { WINDOW_AT_LEAST_MS } from './certainly-after.js';
import {
  FIRST_PIECE,
  GIVEN_UP,
  GUARD_MS,
  PLAYED,
  READBACK,
  TOO_EARLY,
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
 * and the caller only has to let it finish. On one that never can, the caller hears before long that
 * nothing can come of it.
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
      while (pending(h) !== null) {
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
