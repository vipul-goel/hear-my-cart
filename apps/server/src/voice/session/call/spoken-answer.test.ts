import { RequestIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { beforeEach, describe, expect, it } from 'vitest';

import { createScriptedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  sentencesOf,
  type Wire,
} from '../playback/test-support.js';
import {
  YES_NO_ANSWERS,
  type FlowSayOptions,
  type ScriptedPlaybackTracker,
  type SpeechPriority,
  type UtteranceId,
  type YesNoAnswer,
} from '../types.js';
import { WINDOW_AT_LEAST_MS } from './certainly-after.js';
import {
  GUARD_MS,
  LAST_PIECE,
  NOT_COUNTED,
  PLAYED,
  QUIET_MS,
  READBACK,
  TOO_EARLY,
  TRACKERS,
  UNCERTAIN,
  WELL_AFTER_MS,
  YES_OR_NO,
  eventTracker,
  harness,
  pending,
  questionEnds,
  spokenForMs,
  type CallHarness,
  type Played,
  type Track,
} from './test-support.js';

/*
 * A spoken yes or no to a pending confirmation, as the platform sends it to a call (docs/FEATURES.md,
 * sections 6.5 and 6.8, F05; docs/TEST_PLAN.md, T06): the session has the words judged, offers the
 * answer to the gate with when it began and what the call said last, and hands it to nobody else.
 */

/** The tracker of the call in the test, when it is the one that reports what the test says. */
let scripted: ScriptedPlaybackTracker | null = null;
beforeEach(() => {
  scripted = null;
});
const scriptedTracker: Track = () => (scripted = createScriptedPlaybackTracker());

/** Every tracker, and whether a call with it can know that a line was heard to its end. */
const KINDS: readonly { readonly name: string; readonly track: Track; readonly tells: boolean }[] =
  [
    ...TRACKERS.map((kind) => ({ ...kind, tells: kind.track === eventTracker })),
    { name: 'a tracker that reports what the test says', track: scriptedTracker, tells: true },
  ];

/** What the call said last is played to its end, and what follows is a silence of the guard window. */
function playedOut(h: CallHarness, text: string): void {
  h.scheduler.advanceBy(300);
  h.hear(SPEECH_ON);
  h.scheduler.advanceBy(1_000);
  h.hear(...sentencesOf(text).map(piece), SPEECH_OFF);
  scripted?.finish();
}

/**
 * The question is said and heard to its end, and the guard window has passed: the time is the moment
 * that a yes must have begun after. Unless the test says otherwise the readback is played as one piece,
 * so that this is also when a 1 begins to count.
 */
function heard(h: CallHarness, played: Played = 'as one piece'): void {
  h.asking();
  questionEnds(h, played);
  if (played === 'as one piece') scripted?.finish();
  h.scheduler.advanceBy(GUARD_MS);
}

/** The two reports of the platform that the caller began to speak. */
const STARTS = [CALLER_ON, { ...prompt('ye', false), turnState: 'start' }] as const;

/**
 * The caller says this, beginning so long from now, as the platform reports it. Left to itself, late
 * and slowly enough for it to be known that the caller began after everything before.
 */
function says(
  h: CallHarness,
  words: string,
  afterMs = WELL_AFTER_MS,
  forMs = spokenForMs(words),
  start: Wire = CALLER_ON,
): void {
  h.scheduler.advanceBy(afterMs);
  h.hear(start);
  h.scheduler.advanceBy(forMs);
  h.hear(CALLER_OFF, prompt(words));
}

/** What the flow was told but the reports that the caller is active. */
const told = (h: CallHarness): string[] => h.told.filter((what) => what !== 'caller active');

/** The answers the call has logged, as `<answer> <result>`. */
const judged = (h: CallHarness): string[] =>
  h.capture
    .records()
    .filter((record) => record.event === 'spokenAnswer')
    .map((record) => `${String(record.answer)} ${String(record.result)}`);

const askedAgain = (h: CallHarness, line: string): void => {
  h.send();
  expect(h.fresh()).toEqual([line, READBACK]);
  expect(pending(h)).toMatchObject({ state: 'reading', reading: true });
};

describe.each(KINDS)('[T06] a spoken answer on a call with $name', ({ track, tells }) => {
  it('[T06] a clear yes begun after the question was heard to its end consents where the call can know that it was, and nowhere else; the flow hears what became of it and not the words', () => {
    const h = harness(track);
    heard(h);
    says(h, 'Yes, please.');
    if (tells) {
      expect(told(h)).toEqual(['consented', 'answer consented']);
      expect(judged(h)).toEqual(['yes consented']);
      expect(pending(h)).toBeNull();
      h.send();
      expect(h.fresh(), 'the session says nothing of its own').toEqual([]);
    } else {
      expect(told(h)).toEqual(['answer uncertain']);
      expect(judged(h)).toEqual(['yes uncertain']);
      askedAgain(h, UNCERTAIN);
    }
  });

  it('[T06] a clear no cancels: once the question was heard, while it is said, before it is said and while a replay waits', () => {
    const moments: readonly [string, (h: CallHarness) => void][] = [
      ['heard', heard],
      ['being said', (h) => h.reading()],
      ['not said yet', (h) => h.ask()],
      [
        'cut off',
        (h) => {
          h.reading();
          h.hear(CALLER_ON, SPEECH_OFF, piece('Pre'), INTERRUPT);
        },
      ],
    ];
    for (const [when, bring] of moments) {
      const h = harness(track);
      bring(h);
      h.hear(prompt('no'));
      expect(told(h), when).toEqual(['cancelled', 'answer cancelled']);
      expect(judged(h), when).toEqual(['no cancelled']);
      expect(pending(h), when).toBeNull();
      h.scheduler.advanceBy(60_000);
      expect(told(h), 'and it is over').toEqual(['cancelled', 'answer cancelled']);
      expect(h.fresh(), when).not.toContain(UNCERTAIN);
    }
  });

  it('[T06] a yes while the question is still being said cuts it off and does not count, on every tracker: the question is asked again at once', () => {
    const h = harness(track);
    h.reading();
    h.hear(CALLER_ON, SPEECH_OFF, piece('Pre'), INTERRUPT);
    h.scheduler.advanceBy(700);
    h.hear(CALLER_OFF, prompt('yes'));
    expect(told(h)).toEqual(['answer not-armed']);
    askedAgain(h, TOO_EARLY);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh(), 'and not a second time').toEqual([]);
  });

  it('[T06] words that are neither go on as ever: to the flow, with the confirmation interrupted while it is read and held until they are worked out', () => {
    const h = harness(track);
    heard(h);
    says(h, 'yes and add some milk');
    expect(told(h)).toEqual(['speech']);
    expect(judged(h)).toEqual(['unclear unclear']);
    expect(pending(h)).toMatchObject(
      tells ? { state: 'armed' } : { state: 'reading', reading: false, interruptions: 1 },
    );
    h.hear(keyPress('1'));
    expect(told(h).at(-1)).toBe(tells ? 'key held' : 'key discarded');
  });

  it('[T06] a partial prompt is never an answer, whatever it says', () => {
    for (const words of ['yes', 'no']) {
      const h = harness(track);
      heard(h);
      h.scheduler.advanceBy(2_000);
      h.hear(prompt(words, false));
      expect(told(h)).toEqual([]);
      expect(judged(h)).toEqual([]);
      expect(pending(h)).not.toBeNull();
    }
  });

  it('[T06] with nothing pending a yes and a no are words like any other, and are not logged as answers', () => {
    const h = harness(track);
    says(h, 'yes');
    says(h, 'no');
    expect(told(h)).toEqual(['speech', 'speech']);
    expect(judged(h)).toEqual([]);
  });

  it('[T06] while speech is paused the words go nowhere, and the pause has ended the confirmation', () => {
    const h = harness(track);
    heard(h);
    h.session.setPaused(true);
    says(h, 'yes');
    expect(told(h)).toEqual(['paused']);
    expect(judged(h)).toEqual([]);
    h.session.setPaused(false);
    says(h, 'yes');
    expect(told(h)).toEqual(['paused', 'speech']);
  });

  describe('[T06] and a question that the call itself has asked back', () => {
    const ASKED_BACK = 'Do you mean instant coffee?';
    /** The flow asks something back, and it is sent. */
    const askBack = (h: CallHarness): void => {
      h.session.speech.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
      h.send();
      expect(h.fresh()).toContain(ASKED_BACK);
      expect(h.session.speech.askedBackLast?.()).toBe(true);
    };

    it('[T06] a yes begun after it was sent goes to the flow and never to the gate, also with the readback heard to its end and the confirmation armed', () => {
      for (const over of [true, false]) {
        const h = harness(track);
        heard(h);
        const before = h.session.gate.pending();
        askBack(h);
        // Whether the question back was heard to its end is not asked.
        if (over) playedOut(h, ASKED_BACK);
        says(h, 'yes');
        expect(told(h)).toEqual(['speech']);
        expect(judged(h), 'the gate was not offered it').toEqual([]);
        expect(h.session.gate.pending()?.id).toBe(before?.id);
        // It holds the confirmation like any other words, so a 1 pressed meanwhile sends nothing.
        h.hear(keyPress('1'));
        h.scheduler.advanceBy(60_000);
        expect(h.told).not.toContain('consented');
      }
    });

    it('[T06] a yes that may have begun before it was sent is the gate’s, where it does not count', () => {
      const h = harness(track);
      heard(h);
      h.scheduler.advanceBy(WELL_AFTER_MS);
      h.hear(CALLER_ON);
      h.scheduler.advanceBy(400);
      askBack(h);
      h.scheduler.advanceBy(400);
      h.hear(CALLER_OFF, prompt('yes'));
      expect(told(h)).toEqual([tells ? 'answer not-last-said' : 'answer uncertain']);
      askedAgain(h, tells ? NOT_COUNTED : UNCERTAIN);

      const unknown = harness(track);
      heard(unknown);
      askBack(unknown);
      unknown.scheduler.advanceBy(500);
      unknown.hear(prompt('yes'));
      expect(told(unknown), 'nothing shows when it began').toHaveLength(1);
      expect(told(unknown)).not.toContain('speech');
      expect(unknown.told).not.toContain('consented');
    });

    it('[T06] a yes of which nothing shows when it began goes by the time of its word alone: until 3.12 seconds after it was sent it is the gate’s, and the caller hears that it sent nothing, and the question; from then on it is the flow’s, and sends nothing either', () => {
      for (const afterMs of [500, 2_600, 3_019, 3_020, 3_100, 4_900]) {
        for (const signs of [
          [],
          [prompt('ye', false)],
          [CALLER_OFF],
          [prompt('ye', false), CALLER_ON],
        ]) {
          const h = harness(track);
          heard(h);
          askBack(h);
          h.scheduler.advanceBy(afterMs);
          h.hear(...signs);
          h.scheduler.advanceBy(100);
          const before = h.session.gate.pending()?.id;
          h.hear(prompt('yes'));
          if (afterMs + 100 >= 3_120) {
            expect(told(h), String(afterMs)).toEqual(['speech']);
            expect(judged(h), 'the gate was not offered it').toEqual([]);
            expect(h.session.gate.pending()?.id).toBe(before);
            continue;
          }
          expect(told(h), String(afterMs)).toHaveLength(1);
          expect(told(h)[0], String(afterMs)).toMatch(
            tells ? /^answer start-unknown$/ : /^answer (uncertain|not-armed)$/,
          );
          h.send();
          const heardNext = h.fresh();
          expect(heardNext).toHaveLength(2);
          expect(heardNext[0]).toBe(told(h)[0] === 'answer uncertain' ? UNCERTAIN : TOO_EARLY);
          expect(heardNext[1]).toBe(READBACK);
        }
      }
    });

    it('[T06] a yes to it whose words come sooner than 3.12 seconds after it was sent is the gate’s too, however well its start was reported', () => {
      for (const start of STARTS) {
        for (const [wordsAfterMs, answers] of [
          [3_119, false],
          [3_120, true],
        ] as const) {
          const h = harness(track);
          heard(h);
          askBack(h);
          says(h, 'yes', 1_000, wordsAfterMs - 1_000, start);
          if (answers) expect(told(h)).toEqual(['speech']);
          else {
            expect(told(h)).toHaveLength(1);
            expect(told(h)).not.toContain('speech');
            h.send();
            expect(h.fresh().at(-1), 'the question comes again').toBe(READBACK);
          }
          expect(h.told).not.toContain('consented');
        }
      }
    });

    it('[T06] with another line said since, a yes is the gate’s, and does not count', () => {
      const h = harness(track);
      heard(h);
      askBack(h);
      h.say('answer', 'One moment.');
      h.send();
      h.fresh();
      says(h, 'yes');
      expect(told(h)).toEqual([tells ? 'answer not-last-said' : 'answer uncertain']);
    });

    it('[T06] a no still cancels the confirmation that waits, and the flow can tell that its own question was the last thing said', () => {
      const h = harness(track);
      heard(h);
      askBack(h);
      says(h, 'no');
      expect(told(h)).toEqual(['cancelled', 'answer cancelled']);
      expect(h.session.speech.askedBackLast?.()).toBe(true);
    });
  });
});

