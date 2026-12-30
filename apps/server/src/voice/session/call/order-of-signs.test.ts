import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  keyPress,
  piece,
  playedOut,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import { SPEECH_PER_WORD_MS, WORDS_HANDED_OVER_MS } from './certainly-after.js';
import { createOpenSpeech, type EndedSpeech } from './open-speech.js';
import { SILENCE_MS } from './silence.js';
import {
  GUARD_MS,
  LAST_PIECE,
  PLAYED,
  READBACK,
  TOO_EARLY,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  later,
  pending,
  questionEnds,
  spokenForMs,
  type CallHarness,
} from './test-support.js';

/*
 * In which order the platform reports what the caller says, and what becomes of words that were begun
 * too early: a yes before the end of the question and the guard window after it (docs/FEATURES.md,
 * section 6.5; docs/TEST_PLAN.md, T06), or a sentence before the link (section 8 "Before pairing";
 * T15). In every order played here they do not count, as long as the platform keeps to the times that
 * the rules rely on. One of the tests at random shows what happens when it does not. The flow here
 * says nothing to other words and reports them as worked out at once, as the keypad test flow does, so
 * that nothing but the start of the yes stands against it.
 */

const unfinished = (turnState: string): Wire => ({
  type: 'prompt',
  voicePrompt: 'yes',
  last: false,
  turnState,
});

/** What comes after the words of the first sentence and well before those of the second. */
const AFTER_THE_FIRST: readonly {
  readonly sign: string;
  readonly wires: readonly Wire[];
}[] = [
  { sign: 'nothing', wires: [] },
  { sign: 'an unfinished prompt that is no start', wires: [unfinished('interim')] },
  { sign: 'an unfinished prompt with the start', wires: [unfinished('start')] },
  { sign: 'the event that the caller began to speak', wires: [CALLER_ON] },
];

/** Whether the second sentence was reported as begun before the words of the first one came. */
const REPORTED = [true, false] as const;

const CASES = AFTER_THE_FIRST.flatMap((after) =>
  REPORTED.map((reported) => ({
    ...after,
    reported,
    before: reported ? 'reported at once' : 'not reported',
  })),
);

const told = (h: CallHarness): string[] => h.told.filter((what) => what !== 'caller active');

describe('[T06] "um" and "yes", both begun before the guard window was over, whose words both come after it', () => {
  it.each(CASES)(
    '[T06] the start of the yes is $before, after the words of the first comes $sign, and "yes" comes 1.2 seconds after the window: nothing is sent',
    ({ reported, wires }) => {
      for (const played of PLAYED) {
        const h = harness(eventTracker);
        h.onSpeech = ({ turn }, session) => {
          session.gate.understood(turn);
        };
        h.asking();
        h.hear(CALLER_ON);
        later(h, [200, CALLER_OFF]);
        questionEnds(h, played);
        h.scheduler.advanceBy(GUARD_MS / 2);
        if (reported) h.hear(CALLER_ON);
        h.scheduler.advanceBy(GUARD_MS / 2);
        expect(pending(h)?.state).toBe(played === 'as one piece' ? 'armed' : 'reading');
        later(h, [500, prompt('um')]);
        expect(pending(h)?.state).toBe('armed');
        h.scheduler.advanceBy(10);
        h.hear(...wires);
        later(h, [690, CALLER_OFF], [0, prompt('yes')]);
        expect(told(h), played).not.toContain('consented');
      }
    },
  );
});

/** What the platform can report when the caller makes a second sound before the first words come. */
const SECOND_SOUND: readonly (readonly [string, Wire])[] = [
  ['the event that the caller began to speak', CALLER_ON],
  ['an unfinished prompt with the start', unfinished('start')],
];

describe('[T06] a yes begun before the guard window was over, of which the platform reports no start, and a second sound of the caller before its words come', () => {
  it.each(SECOND_SOUND)(
    '[T06] the second sound is reported by %s, and the yes comes 0.6 seconds after the window: it sends nothing',
    (_name, wire) => {
      for (const played of PLAYED) {
        const h = harness(eventTracker);
        h.asking();
        questionEnds(h, played);
        // The caller says the yes now, inside the guard window. Nothing reports that.
        h.scheduler.advanceBy(GUARD_MS);
        expect(pending(h)?.state).toBe(played === 'as one piece' ? 'armed' : 'reading');
        later(h, [400, wire], [200, prompt('yes')]);
        expect(told(h), played).not.toContain('consented');
      }
    },
  );
});

