import { DraftIdSchema, RequestIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import {
  REPLAY_HOLD_LIMIT_MS,
  type ConfirmationRequest,
  type ConfirmationSubject,
} from '../types.js';
import {
  FIRST_PIECE,
  GUARD_MS,
  LAST_PIECE,
  LOST,
  NOT_COUNTED,
  QUIET_MS,
  READBACK,
  TOO_EARLY,
  UNCERTAIN,
  UNDISTURBED,
  eventTracker,
  harness,
  pending,
  type CallHarness,
} from './test-support.js';

/*
 * What a caller does right after the question and over the words that follow it, on a whole call with
 * the platform's messages (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). An unfinished
 * prompt in the guard window of a readback that is over costs the confirmation that readback, as any
 * interruption does: every key and a no get what they get after one, and the question is read again.
 * A yes alone can still be about the readback that was over. And a yes never counts before the whole
 * message was heard, however long ago its question was over.
 */

/** From the end of the question on: the guard window, and what a yes of one word needs after it. */
const YES_COUNTS_MS = GUARD_MS + 2_520 + 600;

const UNFINISHED: readonly Wire[] = [
  prompt('Yes', false),
  { ...prompt('Yes', false), turnState: 'start' },
  prompt('how many', false),
  prompt('', false),
];

const PLACES = [0, 1, 150, GUARD_MS - 1] as const;

/** The readback is over, and this much of the guard window has passed. */
function inGuardWindow(ms: number): CallHarness {
  const h = harness(eventTracker);
  h.asking();
  h.hear(piece(READBACK), SPEECH_OFF);
  h.scheduler.advanceBy(ms);
  expect(pending(h)).toEqual(UNDISTURBED);
  return h;
}

const STOPPED = 'The message was interrupted three times.';

/** What the flow was told but the reports that the caller is active. */
const told = (h: CallHarness): string[] => h.told.filter((what) => what !== 'caller active');

/* ------------------------------------------------------------------------------------------ *
 * What a 1, a 2 and a no get after an unfinished prompt, written out
 * ------------------------------------------------------------------------------------------ */

/**
 * A time in milliseconds after the readback was over. `300-` is the end of the guard window as well,
 * but ahead of the gate's own timer for it.
 */
type When = `${number}` | '300-';
const msOf = (when: When): number => Number.parseInt(when, 10);

/** What a call did with an answer, and what it said, from the end of its readback on. */
interface Outcome {
  readonly told: readonly string[];
  /** Every line said, with when. */
  readonly said: readonly string[];
  /** The count of interrupted readbacks, as it was last seen. */
  readonly lost: number;
}

const NAMES: Readonly<Record<string, string>> = {
  [READBACK]: 'question',
  [TOO_EARLY]: 'too early',
  [NOT_COUNTED]: 'not counted',
  [UNCERTAIN]: 'uncertain',
};

/**
 * Plays messages to a call at times after its readback was over, and lets it go on until the question
 * has been read again. With `sinceMs` the question was a piece by itself, over that long before.
 */
function play(steps: readonly (readonly [When, Wire])[], sinceMs = 0): Outcome {
  const h = harness(eventTracker);
  h.asking();
  if (sinceMs > 0) {
    h.hear(piece(FIRST_PIECE));
    h.scheduler.advanceBy(sinceMs);
  }
  const over = h.scheduler.now();
  let lost = 0;
  const put = (ahead: boolean): void => {
    for (const [when, wire] of steps) {
      if (when.endsWith('-') !== ahead) continue;
      h.scheduler.schedule(msOf(when), () => {
        h.hear(wire);
        lost = pending(h)?.interruptions ?? lost;
      });
    }
  };
  put(true);
  h.hear(piece(sinceMs > 0 ? LAST_PIECE : READBACK), SPEECH_OFF);
  put(false);
  const said: string[] = [];
  for (let timers = 0; timers < 200; timers += 1) {
    const next = h.scheduler.nextDeadline();
    if (next === undefined || next > over + 6_500) break;
    h.scheduler.advanceTo(next);
    for (const line of h.fresh()) said.push(`${String(next - over)} ${NAMES[line] ?? line}`);
  }
  return { told: told(h), said, lost };
}

/**
 * What a 1 gets: the final prompt that comes between it and the unfinished one, if any; the result of
 * the key; every line said, with when; the count of interrupted readbacks; and for which plays that
 * is so. `299>1000` is one with the unfinished prompt at 299 ms and the 1 at 1,000 ms. The final prompt
 * comes 100 ms after the unfinished one, or right before the 1 when that is sooner. Each play whose
 * 1 comes last in its row has it 1 ms before the question is read again, or would have been.
 *
 * Every value is what the call did when it took an unfinished prompt for an interruption and knew
 * nothing more of it.
 */
type Between = 'nothing' | 'other words' | 'a yes too soon';
type Row = readonly [Between, result: string, said: readonly string[], lost: number, plays: string];
const FOR_A_ONE: readonly Row[] = [
  ['nothing', 'discarded', ['5000 question'], 1, '0>299 0>300- 0>300 0>301 0>1000 0>4999'],
  [
    'nothing',
    'discarded',
    ['5150 question'],
    1,
    '150>299 150>300- 150>300 150>301 150>1000 150>5149',
  ],
  [
    'nothing',
    'discarded',
    ['5299 question'],
    1,
    '299>299 299>300- 299>300 299>301 299>1000 299>5298',
  ],
  ['nothing', 'discarded', ['5300 question'], 1, '300->300- 300->300 300->301 300->1000 300->5299'],
  ['nothing', 'consented', [], 0, '300>300 300>301 300>1000 300>5299 301>301 301>1000 301>5300'],

  ['other words', 'discarded', ['1600 question'], 1, '0>299 0>300- 0>300 0>301 0>1000 0>1599'],
  [
    'other words',
    'discarded',
    ['1750 question'],
    1,
    '150>299 150>300- 150>300 150>301 150>1000 150>1749',
  ],
  ['other words', 'discarded', ['1799 question'], 1, '299>299'],
  ['other words', 'discarded', ['1800 question'], 1, '299>300- 299>300 300->300- 300->300'],
  ['other words', 'discarded', ['1801 question'], 1, '299>301 300->301'],
  ['other words', 'discarded', ['1899 question'], 1, '299>1000 299>1898'],
  ['other words', 'discarded', ['1900 question'], 1, '300->1000 300->1899'],
  ['other words', 'held', ['300 not counted', '300 question'], 0, '300>300'],
  ['other words', 'held', ['301 not counted', '301 question'], 0, '300>301 301>301'],
  ['other words', 'held', ['1000 not counted', '1000 question'], 0, '300>1000 301>1000'],
  ['other words', 'held', ['1899 not counted', '1899 question'], 0, '300>1899'],
  ['other words', 'held', ['1900 not counted', '1900 question'], 0, '301>1900'],

  ...(
    [
      ['100', 1, '0', ['299', '300-', '300', '301', '1000', '4999']],
      ['250', 1, '150', ['299', '300-', '300', '301', '1000', '5149']],
      ['399', 1, '299', ['1000', '5298']],
      ['400', 1, '300-', ['1000', '5299']],
      ['400', 0, '300', ['1000', '5299']],
      ['401', 0, '301', ['1000', '5300']],
    ] as const
  ).flatMap(([yes, lost, from, keys]) =>
    keys.map((key): Row => {
      const at = String(Number.parseInt(key, 10));
      const said = [`${yes} too early`, `${yes} question`, `${at} uncertain`, `${at} question`];
      return ['a yes too soon', 'reprompted', said, lost, `${from}>${key}`];
    }),
  ),
  // The 1 comes right after the yes, before its line was sent: the line about the 1 takes its place.
  ['a yes too soon', 'reprompted', ['299 uncertain', '299 question'], 1, '299>299'],
  [
    'a yes too soon',
    'reprompted',
    ['300 uncertain', '300 question'],
    1,
    '299>300- 299>300 300->300- 300->300',
  ],
  ['a yes too soon', 'reprompted', ['301 uncertain', '301 question'], 1, '299>301 300->301'],
  ['a yes too soon', 'reprompted', ['300 uncertain', '300 question'], 0, '300>300'],
  ['a yes too soon', 'reprompted', ['301 uncertain', '301 question'], 0, '300>301 301>301'],
];

const FINALS: Readonly<Record<Between, readonly (string | null)[]>> = {
  nothing: [null],
  'other words': ['um', 'how many are there'],
  'a yes too soon': ['Yes'],
};

/** Every play of the table once for each final prompt it stands for, with what is expected of it. */
const TABLE = FOR_A_ONE.flatMap(([between, result, said, lost, plays]) =>
  plays.split(' ').flatMap((play) =>
    FINALS[between].map((words) => {
      const [from, answer] = play.split('>') as [When, When];
      const soonest = Math.min(msOf(from) + 100, msOf(answer));
      const final: When = soonest === msOf(answer) ? answer : `${soonest}`;
      return { result, said, lost, from, answer, final, words };
    }),
  ),
);

describe('[T06] a 1, a 2 and a no after an unfinished prompt in or at the end of the guard window', () => {
  /** The messages of one play, with this answer. */
  const messages = (
    { from, answer, final, words }: (typeof TABLE)[number],
    given: Wire,
  ): (readonly [When, Wire])[] => [
    [from, prompt('Yes', false)],
    ...(words === null ? [] : [[final, prompt(words)] as const]),
    [answer, given],
  ];
  const nameOf = ({ from, answer, words }: (typeof TABLE)[number]): string =>
    `${from}>${answer}, ${words ?? 'nothing'} between`;

  it('[T06] the table holds every place of the prompt, the 1 at every place after it, and each kind of final prompt between them', () => {
    const plays = new Set(TABLE.map(nameOf));
    expect(plays.size, 'each play once').toBe(TABLE.length);
    for (const words of ['nothing', 'um', 'how many are there', 'Yes']) {
      for (const from of ['0', '150', '299', '300-', '300', '301'] as const) {
        const least = msOf(from) + (from === '300' ? 0.5 : 0);
        for (const answer of ['299', '300-', '300', '301', '1000'] as const) {
          if (msOf(answer) + (answer === '300' ? 0.5 : 0) < least) continue;
          expect(plays).toContain(`${from}>${answer}, ${words} between`);
        }
      }
    }
  });

  it('[T06] a 1 gets the same as after any interruption, in every line said, in when it is said, and in the count: never a consent for a reading that the prompt cost', () => {
    // It is all the same whether the question was over with the message or well before it.
    for (const sinceMs of [0, 1_000]) {
      for (const row of TABLE) {
        const got = play(messages(row, keyPress('1')), sinceMs);
        const name = `${nameOf(row)}, the question over ${String(sinceMs)} ms before`;
        expect({ said: got.said, lost: got.lost }, name).toEqual({
          said: row.said,
          lost: row.lost,
        });
        expect(got.told.at(-1), name).toBe(`key ${row.result}`);
        const consents = got.told.filter((what) => what === 'consented');
        expect(consents, name).toEqual(row.result === 'consented' ? ['consented'] : []);
      }
    }
  });

  it('[T06] a 2 and a no cancel in every one of these plays: nothing is sent, and nothing more is said', () => {
    for (const row of TABLE) {
      // What was said before the answer came was said for the yes before it.
      const before = row.said.filter((line) => Number.parseInt(line, 10) < msOf(row.answer));
      for (const [given, result] of [
        [keyPress('2'), 'key cancelled'],
        [prompt('No'), 'answer cancelled'],
      ] as const) {
        const got = play(messages(row, given));
        expect(got.told.slice(-2), nameOf(row)).toEqual(['cancelled', result]);
        expect(got.told, nameOf(row)).not.toContain('consented');
        expect({ said: got.said, lost: got.lost }, nameOf(row)).toEqual({
          said: before,
          lost: row.lost,
        });
      }
    }
  });
});

describe('[T06] an unfinished prompt in the guard window of a readback that is over', () => {
  it('[T06] costs the confirmation the readback, which never arms the gate: it counts as interrupted, and the question is read again once, after the wait', () => {
    for (const wire of UNFINISHED) {
      for (const ms of PLACES) {
        const name = `${JSON.stringify(wire)} at ${String(ms)}`;
        const h = inGuardWindow(ms);
        h.hear(wire);
        expect(pending(h), name).toEqual(LOST);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
        expect(pending(h), name).toEqual(LOST);
        // No words follow: the sound alone brings no other line, and nothing for the silence.
        expect(h.fresh(), name).toEqual([]);
        h.scheduler.advanceBy(1);
        expect(h.fresh(), name).toEqual([READBACK]);
        expect(pending(h), name).toEqual({ ...UNDISTURBED, interruptions: 1 });
        expect(h.told, 'the flow hears that the caller is active').toEqual(['caller active']);
      }
    }
  });

  it('[T06] a second one only starts the wait again, in that window and after it', () => {
    for (const laterMs of [0, 100, GUARD_MS, 2_000, REPLAY_HOLD_LIMIT_MS - 1]) {
      const h = inGuardWindow(150);
      h.hear(prompt('Ye', false));
      h.scheduler.advanceBy(laterMs);
      h.hear(prompt('Yes', false));
      expect(pending(h), String(laterMs)).toEqual(LOST);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(h.fresh(), String(laterMs)).toEqual([]);
      h.scheduler.advanceBy(1);
      expect(h.fresh(), String(laterMs)).toEqual([READBACK]);
    }
  });

  it('[T06] three of them, each with a 1 after it: each 1 is discarded, and with the third the readbacks stop', () => {
    const h = harness(eventTracker);
    h.asking();
    for (const interruptions of [1, 2, 3]) {
      h.hear(piece(READBACK), SPEECH_OFF);
      h.scheduler.advanceBy(GUARD_MS - 1);
      h.hear(prompt('Yes', false));
      h.scheduler.advanceBy(400);
      h.hear(keyPress('1'));
      expect(told(h).at(-1)).toBe('key discarded');
      expect(pending(h)).toEqual({ ...LOST, interruptions });
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 401);
      expect(h.fresh()).toEqual([]);
      h.scheduler.advanceBy(1);
      expect(h.fresh()).toEqual([interruptions < 3 ? READBACK : STOPPED]);
      if (interruptions < 3) h.hear(SPEECH_ON);
    }
    h.scheduler.advanceBy(20_000);
    expect(h.fresh(), 'and nothing is read any more').toEqual([]);
    h.hear(keyPress('1'));
    expect(told(h)).toEqual(Array.from({ length: 4 }, () => 'key discarded'));
  });

  it('[T06] is a sign for the speech queue: an alert waits for the quiet window after it, also when the question is over sooner, and is said once', () => {
    const h = inGuardWindow(200);
    h.hear(prompt('Yes', false));
    h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
    // An alert waits for the question as well. The flow ends it, which is no sign of the caller.
    h.scheduler.advanceBy(500);
    h.session.gate.end('cancelled');
    h.scheduler.advanceBy(QUIET_MS - 501);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual(['Tea was scanned.']);
    h.scheduler.advanceBy(60_000);
    expect(h.fresh(), 'once').toEqual([]);
  });

  it('[T06] before the readback is over it cuts in as well, also between its last piece and its end, and then a yes is never about that readback', () => {
    for (const last of [[], [piece(LAST_PIECE)]]) {
      const h = harness(eventTracker);
      h.reading();
      h.hear(...last, prompt('Yes', false));
      expect(pending(h)).toEqual(LOST);
      // Of a reading that was given up for lost no later news can arm the gate.
      h.hear(...(last.length === 0 ? [piece(LAST_PIECE)] : []), SPEECH_OFF);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(pending(h)).toEqual(LOST);
      h.hear(prompt('Yes'));
      h.send();
      expect(told(h)).toEqual(['answer not-armed']);
      expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
    }
  });
});