describe('[T06] what a clear yes needs on a call', () => {
  const call = (played: Played = 'as one piece'): CallHarness => {
    const h = harness(eventTracker);
    heard(h, played);
    expect(pending(h)?.state).toBe(played === 'as one piece' ? 'armed' : 'reading');
    return h;
  };

  it('[T06] no sign of it may have come before the end of the question, the guard window and the rule’s own window after them', () => {
    for (const played of PLAYED) {
      for (const start of STARTS) {
        const inTime = call(played);
        says(inTime, 'yes', WINDOW_AT_LEAST_MS, 2_820, start);
        expect(told(inTime), played).toEqual(['consented', 'answer consented']);

        const early = call(played);
        says(early, 'yes', WINDOW_AT_LEAST_MS - 1, 2_821, start);
        expect(told(early), played).toEqual(['answer began-early']);
        askedAgain(early, TOO_EARLY);

        // However late the words come.
        const long = call(played);
        says(long, 'yes', 0, 4_900, start);
        expect(told(long), played).toEqual(['answer began-early']);
        const longer = call(played);
        says(longer, 'yes', 0, 10_000, start);
        // An unfinished prompt in the guard window has the question read again after five seconds, and
        // the words come over that reading, which is still to be heard.
        const readAgain = played !== 'as one piece' && start !== CALLER_ON;
        expect(told(longer), played).toEqual([
          readAgain ? 'answer not-armed' : 'answer began-early',
        ]);
      }
    }
  });

  it('[T06] its words must have come 2.52 seconds and 600 ms for each word after the end of the question and the guard window: a quicker yes sends nothing, and the caller hears that and the question again', () => {
    for (const played of PLAYED) {
      for (const start of STARTS) {
        for (const [words, limit] of [
          ['yes', 3_120],
          ['yes please', 3_720],
          ['yes send it', 4_320],
        ] as const) {
          for (const beginsAfterMs of [WINDOW_AT_LEAST_MS, 1_000, 2_000]) {
            const quick = call(played);
            says(quick, words, beginsAfterMs, limit - 1 - beginsAfterMs, start);
            expect(told(quick), `${words}, ${played}`).toEqual(['answer start-unknown']);
            askedAgain(quick, TOO_EARLY);

            const inTime = call(played);
            says(inTime, words, beginsAfterMs, limit - beginsAfterMs, start);
            expect(told(inTime), `${words}, ${played}`).toEqual(['consented', 'answer consented']);
          }
        }
      }
    }
  });

  it('[T06] after a quick yes the caller only has to answer the question that comes again, a little later', () => {
    const h = call();
    says(h, 'yes', 500, 400);
    expect(told(h)).toEqual(['answer start-unknown']);
    askedAgain(h, TOO_EARLY);
    playedOut(h, `${TOO_EARLY} ${READBACK}`);
    h.scheduler.advanceBy(GUARD_MS);
    says(h, 'yes');
    expect(told(h).slice(1)).toEqual(['consented', 'answer consented']);
  });

  it('[T06] when nothing shows when it began, the time of its word decides: 3.12 seconds after the question and the guard window it counts, and sooner the caller hears that it did not, and the question again', () => {
    for (const [signs, name] of [
      [[], 'no sign'],
      [[prompt('ye', false)], 'a partial prompt'],
      [[CALLER_OFF], 'the end of the speech alone'],
      [[prompt('ye', false), CALLER_ON], 'a report of the start after another sign'],
      [[CALLER_OFF, STARTS[1]], 'the unfinished prompt with the start after another sign'],
    ] as const) {
      for (const played of PLAYED) {
        for (const wordsAfterMs of [100, 2_599, 2_600, 3_100, 3_119, 3_120, 9_900]) {
          const h = call(played);
          h.scheduler.advanceBy(wordsAfterMs - 100);
          h.hear(...signs);
          h.scheduler.advanceBy(100);
          // In a long silence the call has asked for a yes or a no by itself.
          expect(h.fresh()).toEqual(wordsAfterMs > 5_000 ? [YES_OR_NO] : []);
          h.hear(prompt('yes'));
          const which = `${name}, ${played}, ${String(wordsAfterMs)}`;
          if (wordsAfterMs >= 3_120) {
            expect(told(h), which).toEqual(['consented', 'answer consented']);
            continue;
          }
          expect(told(h), which).toHaveLength(1);
          expect(told(h)[0], which).toBe(
            wordsAfterMs === 100 && signs.length > 0
              ? 'answer began-early'
              : 'answer start-unknown',
          );
          askedAgain(h, TOO_EARLY);
        }
      }
      // Far past that, once the call has asked for a yes or a no of its own accord.
      const late = call();
      late.scheduler.advanceBy(10_000);
      expect(late.fresh()).toEqual([YES_OR_NO]);
      playedOut(late, YES_OR_NO);
      late.scheduler.advanceBy(3_000);
      late.hear(...signs);
      late.scheduler.advanceBy(1_000);
      late.hear(prompt('yes'));
      expect(told(late), name).toEqual(['consented', 'answer consented']);
    }
  });

  it('[T06] a sign shortly before the words, or with them, makes no difference, whatever it says, and a final prompt is no sign at all: the time of the words decides', () => {
    for (const [wordsAfterMs, became] of [
      [3_119, ['answer start-unknown']],
      [3_120, ['consented', 'answer consented']],
      [4_500, ['consented', 'answer consented']],
    ] as const) {
      for (const start of STARTS) {
        for (const signMsBefore of [50, 49, 3, 0]) {
          const h = call();
          says(h, 'yes', wordsAfterMs - signMsBefore, signMsBefore, start);
          expect(told(h), `${String(wordsAfterMs)}, ${String(signMsBefore)}`).toEqual(became);
        }
      }
      for (const turnState of ['start', 'interim', 'end']) {
        const h = call();
        h.scheduler.advanceBy(wordsAfterMs);
        h.hear({ ...prompt('yes'), turnState });
        expect(told(h), `${String(wordsAfterMs)}, ${turnState}`).toEqual(became);
        if (became.length === 1) askedAgain(h, TOO_EARLY);
      }
    }
  });

  it('[T06] an earlier utterance that was not worked out holds it', () => {
    const h = call();
    says(h, 'how many packets are there');
    says(h, 'yes');
    expect(told(h)).toEqual(['speech', 'answer held']);
    askedAgain(h, NOT_COUNTED);
  });

  it('[T06] once that utterance was worked out, with nothing said for it, a yes counts, unless it begins within 2.52 seconds of it when it may be as old', () => {
    for (const [beginsAfterMs, counts] of [
      [1_000, false],
      [WELL_AFTER_MS - 1, false],
      [WELL_AFTER_MS, true],
    ] as const) {
      const h = call();
      h.onSpeech = ({ turn }, session) => {
        session.gate.understood(turn);
      };
      says(h, 'hello', 500, 400);
      says(h, 'yes', beginsAfterMs, 5_000);
      expect(told(h), String(beginsAfterMs)).toEqual(
        counts ? ['speech', 'consented', 'answer consented'] : ['speech', 'answer start-unknown'],
      );
      if (!counts) askedAgain(h, TOO_EARLY);
    }
  });

  it('[T06] a finish that the platform puts in doubt afterwards is no finish: the caller hears that and the question again', () => {
    const h = call();
    h.scheduler.advanceBy(2_000);
    h.hear(INTERRUPT);
    says(h, 'yes');
    expect(told(h)).toEqual(['answer uncertain']);
    askedAgain(h, UNCERTAIN);
  });

  it('[T06] it is asked for once: a yes after one that counted, and a no, are words like any other, and a 1 is a key like any other', () => {
    const h = call();
    says(h, 'yes');
    says(h, 'yes');
    says(h, 'no');
    h.hear(keyPress('1'));
    expect(told(h)).toEqual(['consented', 'answer consented', 'speech', 'speech', 'key']);
  });

  it('[T06] a yes and then a 1, and a 1 and then a yes, give one consent at most', () => {
    const early = call();
    says(early, 'yes', 0);
    early.hear(keyPress('1'));
    expect(told(early)).toEqual(['answer began-early', 'key reprompted']);

    const byKey = call();
    byKey.hear(keyPress('1'));
    says(byKey, 'yes');
    expect(told(byKey)).toEqual(['consented', 'key consented', 'speech']);
  });

  it('[T06] a yes whose start was reported before a new question was read does not answer the new one', () => {
    const h = call();
    h.scheduler.advanceBy(1_000);
    h.hear(CALLER_ON);
    // The caller speaks on while another question replaces the first and is read to its end.
    h.reading();
    h.hear(piece(LAST_PIECE), SPEECH_OFF);
    h.scheduler.advanceBy(GUARD_MS + 1_000);
    h.hear(CALLER_OFF, prompt('yes'));
    expect(told(h)).toEqual(['replaced', 'answer began-early']);
  });

  it('[T06] a target that changed ends the confirmation, and one that ran out leaves a word like any other', () => {
    const h = harness(eventTracker);
    let version = 5;
    h.ask({ currentTargetVersion: () => VersionSchema.parse(version) });
    h.send();
    h.fresh();
    playedOut(h, READBACK);
    h.scheduler.advanceBy(GUARD_MS);
    version = 6;
    says(h, 'yes');
    expect(told(h)).toEqual(['targetChanged', 'answer stale']);

    const late = call();
    late.scheduler.advanceBy(60_000);
    says(late, 'yes');
    expect(told(late)).toEqual(['expired', 'speech']);
    expect(judged(late)).toEqual([]);
  });

  it('[T06] a request to withdraw is judged with its own words for yes and no', () => {
    const asked: string[] = [];
    const h = harness(eventTracker, {
      readAnswer: (words, subject) => {
        asked.push(subject);
        return words === 'withdraw it' ? 'yes' : 'unclear';
      },
    });
    h.ask({
      subject: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') },
      readback: () => READBACK,
    });
    h.send();
    h.fresh();
    playedOut(h, READBACK);
    h.scheduler.advanceBy(GUARD_MS);
    says(h, 'withdraw it');
    expect(asked).toEqual(['withdrawal']);
    expect(told(h)).toEqual(['consented', 'answer consented']);
  });

  describe('[T06] with something else said since the question', () => {
    /** The question was heard to its end, and the line was said after it. */
    const sinceTheQuestion = (priority: SpeechPriority, again: boolean): CallHarness => {
      const LINE = 'Your total is ten rupees.';
      if (!again) {
        const h = call();
        h.session.speech.say({ priority, render: () => LINE });
        h.send();
        expect(h.fresh()).toEqual([LINE]);
        playedOut(h, LINE);
        return h;
      }
      // A key cuts the line off, and the next question is heard before it is said again.
      const h = harness(eventTracker);
      h.say(priority, LINE);
      h.send();
      expect(h.fresh()).toEqual([LINE]);
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(700);
      h.hear(keyPress('5'), SPEECH_OFF, piece('Your total'), INTERRUPT);
      expect(told(h), 'the key answers nothing: no question waits yet').toEqual(['key']);
      h.told.splice(0);
      h.ask();
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
      h.hear(SPEECH_ON, piece(READBACK), SPEECH_OFF);
      h.scheduler.advanceBy(QUIET_MS);
      expect(h.fresh()).toEqual([LINE]);
      playedOut(h, LINE);
      return h;
    };

    it.each<readonly [what: string, SpeechPriority, again: boolean]>([
      ['answer', 'answer', false],
      ['outcome', 'outcome', false],
      ['safety', 'safety', false],
      ['outcome, cut off before the question and said again', 'outcome', true],
    ])(
      '[T06] a line of the flow at priority %s: a yes gets the question again, a 1 counts as ever',
      (_what, priority, again) => {
        const h = sinceTheQuestion(priority, again);
        says(h, 'yes');
        expect(told(h)).toEqual(['answer not-last-said']);
        askedAgain(h, NOT_COUNTED);

        const byKey = sinceTheQuestion(priority, again);
        byKey.hear(keyPress('1'));
        expect(told(byKey)).toEqual(['consented', 'key consented']);
      },
    );

    it('[T06] an alert is not said before the answer, so that a yes and a 1 count; it comes once after that', () => {
      for (const answer of ['yes', '1'] as const) {
        const h = call();
        h.say('alert', 'Tea was scanned.');
        h.scheduler.advanceBy(QUIET_MS);
        expect(h.fresh()).toEqual([]);
        if (answer === '1') h.hear(keyPress('1'));
        else says(h, 'yes');
        expect(told(h)[0]).toBe('consented');
        h.scheduler.advanceBy(60_000);
        expect(h.fresh()).toEqual(['Tea was scanned.']);
      }
    });

    it('[T06] a line beside the conversation, and one said again, count as well', () => {
      const aside = call();
      aside.session.speech.sayAside?.(() => 'One moment.');
      aside.send();
      expect(aside.fresh()).toEqual(['One moment.']);
      says(aside, 'yes');
      expect(told(aside)).toEqual(['answer not-last-said']);

      const again = harness(eventTracker);
      again.say('answer', 'Your total is ten rupees.');
      again.send();
      expect(again.fresh()).toHaveLength(1);
      playedOut(again, 'Your total is ten rupees.');
      heard(again);
      again.session.speech.repeat();
      again.send();
      says(again, 'yes');
      expect(told(again)).toEqual(['answer not-last-said']);
    });

    it('[T06] a line that only waits to be said does not', () => {
      const h = call();
      h.scheduler.advanceBy(WELL_AFTER_MS);
      h.hear(CALLER_ON);
      // An alert waits while the caller speaks and for a quiet moment after it.
      h.hear(prompt('ye', false));
      h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
      h.scheduler.advanceBy(800);
      h.hear(CALLER_OFF, prompt('yes'));
      expect(told(h)).toEqual(['consented', 'answer consented']);
    });

    it('[T06] the call’s own question for a yes or a no after a silence is the one line that leaves the question the last thing said: a yes and a 1 count after it', () => {
      for (const answer of ['yes', '1'] as const) {
        const h = call();
        h.scheduler.advanceBy(10_000);
        expect(h.fresh()).toEqual([YES_OR_NO]);
        playedOut(h, YES_OR_NO);
        if (answer === '1') h.hear(keyPress('1'));
        else says(h, 'yes');
        expect(told(h)[0]).toBe('consented');
      }
    });

    it('[T06] a flow cannot say a line that is taken for it, neither with the same words nor with options of the session’s own', () => {
      const h = call();
      const reading = h.session.gate.pending()?.utteranceId as UtteranceId;
      const options: readonly unknown[] = [
        undefined,
        { asksFor: reading },
        { gate: true, asksFor: reading },
        { replaces: 'feedLoss', gate: true, asksFor: reading },
      ];
      for (const given of options) {
        const own = call();
        own.session.speech.say(
          { priority: 'answer', render: () => YES_OR_NO },
          given as FlowSayOptions,
        );
        own.send();
        expect(own.fresh()).toEqual([YES_OR_NO]);
        says(own, 'yes');
        expect(told(own)).toEqual(['answer not-last-said']);
      }
    });
  });
});