describe('[T15] a sentence begun before the link, of which the platform reports no start, and a second sound of the caller before its words come', () => {
  it.each(SECOND_SOUND)(
    '[T15] the second sound is reported by %s, and the words come 0.6 seconds after the link: the sentence stays out',
    (_name, wire) => {
      const h = harness(eventTracker);
      const marks: boolean[] = [];
      h.onSpeech = ({ begunBefore }) => void marks.push(begunBefore === true);
      // The caller says the sentence now, before the link. Nothing reports that.
      h.scheduler.advanceBy(500);
      h.session.input.speechStartsAfresh?.();
      later(h, [400, wire], [200, prompt('hello')]);
      expect(marks).toEqual([true]);
    },
  );
});

describe('[T06] a yes begun before the guard window was over, whose own start is reported late', () => {
  it.each(SECOND_SOUND)(
    '[T06] by %s, 400 ms after the window, with its words 1.9 seconds after it: nothing is sent',
    (_name, wire) => {
      for (const played of PLAYED) {
        const h = harness(eventTracker);
        h.asking();
        questionEnds(h, played);
        // The caller says the yes now, inside the guard window.
        h.scheduler.advanceBy(GUARD_MS);
        expect(pending(h)?.state).toBe(played === 'as one piece' ? 'armed' : 'reading');
        later(h, [400, wire], [1_500, prompt('yes')]);
        expect(told(h), played).toEqual(['answer start-unknown']);
        h.send();
        expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
      }
    },
  );
});

describe('[T15] a sentence begun before the link, whose own start is reported late', () => {
  it.each(SECOND_SOUND)(
    '[T15] by %s, 400 ms after the link, with its words 1.9 seconds after it: it stays out',
    (_name, wire) => {
      const h = harness(eventTracker);
      const marks: boolean[] = [];
      h.onSpeech = ({ begunBefore }) => void marks.push(begunBefore === true);
      // The caller says the sentence now, before the link.
      h.scheduler.advanceBy(500);
      h.session.input.speechStartsAfresh?.();
      later(h, [400, wire], [1_500, prompt('hello')]);
      expect(marks).toEqual([true]);
    },
  );
});

describe('[T15] a sentence with a number, begun 300 ms before the link, whose start is reported late', () => {
  it.each(SECOND_SOUND)(
    '[T15] by %s, 800 ms after the link, with the words "It is 121" 5.6 seconds after it: it stays out, since the number is spoken in five words',
    (_name, wire) => {
      const h = harness(eventTracker);
      const marks: boolean[] = [];
      h.onSpeech = ({ begunBefore }) => void marks.push(begunBefore === true);
      // The caller begins "It is one hundred and twenty one" now, 300 ms before the link.
      h.scheduler.advanceBy(300);
      h.session.input.speechStartsAfresh?.();
      later(h, [800, wire], [4_800, prompt('It is 121')]);
      expect(marks).toEqual([true]);
    },
  );
});

/** Final prompts that hold no word. */
const WORDLESS = ['', ' ', '...'] as const;

/** Whether, when and by what the platform reports the start of words begun before the moment. */
const REPORTS: readonly (readonly [string, readonly (readonly [number, Wire])[]])[] = [
  ['not reported', []],
  ...SECOND_SOUND.flatMap(([name, wire]) => [
    [`reported before the moment by ${name}`, [[-100, wire]]] as const,
    [`reported 400 ms after the moment by ${name}`, [[400, wire]]] as const,
  ]),
];