describe('[T06] a yes after an unfinished prompt in the guard window', () => {
  /** A request to send, and an offer to withdraw one. */
  const SUBJECTS: readonly ConfirmationSubject[] = [
    { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
    { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') },
  ];
  /** The readback that is being said comes to its end this long after its question. */
  const ends = (h: CallHarness, sinceMs: number): void => {
    h.hear(piece(FIRST_PIECE));
    h.scheduler.advanceBy(sinceMs);
    h.hear(piece(LAST_PIECE), SPEECH_OFF);
  };
  /** A call whose readback is over now, and its question this long before. */
  const over = (sinceMs: number, request: Partial<ConfirmationRequest> = {}): CallHarness => {
    const h = harness(eventTracker);
    h.ask(request);
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(300);
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    ends(h, sinceMs);
    return h;
  };
  const unfinished = (h: CallHarness, promptMs: number, interruptions = 1): void => {
    h.scheduler.advanceBy(promptMs);
    h.hear(prompt('Yes', false));
    expect(pending(h)).toEqual({ ...LOST, interruptions });
  };
  const saysYes = (h: CallHarness): string | undefined => {
    h.hear(prompt('Yes'));
    h.send();
    return told(h).at(-1);
  };
  /** The prompt comes this long after the readback, and the yes this long after the readback. */
  const answered = (h: CallHarness, promptMs: number, yesMs: number): string | undefined => {
    unfinished(h, promptMs);
    h.scheduler.advanceBy(yesMs - promptMs);
    expect(h.fresh()).toEqual([]);
    return saysYes(h);
  };

  it('[T06] counts by the time of its words after the question itself, 1 ms before that not, and is the one consent: the reading that was to come is never said', () => {
    const sinceMs = 3_000;
    for (const subject of SUBJECTS) {
      for (const promptMs of [0, 1, 150, GUARD_MS - 1]) {
        const early = over(sinceMs, { subject });
        const at = YES_COUNTS_MS - sinceMs;
        expect(answered(early, promptMs, at - 1)).toBe('answer start-unknown');
        expect(early.fresh(), String(promptMs)).toEqual([TOO_EARLY, READBACK]);
        expect(pending(early), 'the lost reading stays counted').toEqual({
          ...UNDISTURBED,
          interruptions: 1,
        });

        for (const yesMs of [at, 1_000, REPLAY_HOLD_LIMIT_MS + promptMs - 1]) {
          const h = over(sinceMs, { subject });
          const name = `${subject.kind}, ${String(promptMs)}, ${String(yesMs)}`;
          expect(answered(h, promptMs, yesMs), name).toBe('answer consented');
          expect(pending(h), name).toBeNull();
          h.scheduler.advanceBy(20_000);
          h.hear(keyPress('1'), prompt('Yes'));
          h.scheduler.advanceBy(20_000);
          expect(h.fresh(), name).toEqual([]);
          expect(told(h).filter((what) => what === 'consented')).toEqual(['consented']);
        }
      }
    }
  });

  it('[T06] is held to the prompt as a sign of when it was begun: with the question over 1 ms too late before it, it does not count however late its words come', () => {
    for (const promptMs of [0, 150, GUARD_MS - 1]) {
      // The first sign has to come the guard window and 300 ms after the question.
      const sinceMs = GUARD_MS + 300 - promptMs;
      for (const [since, result] of [
        [sinceMs - 1, 'answer began-early'],
        [sinceMs, 'answer consented'],
      ] as const) {
        const h = over(since);
        const name = `${String(promptMs)}, the question over ${String(since)} ms before`;
        expect(answered(h, promptMs, promptMs + 4_500), name).toBe(result);
        const counts = result === 'answer consented';
        expect(h.fresh(), name).toEqual(counts ? [] : [TOO_EARLY, READBACK]);
      }
    }
  });

  it('[T06] never counts against the end of the whole message, when that is all that is known', () => {
    for (const promptMs of PLACES) {
      for (const yesMs of [GUARD_MS, 1_000, YES_COUNTS_MS, REPLAY_HOLD_LIMIT_MS - 1]) {
        const h = inGuardWindow(0);
        expect(answered(h, promptMs, yesMs)).toBe('answer began-early');
        expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
      }
    }
  });

  it('[T06] does not count before the guard window is over, however long ago the question was', () => {
    for (const subject of SUBJECTS) {
      const before = over(6_000, { subject });
      expect(answered(before, 0, GUARD_MS - 1)).toBe('answer not-armed');
      expect(before.fresh()).toEqual([TOO_EARLY, READBACK]);
      expect(answered(over(6_000, { subject }), 0, GUARD_MS)).toBe('answer consented');
    }
  });

  it('[T06] once the question was sent again is about the new reading alone, also when none of it has been played', () => {
    for (const subject of SUBJECTS) {
      for (const played of [[], [SPEECH_ON], [SPEECH_ON, piece(FIRST_PIECE)]]) {
        const h = over(3_000, { subject });
        unfinished(h, 150);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        expect(h.fresh()).toEqual([READBACK]);
        h.hear(...played);
        expect(saysYes(h), 'it is still to be heard').toBe('answer not-armed');
        expect(h.fresh()).toEqual([TOO_EARLY, READBACK]);
      }

      // Heard to its end, the new reading has a time of its own.
      for (const [wordsMs, result] of [
        [YES_COUNTS_MS - 1, 'answer start-unknown'],
        [YES_COUNTS_MS, 'answer consented'],
      ] as const) {
        const h = over(3_000, { subject });
        h.onSpeech = ({ turn }, session) => {
          session.gate.understood(turn);
        };
        unfinished(h, 150);
        // The sound came to nothing but this, which the call has worked out at once.
        h.hear(prompt('um'));
        h.scheduler.advanceBy(QUIET_MS);
        expect(h.fresh()).toEqual([READBACK]);
        h.scheduler.advanceBy(1_000);
        h.hear(SPEECH_ON);
        ends(h, 0);
        h.scheduler.advanceBy(wordsMs);
        expect(saysYes(h)).toBe(result);
      }
    }
  });

  it('[T06] sends nothing after the third such prompt in a row: the readbacks have stopped, also before the caller is told so', () => {
    for (const subject of SUBJECTS) {
      for (const [waitMs, line] of [
        [3_000, TOO_EARLY],
        [REPLAY_HOLD_LIMIT_MS, NOT_COUNTED],
      ] as const) {
        const h = over(3_000, { subject });
        for (const interruptions of [1, 2]) {
          unfinished(h, 150, interruptions);
          h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
          expect(h.fresh()).toEqual([READBACK]);
          h.hear(SPEECH_ON);
          ends(h, 3_000);
        }
        unfinished(h, 150, 3);
        h.scheduler.advanceBy(waitMs);
        expect(h.fresh()).toEqual(waitMs < REPLAY_HOLD_LIMIT_MS ? [] : [STOPPED]);
        expect(saysYes(h)).toBe('answer not-armed');
        expect(told(h)).not.toContain('consented');
        expect(h.fresh()).toEqual([line, READBACK]);
      }
    }
  });

  it('[T06] sends nothing when the end of the message came into doubt, the caller cut in, pressed 1 or 7, or something else was said between the prompt and the yes', () => {
    const BETWEEN: readonly {
      readonly what: string;
      readonly happens: (h: CallHarness) => void;
      readonly result: string;
      readonly line: string;
    }[] = [
      {
        what: 'a platform error, which takes the finish back',
        happens: (h) => {
          h.hear(PLATFORM_ERROR);
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'an end of speech out of its order, which does too',
        happens: (h) => {
          h.hear(SPEECH_OFF);
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'an interruption',
        happens: (h) => {
          h.hear(CALLER_ON, INTERRUPT);
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'an interruption that the flow reports',
        happens: (h) => {
          h.session.gate.interrupted();
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'a 1, which is discarded',
        happens: (h) => {
          h.hear(keyPress('1'));
          expect(told(h)).toEqual(['key discarded']);
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'a 7, which is discarded',
        happens: (h) => {
          h.hear(keyPress('7'));
          expect(told(h)).toEqual(['key discarded']);
        },
        result: 'not-armed',
        line: TOO_EARLY,
      },
      {
        what: 'another line of the call',
        happens: (h) => {
          h.say('answer', 'Tea was scanned.');
          h.send();
          expect(h.fresh()).toEqual(['Tea was scanned.']);
        },
        result: 'not-last-said',
        line: NOT_COUNTED,
      },
    ];
    for (const subject of SUBJECTS) {
      for (const { what, happens, result, line } of BETWEEN) {
        for (const afterMs of [0, 100, GUARD_MS, 1_000]) {
          const h = over(3_000, { subject });
          unfinished(h, 150);
          h.scheduler.advanceBy(afterMs);
          happens(h);
          h.scheduler.advanceBy(3_000 - afterMs);
          const where = `${subject.kind}: ${what}, ${String(afterMs)} ms after the prompt`;
          expect(h.fresh(), where).toEqual([]);
          expect(saysYes(h), where).toBe(`answer ${result}`);
          expect(told(h), where).not.toContain('consented');
          expect(h.fresh(), where).toEqual([line, READBACK]);
        }
      }
      // With nothing between, or a 5, which changes nothing, the same yes counts.
      expect(answered(over(3_000, { subject }), 150, 3_150)).toBe('answer consented');
      const five = over(3_000, { subject });
      unfinished(five, 150);
      five.hear(keyPress('5'));
      five.scheduler.advanceBy(3_000);
      expect(saysYes(five)).toBe('answer consented');
    }
  });

  it('[T06] sends nothing while earlier words are open, once the bill line has changed, and once the time is up', () => {
    for (const subject of SUBJECTS) {
      const held = over(3_000, { subject });
      unfinished(held, 150);
      held.scheduler.advanceBy(GUARD_MS);
      held.hear(prompt('how many are there'));
      held.scheduler.advanceBy(QUIET_MS - 1);
      expect(saysYes(held)).toBe('answer held');
      expect(held.fresh()).toEqual([NOT_COUNTED, READBACK]);

      let version = VersionSchema.parse(5);
      const changed = over(3_000, { subject, currentTargetVersion: () => version });
      unfinished(changed, 150);
      version = VersionSchema.parse(6);
      changed.scheduler.advanceBy(3_000);
      expect(saysYes(changed)).toBe('answer stale');
      expect(told(changed)).toEqual(['targetChanged', 'answer stale']);

      // The call begins at 1,000,000, and its readback is over 4,300 ms later: a second is left then.
      const late = over(3_000, { subject, expiresAt: 1_000_000 + 4_300 + 1_000 });
      unfinished(late, 150);
      late.scheduler.advanceBy(3_000);
      expect(saysYes(late), 'the words are no answer any more').toBe('speech');
      expect(told(late)).toEqual(['expired', 'speech']);

      for (const h of [held, changed, late]) expect(told(h)).not.toContain('consented');
    }
  });
});

describe('[T06] everything else in that guard window', () => {
  /** Nothing before it, or an unfinished prompt. */
  const BEFORE: readonly (readonly Wire[])[] = [[], [prompt('Yes', false)]];

  it('[T06] an interrupt puts the end of the readback in doubt, and the readback is lost', () => {
    for (const before of BEFORE) {
      for (const ms of PLACES) {
        const h = inGuardWindow(ms);
        h.hear(...before, CALLER_ON, INTERRUPT);
        expect(pending(h)).toEqual(LOST);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        expect(h.fresh()).toEqual([READBACK]);
        expect(told(h)).toEqual([]);
      }
    }
  });

  it('[T06] once the end is in doubt an unfinished prompt cuts in, and no yes is about that readback any more', () => {
    const h = inGuardWindow(100);
    h.hear(PLATFORM_ERROR);
    const before = pending(h);
    h.hear(prompt('Yes', false));
    expect(before).toMatchObject({ state: 'reading' });
    expect(pending(h)).toMatchObject({ state: 'reading', reading: false });
    h.scheduler.advanceBy(GUARD_MS);
    expect(pending(h)?.state).toBe('reading');
    h.hear(prompt('Yes'));
    expect(told(h)).toEqual(['answer not-armed']);
  });

  it('[T06] a final prompt: a yes finds the gate not armed, a no cancels, and other words lose the readback', () => {
    for (const before of BEFORE) {
      for (const ms of PLACES) {
        const yes = inGuardWindow(ms);
        yes.hear(...before, prompt('Yes'));
        yes.send();
        expect(told(yes)).toEqual(['answer not-armed']);
        expect(yes.fresh()).toEqual([TOO_EARLY, READBACK]);

        const no = inGuardWindow(ms);
        no.hear(...before, prompt('No'));
        expect(told(no)).toEqual(['cancelled', 'answer cancelled']);

        const other = inGuardWindow(ms);
        other.hear(...before, prompt('how many are there'));
        expect(told(other)).toEqual(['speech']);
        expect(pending(other)).toEqual(LOST);
      }
    }
  });

  it('[T06] a 1 with nothing before it is discarded and leaves the readback, and one after the window counts', () => {
    for (const ms of PLACES) {
      const h = inGuardWindow(ms);
      h.hear(keyPress('1'));
      expect(told(h)).toEqual(['key discarded']);
      expect(pending(h)).toEqual(UNDISTURBED);
      h.scheduler.advanceBy(GUARD_MS - ms - 1);
      h.hear(keyPress('1'));
      expect(told(h), '1 ms before the end').toEqual(['key discarded', 'key discarded']);
      h.scheduler.advanceBy(1);
      h.hear(keyPress('1'));
      expect(told(h).slice(2)).toEqual(['consented', 'key consented']);
    }
  });

  it('[T06] a 5 is discarded and changes nothing, a 2 cancels', () => {
    for (const before of BEFORE) {
      const stays = before.length === 0;
      const five = inGuardWindow(100);
      five.hear(...before, keyPress('5'));
      expect(told(five)).toEqual(['key discarded']);
      expect(pending(five)).toEqual(stays ? UNDISTURBED : LOST);
      five.scheduler.advanceBy(GUARD_MS - 100);
      expect(pending(five)?.state).toBe(stays ? 'armed' : 'reading');

      const two = inGuardWindow(100);
      two.hear(...before, keyPress('2'));
      expect(told(two)).toEqual(['cancelled', 'key cancelled']);
    }
  });

  it('[T06] a flow that reports an interruption itself loses the readback', () => {
    for (const before of BEFORE) {
      for (const signal of [undefined, 'speaking', 'utteranceEnded'] as const) {
        const h = inGuardWindow(100);
        h.hear(...before);
        h.session.gate.interrupted(signal);
        expect(pending(h)).toEqual(LOST);
      }
    }
  });
});

describe('[T06] a yes over the words that follow the question', () => {
  /** The question is over now, and the words after it are still to be said. */
  const asked = (): CallHarness => {
    const h = harness(eventTracker);
    h.asking();
    h.hear(piece(FIRST_PIECE));
    return h;
  };
  /** The words after the question are over. */
  const rest: readonly Wire[] = [piece(LAST_PIECE), SPEECH_OFF];

  it('[T06] that cuts them off sends nothing, however late its words come: the question is asked again', () => {
    for (const beganMs of [GUARD_MS, GUARD_MS + 1, 1_000]) {
      for (const wordsMs of [700, 3_120, 3_121, 7_000]) {
        const h = asked();
        h.scheduler.advanceBy(beganMs);
        h.hear(CALLER_ON, ...cutOff('Press'));
        expect(pending(h)).toEqual(LOST);
        h.scheduler.advanceBy(wordsMs);
        const name = `begun at ${String(beganMs)}, words after ${String(wordsMs)}`;
        // The readback may have been sent again by then: the yes is over that one.
        const again = h.fresh();
        expect(again, name).toEqual(wordsMs >= REPLAY_HOLD_LIMIT_MS ? [READBACK] : []);
        h.hear(prompt('Yes'));
        h.send();
        expect(told(h), name).toEqual(['answer not-armed']);
        expect(h.fresh(), name).toEqual([TOO_EARLY, READBACK]);
      }
    }
  });

  it('[T06] that does not cut them off counts only once they are over and the guard window after them, and only by the time of its words', () => {
    for (const restIsOverMs of [0, 1, 100, 1_000, 2_000, 3_119, 3_120, 3_121, 3_500]) {
      for (const wordsMs of [YES_COUNTS_MS - 1, YES_COUNTS_MS]) {
        const h = asked();
        h.scheduler.schedule(restIsOverMs, () => {
          h.hear(...rest);
        });
        h.scheduler.advanceBy(wordsMs);
        h.hear(prompt('Yes'));
        h.send();
        const armed = wordsMs >= restIsOverMs + GUARD_MS;
        const name = `over after ${String(restIsOverMs)}, words at ${String(wordsMs)}`;
        const short = !armed ? 'not-armed' : 'start-unknown';
        const counts = armed && wordsMs === YES_COUNTS_MS;
        expect(told(h).at(-1), name).toBe(`answer ${counts ? 'consented' : short}`);
        expect(told(h).includes('consented'), name).toBe(counts);
        if (!counts) expect(h.fresh().at(-1), name).toBe(READBACK);
      }
    }
  });

  it('[T06] a yes with its beginning reported before the guard window after the question is over counts for nothing, though the gate armed later than that', () => {
    for (const signMs of [0, GUARD_MS - 1, GUARD_MS, GUARD_MS + 299, GUARD_MS + 300]) {
      const h = asked();
      h.scheduler.schedule(400, () => {
        h.hear(...rest);
      });
      h.scheduler.schedule(signMs, () => {
        h.hear(CALLER_ON);
      });
      h.scheduler.advanceBy(6_000);
      h.fresh();
      h.hear(prompt('Yes'));
      // The window of 300 ms in which a report can be late belongs to the time before the moment.
      const early = signMs < GUARD_MS + 300;
      expect(told(h).at(-1), String(signMs)).toBe(`answer ${early ? 'began-early' : 'consented'}`);
    }
  });

  it('[T06] a 1 over them, or in the guard window after them, sends nothing, however long ago the question was over', () => {
    const over = asked();
    over.scheduler.advanceBy(YES_COUNTS_MS);
    over.hear(keyPress('1'));
    expect(told(over)).not.toContain('consented');

    for (const [ms, result] of [
      [GUARD_MS - 1, 'key discarded'],
      [GUARD_MS, 'key consented'],
    ] as const) {
      const h = asked();
      h.scheduler.advanceBy(YES_COUNTS_MS);
      h.hear(...rest);
      h.scheduler.advanceBy(ms);
      h.hear(keyPress('1'));
      expect(told(h).at(-1)).toBe(result);
    }
  });
});