describe('[T06] who judges a spoken answer', () => {
  const armed = (readAnswer: ((words: string) => YesNoAnswer) | null): CallHarness => {
    const h = harness(eventTracker, { readAnswer });
    heard(h);
    return h;
  };

  it('[T06] without a judge speech is never an answer: a yes and a no go to the flow, and a silence says nothing', () => {
    const h = armed(null);
    says(h, 'yes');
    says(h, 'no');
    expect(told(h)).toEqual(['speech', 'speech']);
    expect(judged(h)).toEqual([]);
    expect(pending(h)?.state).toBe('armed');
    h.scheduler.advanceBy(30_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06] a judge that fails, or gives anything but the three answers, has found no answer', () => {
    const judges: readonly (() => YesNoAnswer)[] = [
      () => {
        throw new Error('the judge failed');
      },
      () => 'YES' as YesNoAnswer,
      () => true as unknown as YesNoAnswer,
      () => undefined as unknown as YesNoAnswer,
      () => ['yes'] as unknown as YesNoAnswer,
    ];
    for (const judge of judges) {
      const h = armed(judge);
      says(h, 'yes');
      expect(told(h)).toEqual(['speech']);
      expect(judged(h)).toEqual(['unclear unclear']);
      expect(pending(h)?.state).toBe('armed');
    }
  });
});