describe('[T06] [T15] words begun before the moment, and a final prompt without a word before they come', () => {
  /**
   * From 300 ms before the moment, when the caller begins to speak: the reports, a final prompt
   * without a word 2.5 seconds after the moment, and then the words.
   */
  function play(
    h: CallHarness,
    given: {
      readonly reports: readonly (readonly [number, Wire])[];
      readonly wordless: string;
      readonly words: string;
      readonly atMoment?: () => void;
    },
  ): void {
    const { reports, wordless, words, atMoment = () => undefined } = given;
    const steps: (readonly [number, () => void])[] = [
      [0, atMoment],
      ...[...reports, [2_500, prompt(wordless)] as const, [2_900, prompt(words)] as const].map(
        ([at, wire]) => [at, () => h.hear(wire)] as const,
      ),
    ];
    let now = -GUARD_MS;
    for (const [at, step] of steps.sort(([a], [b]) => a - b)) {
      h.scheduler.advanceBy(at - now);
      now = at;
      step();
    }
  }

  it.each(REPORTS)(
    '[T06] a yes begun in the guard window, its start %s, and its word 2.9 seconds after the moment: nothing is sent, and the question comes again',
    (_name, reports) => {
      for (const played of PLAYED) {
        for (const wordless of WORDLESS) {
          const h = harness(eventTracker);
          h.onSpeech = ({ turn }, session) => {
            session.gate.understood(turn);
          };
          h.asking();
          questionEnds(h, played);
          // The caller says the yes now. The moment is the end of the guard window after the question.
          play(h, { reports, wordless, words: 'yes' });
          expect(told(h), `${played}, ${JSON.stringify(wordless)}`).not.toContain('consented');
          h.send();
          expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
        }
      }
    },
  );

  it.each(REPORTS)(
    '[T15] a sentence begun before the link, its start %s, and its words 2.9 seconds after the link: it stays out',
    (_name, reports) => {
      for (const wordless of WORDLESS) {
        const h = harness(eventTracker);
        const marks: boolean[] = [];
        h.onSpeech = ({ text, begunBefore }) => {
          if (text === 'hello') marks.push(begunBefore === true);
        };
        const atMoment = (): void => h.session.input.speechStartsAfresh?.();
        play(h, { reports, wordless, words: 'hello', atMoment });
        expect(marks, JSON.stringify(wordless)).toEqual([true]);
      }
    },
  );
});

describe('[T06] a sound that brought no words, and then a yes', () => {
  /** The question is heard to its end, a sound is reported, and its final prompt has no word. */
  function soundOverTheEnd(): CallHarness {
    const h = harness(eventTracker);
    h.onSpeech = ({ turn }, session) => {
      session.gate.understood(turn);
    };
    h.asking();
    questionEnds(h, 'as one piece');
    later(h, [100, CALLER_ON], [100, CALLER_OFF], [GUARD_MS - 200, prompt('')]);
    expect(pending(h)?.state).toBe('armed');
    return h;
  }

  it('[T06] the sound began too early, and its sign is kept: the yes after it sends nothing once, and the one after the next question counts', () => {
    const h = soundOverTheEnd();
    later(h, [WELL_AFTER_MS, CALLER_ON], [spokenForMs('yes'), prompt('yes')]);
    expect(told(h)).toEqual(['speech', 'answer began-early']);
    h.send();
    expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);

    h.scheduler.advanceBy(300);
    h.hear(...playedOut(TOO_EARLY, READBACK));
    h.scheduler.advanceBy(GUARD_MS);
    later(h, [WELL_AFTER_MS, CALLER_ON], [spokenForMs('yes'), prompt('yes')]);
    expect(told(h).at(-1)).toBe('answer consented');
  });

  /** How long after this final prompt the call says something of its own accord, and what. */
  function saidAfter(words: string): readonly [afterMs: number, said: readonly string[]] {
    const h = harness(eventTracker);
    h.onSpeech = ({ turn }, session) => {
      session.gate.understood(turn);
    };
    h.reading();
    h.hear(piece(LAST_PIECE), SPEECH_OFF);
    h.scheduler.advanceBy(SILENCE_MS - 1_000);
    h.hear(prompt(words));
    for (let afterMs = 0; afterMs < 30_000; afterMs += 50) {
      const said = h.fresh();
      if (said.length > 0) return [afterMs, said];
      h.scheduler.advanceBy(50);
    }
    throw new Error('nothing was said');
  }

  it('[F08] a final prompt without a word is a turn like any other: the flow is handed it, a 1 is held until it is worked out, and the silence begins again', () => {
    const [afterMs, said] = saidAfter('hello');
    expect(afterMs).toBeGreaterThan(1_000);
    for (const wordless of WORDLESS) {
      const h = harness(eventTracker);
      h.reading();
      h.hear(piece(LAST_PIECE), SPEECH_OFF);
      h.scheduler.advanceBy(GUARD_MS);
      h.hear(prompt(wordless));
      expect(told(h), JSON.stringify(wordless)).toEqual(['speech']);
      h.hear(keyPress('1'));
      expect(told(h).at(-1), JSON.stringify(wordless)).toBe('key held');
      expect(saidAfter(wordless), JSON.stringify(wordless)).toEqual([afterMs, said]);
    }
  });
});

/** When the words of the first of the two come, from the moment on: before it, at it and after it. */
const FIRST_WORDS_AT = [-1_000, -200, 0, 300, 500, 1_500, 2_519];
/** The latest that words begun before the moment can come after it, by what the rule relies on. */
const latestWordsAt = (words: string): number =>
  WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * words.split(' ').length - 1;

/**
 * What the signs of two sentences say of the second, against the moment at which speech starts
 * afresh: whether it is marked, and when it began. Times are from that moment on.
 */
function secondOfTwo(given: {
  /** Whether the start of the second was reported as it began, before the moment. */
  readonly reported: boolean;
  readonly firstWordsAt: number;
  /** A sign after the words of the first, and whether it is a report of a start. */
  readonly sign?: { readonly at: number; readonly reportsStart: boolean };
  readonly wordsAt: number;
  readonly words: string;
}) {
  const clock = createFakeScheduler(1_000_000);
  const moment = clock.now() + 3_000;
  const until = (at: number): void => {
    clock.advanceBy(moment + at - clock.now());
  };
  const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
  const steps: (readonly [number, () => void])[] = [
    [-1_600, () => open.sign(true)],
    ...(given.reported ? [[-1_100, () => open.sign(true)] as const] : []),
    // Of two things at the same time, the one that stands first here comes first.
    [0, () => open.startsAfresh()],
    [given.firstWordsAt, () => void firsts.push(open.ended('um').begunBefore)],
    ...(given.sign === undefined
      ? []
      : [[given.sign.at, () => open.sign(given.sign?.reportsStart === true)] as const]),
  ];
  const firsts: boolean[] = [];
  for (const [at, step] of steps.sort(([a], [b]) => a - b)) {
    until(at);
    step();
  }
  until(given.wordsAt);
  const second = open.ended(given.words);
  return {
    firstMarked: firsts[0],
    secondMarked: second.begunBefore,
    began: second.began(moment),
  };
}

describe('[T06] [T15] two sentences begun before the moment, by when the words of the first come', () => {
  const WORDS = 'yes';

  it.each(FIRST_WORDS_AT)(
    '[T06] [T15] %i ms after it: the second is not taken as begun after it, whatever is reported in between, with its words at any time that the rule allows for them',
    (firstWordsAt) => {
      const signs = [10, 300, 1_000, 2_519].flatMap((gap) =>
        [true, false].map((reportsStart) => ({ at: firstWordsAt + gap, reportsStart })),
      );
      for (const reported of [true, false]) {
        for (const sign of [undefined, ...signs]) {
          const first = Math.max(0, firstWordsAt, sign?.at ?? 0) + 60;
          for (const wordsAt of [first, latestWordsAt(WORDS)]) {
            if (wordsAt < first) continue;
            const second = secondOfTwo({
              reported,
              firstWordsAt,
              ...(sign === undefined ? {} : { sign }),
              wordsAt,
              words: WORDS,
            });
            const name = JSON.stringify({ reported, sign, wordsAt });
            expect(second.began, name).not.toBe('after');
            expect(second.secondMarked, name).toBe(true);
          }
        }
      }
    },
  );

  it('[T15] at every millisecond from 0 to 2,519 for the words of the first, both are marked, with signs and without', () => {
    const words = 'is anybody there';
    for (let firstWordsAt = 0; firstWordsAt < 2_520; firstWordsAt += 1) {
      for (const reported of [true, false]) {
        for (const sign of [
          undefined,
          { at: firstWordsAt + 1, reportsStart: true },
          { at: firstWordsAt + 1, reportsStart: false },
          { at: firstWordsAt + 1_500, reportsStart: true },
        ]) {
          const both = secondOfTwo({
            reported,
            firstWordsAt,
            ...(sign === undefined ? {} : { sign }),
            wordsAt: latestWordsAt(words),
            words,
          });
          if (both.firstMarked !== true || !both.secondMarked) {
            expect.fail(JSON.stringify({ firstWordsAt, reported, sign, both }));
          }
        }
      }
    }
  });

  it.each([0, 300, 500, 1_500, 2_519])(
    '[T06] on a whole call, with the words of the first %i ms after the question and the guard window, and "yes" within the time that the rule takes for it: nothing is sent',
    (firstWordsAt) => {
      for (const [played, { wires }] of PLAYED.flatMap((how) =>
        AFTER_THE_FIRST.map((after) => [how, after] as const),
      )) {
        for (const gap of [10, 400]) {
          const wordsAt = Math.min(firstWordsAt + gap + 100, latestWordsAt('yes'));
          for (const secondWordsAt of [wordsAt, latestWordsAt('yes')]) {
            const h = harness(eventTracker);
            h.onSpeech = ({ turn }, session) => {
              session.gate.understood(turn);
            };
            h.asking();
            questionEnds(h, played);
            h.scheduler.advanceBy(GUARD_MS / 2);
            h.hear(CALLER_ON);
            h.scheduler.advanceBy(GUARD_MS / 2);
            later(h, [firstWordsAt, prompt('um')]);
            h.scheduler.advanceBy(gap);
            h.hear(...wires);
            later(h, [secondWordsAt - firstWordsAt - gap, prompt('yes')]);
            const name = `${played}, ${String(gap)}, ${String(secondWordsAt)}`;
            expect(h.told.join(), name).not.toContain('consented');
          }
        }
      }
    },
  );

  it('[T06] a sign 2,519 ms after the words of the first shows nothing, and with one 2,520 ms after them the next is known to be new, wherever the moment lies', () => {
    for (const firstWordsAt of FIRST_WORDS_AT) {
      for (const [gap, start] of [
        [2_519, 'unknown'],
        [2_520, 'after'],
      ] as const) {
        const second = secondOfTwo({
          reported: false,
          firstWordsAt,
          sign: { at: firstWordsAt + gap, reportsStart: true },
          wordsAt: 60_000,
          words: WORDS,
        });
        expect(second.began, `${String(firstWordsAt)}, ${String(gap)}`).toBe(start);
        expect(second.secondMarked).toBe(start !== 'after');
      }
    }
  });
});