describe('[T06] what the call logs of a spoken answer', () => {
  it('[T06] one line of fixed words for each answer to a pending confirmation: what it was and what became of it, not the words, how many there were or when they came', () => {
    const h = harness(eventTracker);
    heard(h);
    const answers = [
      'yes and add some marmalade',
      'marmalade',
      'yes please do that',
      'yes please',
      'no thank you',
    ];
    for (const words of answers) says(h, words);
    const lines = h.capture.records().filter((record) => record.event === 'spokenAnswer');
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) {
      const { level, time, call, ...fields } = line;
      expect([typeof level, typeof time, call]).toEqual(['number', 'number', 'callhandle']);
      expect(Object.keys(fields).sort()).toEqual(['answer', 'event', 'msg', 'result']);
      expect(YES_NO_ANSWERS).toContain(fields.answer);
      expect(fields.msg).toBe('a spoken answer to a pending confirmation was judged');
    }
    const text = h.capture.textWithoutLoggerNumbers();
    expect(text).not.toMatch(/marmalade|please|thank/i);
  });
});

describe('[T06] around a spoken answer', () => {
  it('[T06] alerts wait for a quiet moment after it, as after any words', () => {
    const h = harness(eventTracker);
    heard(h);
    says(h, 'no');
    h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual(['Tea was scanned.']);
  });

  it('[T06] it begins a turn, which ends the one before it, whatever came of the answer', () => {
    for (const words of ['yes', 'no']) {
      const h = harness(eventTracker);
      heard(h);
      says(h, 'how many packets are there');
      const earlier = h.session.turns.current();
      expect(earlier?.isCurrent()).toBe(true);
      says(h, words);
      expect(earlier?.isCurrent()).toBe(false);
      expect(h.session.turns.current()?.isCurrent()).toBe(true);
    }
  });

  it('[T06] a yes after the end of the call is none', () => {
    const h = harness(eventTracker);
    heard(h);
    says(h, 'yes');
    h.session.onClosed('socket');
    says(h, 'yes');
    expect(told(h)).toEqual(['consented', 'answer consented']);
  });
});