describe('[T06] a report that comes late, after the words that it belongs to', () => {
  it.each(AFTER_THE_FIRST.slice(1))(
    '[T06] after other words of the caller comes $sign: it is taken as a sign of the next words, so a yes soon after them sends nothing, and the caller only has to answer the question that comes again',
    ({ wires }) => {
      const h = harness(eventTracker);
      h.onSpeech = ({ turn }, session) => {
        session.gate.understood(turn);
      };
      h.reading();
      h.hear(piece(LAST_PIECE), SPEECH_OFF);
      h.scheduler.advanceBy(GUARD_MS);
      later(h, [400, prompt('um')]);
      h.scheduler.advanceBy(10);
      h.hear(...wires);
      later(h, [3_000, CALLER_ON], [600, prompt('yes')]);
      expect(told(h)).toEqual(['speech', 'answer start-unknown']);
      h.send();
      expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);

      h.scheduler.advanceBy(300);
      h.hear(...playedOut(TOO_EARLY, READBACK));
      h.scheduler.advanceBy(GUARD_MS);
      later(h, [WELL_AFTER_MS, CALLER_ON], [spokenForMs('yes'), prompt('yes')]);
      expect(told(h).at(-1)).toBe('answer consented');
    },
  );
});

describe('[T06] an interruption by the caller’s voice, and then the unfinished prompt with the start', () => {
  const START = unfinished('start');

  it('[T06] over the question: the yes sends nothing, however late its words come', () => {
    for (const wordsAfterMs of [600, 3_100, 9_000]) {
      const h = harness(eventTracker);
      h.reading();
      h.hear(INTERRUPT, START);
      h.scheduler.advanceBy(wordsAfterMs);
      h.hear(prompt('yes'));
      expect(told(h), String(wordsAfterMs)).toHaveLength(1);
      expect(told(h)[0]).toMatch(/^answer (not-armed|uncertain)$/);
    }
  });

  it('[T06] once the question was heard and the guard window is over: nothing is sent, and the question comes again', () => {
    const h = harness(eventTracker);
    h.reading();
    h.hear(piece(LAST_PIECE), SPEECH_OFF);
    h.scheduler.advanceBy(GUARD_MS);
    later(h, [WELL_AFTER_MS, INTERRUPT], [10, START], [spokenForMs('yes'), prompt('yes')]);
    expect(told(h)).toHaveLength(1);
    expect(told(h)).not.toContain('consented');
    h.send();
    expect(h.fresh().at(-1)).toBe(READBACK);
  });

  it('[T06] [T15] the interruption is the first sign, and shows no start; the prompt after it makes none known for the first words after the link, and a yes that comes late enough needs none', () => {
    for (const first of [false, true]) {
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      open.startsAfresh();
      const moment = clock.now();
      clock.advanceBy(3_000);
      open.sign(first);
      clock.advanceBy(10);
      open.sign(true);
      clock.advanceBy(60_000);
      const ended = open.ended('yes');
      expect(ended.begunBefore).toBe(!first);
      expect(ended.began(moment)).toBe('after');
      // The interruption is a sign of the yes all the same: one too early is against it.
      expect(ended.began(moment + 3_000)).toBe('early');
    }
  });
});

describe('[F08] an unfinished prompt with a question that waits for a yes', () => {
  it('[F08] with the start as with any other turn state or none: the silence before the call asks for a yes or a no begins again', () => {
    for (const wire of [prompt('ye', false), ...['start', 'interim', 'end'].map(unfinished)]) {
      const h = harness(eventTracker);
      h.reading();
      h.hear(piece(LAST_PIECE), SPEECH_OFF);
      h.scheduler.advanceBy(SILENCE_MS - 1_000);
      h.hear(wire);
      h.scheduler.advanceBy(SILENCE_MS - 1);
      expect(h.fresh(), JSON.stringify(wire)).toEqual([]);
      h.scheduler.advanceBy(1);
      h.send();
      expect(h.fresh(), JSON.stringify(wire)).toHaveLength(1);
    }
  });
});

/*
 * A platform that keeps to what the rules rely on, and to nothing else. From the beginning of a
 * sentence to its words it takes less than 2,520 ms and 600 ms for each word that was transcribed,
 * and slow speech, a pause and a sound that is left out of the words are part of that. The words come
 * less than 2,520 ms after the end of the sentence, and before those of the next. When the caller
 * begins is reported at once, late, more than once, or never. A final prompt without a word can come
 * at any time.
 *
 * How long a sentence takes is drawn here from how it is spoken, numbers in full, and never from how
 * the rule counts its words.
 */
describe('[T06] [T15] any order of reports, at random', () => {
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }
  /** What callers say: as it is transcribed, and as it is spoken. */
  type Said = readonly (readonly [written: string, spoken: string])[];
  const PLAIN: Said = [
    ['Yes.', 'yes'],
    ['Um.', 'um'],
    ['Yes, please.', 'yes please'],
    ['Yes, send it.', 'yes send it'],
    ['How many packets are there?', 'how many packets are there'],
  ];
  const NUMBERS: Said = [
    ['It is 121.', 'it is one hundred and twenty one'],
    ['My code is 482156', 'my code is four eight two one five six'],
    ['482156', 'four lakh eighty two thousand one hundred and fifty six'],
    ['₹1,121.50', 'one thousand one hundred and twenty one rupees and fifty paise'],
    ['2.5 kg', 'two and a half kilograms'],
    ['999,999', 'nine hundred and ninety nine thousand nine hundred and ninety nine'],
  ];
  const spokenWords = (spoken: string): number => spoken.split(' ').length;

  /**
   * Calls of a platform that takes less than `handedOverMs`, and `perWordMs` for each word, from the
   * beginning of a sentence to its words, and less than `handedOverMs` from its end to them: how
   * often words were judged against a moment that they began after, how often they were taken so, and
   * each time they were taken so and had not.
   */
  function calls(given: {
    readonly handedOverMs?: number;
    readonly perWordMs?: number;
    readonly sentences?: Said;
    readonly seeds: number;
  }) {
    const {
      handedOverMs = WORDS_HANDED_OVER_MS,
      perWordMs = SPEECH_PER_WORD_MS,
      sentences = [...PLAIN, ...NUMBERS],
      seeds,
    } = given;
    let after = 0;
    let begunAfter = 0;
    const wrong: string[] = [];
    for (let seed = 1; seed <= seeds; seed += 1) {
      const random = seeded(seed);
      const between = (least: number, most: number): number =>
        Math.floor(least + random() * (most - least + 1));
      const pick = <T>(items: readonly T[]): T => items[between(0, items.length - 1)] as T;
      const clock = createFakeScheduler(1_000_000);
      const open = createOpenSpeech({ clock, guardMs: GUARD_MS });
      const events: { at: number; order: number; run: () => void }[] = [];
      const add = (at: number, run: () => void): void => {
        events.push({ at, order: events.length, run });
      };
      const judged: { readonly written: string; beganAt: number; readonly ended: EndedSpeech }[] =
        [];
      let now = clock.now() + between(500, 3_000);
      let lastWordsAt = 0;
      const wordless = (): void => {
        add(now + between(-500, 6_000), () => void open.ended(pick(WORDLESS)));
      };
      for (let count = between(2, 5); count > 0; count -= 1) {
        const [written, spoken] = pick(sentences);
        const beganAt = now;
        const longestMs = handedOverMs + perWordMs * spokenWords(spoken) - 1;
        const tookMs = random() < 0.3 ? longestMs : between(1, longestMs);
        const endedAt = beganAt + tookMs - between(0, Math.min(tookMs, handedOverMs) - 1);
        const wordsAt = Math.max(lastWordsAt, beganAt + tookMs);
        lastWordsAt = wordsAt;
        if (random() < 0.5) wordless();
        for (let reports = between(0, 3); reports > 0; reports -= 1) {
          const late = random() < 0.5 ? 0 : between(0, handedOverMs - 1);
          const reportsStart = random() < 0.8;
          add(beganAt + late, () => open.sign(reportsStart));
        }
        add(wordsAt, () => void judged.push({ written, beganAt, ended: open.ended(written) }));
        now = endedAt + (random() < 0.5 ? between(1, 800) : between(1, 6_000));
      }
      events.sort((a, b) => a.at - b.at || a.order - b.order);
      for (const { at, run } of events) {
        clock.advanceBy(at - clock.now());
        run();
      }
      for (const { written, beganAt, ended } of judged) {
        for (let moment = beganAt - 5_000; moment <= beganAt + 5_000; moment += 50) {
          if (beganAt > moment) begunAfter += 1;
          if (ended.began(moment) !== 'after') continue;
          after += 1;
          if (beganAt <= moment) {
            const early = `begun ${String(moment - beganAt)} ms before it`;
            wrong.push(`seed ${String(seed)}, "${written}": ${early}`);
          }
        }
      }
    }
    return { after, begunAfter, wrong };
  }

  it.each([
    ['sentences without a number', PLAIN],
    ['sentences with numbers', NUMBERS],
    ['both', [...PLAIN, ...NUMBERS]],
  ])(
    '[T06] [T15] %s: as long as the platform keeps to that, words are taken as begun after a moment only when they were, for every moment of the call',
    (_name, sentences) => {
      const { after, begunAfter, wrong } = calls({ sentences, seeds: 4_000 });
      expect(wrong.slice(0, 3)).toEqual([]);
      expect(after, 'and at times they are taken so').toBeGreaterThan(begunAfter / 20);
    },
  );

  it.each([
    ['words that are handed over later', { handedOverMs: 5_000 }],
    ['more time for each word', { perWordMs: 1_800 }],
    [
      'a sound that is left out of the words, and takes as long as four more',
      { sentences: [['Yes.', 'yes uh uh uh uh']] as Said },
    ],
    [
      'letters that are spelt out and written as one word',
      { sentences: [['Yes, by upi.', 'yes by u p i']] as Said },
    ],
  ])(
    '[T06] [T15] it rests on that: with %s, earlier words are taken as later ones',
    (_n, given) => {
      expect(calls({ ...given, seeds: 1_000 }).wrong).not.toEqual([]);
    },
  );
});

describe('[T15] two short sentences begun before the link, whose words both come after it', () => {
  it.each(CASES)(
    '[T15] the start of the second is $before, and after the words of the first comes $sign: both stay out',
    ({ reported, wires }) => {
      const h = harness(eventTracker);
      const marks: boolean[] = [];
      h.onSpeech = ({ begunBefore }) => void marks.push(begunBefore === true);
      h.hear(CALLER_ON);
      later(h, [200, CALLER_OFF]);
      if (reported) later(h, [100, CALLER_ON]);
      h.scheduler.advanceBy(100);
      h.session.input.speechStartsAfresh?.();
      later(h, [500, prompt('hello')]);
      h.scheduler.advanceBy(10);
      h.hear(...wires);
      later(h, [690, CALLER_OFF], [0, prompt('is anybody there')]);
      expect(marks).toEqual([true, true]);
    },
  );
});
