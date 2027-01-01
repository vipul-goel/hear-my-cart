import { describe, expect, it } from 'vitest';

import {
  DRAFT_LIFETIME_MS,
  OPENING_MS,
  STOPPED_LINE,
  callSpeaks,
  piecePlayed,
} from './consent-harness.js';
import {
  FINISHED_WAIT_MS,
  KINDS,
  OWN_MOMENT,
  UNFINISHED,
  UNFINISHED_WAIT_MS,
  WHOLE_END,
  WHOLE_MOMENT,
  YES_MS,
  ask,
  cutByVoice,
  interrupt,
  key,
  ownPieces,
  playback,
  played,
  sign,
  words,
  yes,
  type AskOptions,
  type AskedCall,
  type At,
  type Kind,
} from './yes-by-time-support.js';

/*
 * Unfinished words that come when the whole message has finished and its guard window is not over
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). They cost the message its reading: it is
 * read again after a wait, and no 1 counts before the new reading was heard. A spoken yes that comes
 * before that new reading is the one exception. The caller has heard the question, so the time of the
 * words decides, as it does without the unfinished words. Everything else that takes a yes its effect
 * does so here too. Each order that brings nothing stands beside one in which one thing differs and
 * the answer counts once. Nothing here is evidence for a phone call.
 */

const kinds = KINDS.map((kind) => [kind] as const);

/** The time from which a plain "yes" counts, after the end of the question. */
const OWN_YES = OWN_MOMENT + YES_MS;

/** The unfinished words come in the middle of the last guard window. */
const CUT = WHOLE_END + 150;
/** The message is read again then, when nothing else comes. */
const AGAIN = CUT + UNFINISHED_WAIT_MS;

/** The message was heard, with the unfinished words at their time. Then come the other frames. */
function cut(call: AskedCall, ...then: readonly At[]): AskedCall {
  return call.run(...played(call.kind), sign('interim', CUT), ...then);
}
const askCut = (kind: Kind, ...then: readonly At[]): AskedCall => cut(ask(kind), ...then);

const readings = (call: AskedCall): number => call.h.port.count(call.readback);

/** The reading just sent, with the line that the call said before it in the same speech. */
const readAfterLine = (call: AskedCall): At[] =>
  playback([{ text: call.h.port.texts().at(-2) ?? '', takesMs: 1_400 }, ...ownPieces(call.kind)]);

/** Nothing was sent or withdrawn, and nothing is in the time after it either. */
function expectNothingLater(call: AskedCall, why?: string): void {
  call.expectNothing(why);
  call.to(call.now() + 8_000);
  call.expectNothing(`${why ?? 'the answer'}, later`);
}

describe.each(kinds)(
  '[T06] a %s: a yes after unfinished words in the last guard window',
  (kind) => {
    it.each(UNFINISHED)(
      '[T06] at its time it counts once, and the reading that waited is never said and brings nothing more, by a 1 or by a yes ("%s")',
      (name) => {
        const call = ask(kind).run(...played(kind), sign(name, CUT), yes(OWN_YES));
        call.expectOnce();
        const said = call.h.port.texts();
        call.run(key('1', OWN_YES + 10), yes(OWN_YES + YES_MS));
        call.expectOnce('after a 1 and another yes');
        call.to(AGAIN + 20_000);
        expect(call.h.port.texts(), 'nothing is read again').toEqual(said);
        call.run(key('1', call.now()), yes(call.now() + 5_000));
        call.expectOnce('long after it');
      },
    );

    it('[T06] a millisecond before its time it does nothing, the question comes again at once, and a yes to that counts once', () => {
      const call = askCut(kind, yes(OWN_YES - 1));
      call.expectAskedAgain();
      expect(readings(call)).toBe(2);
      // The new reading comes in place of the one that waited, not besides it.
      call.h.scheduler.advanceBy(UNFINISHED_WAIT_MS * 2);
      expect(readings(call)).toBe(2);
      call.expectNothing();
      call.run(...readAfterLine(call), yes(OWN_YES)).expectOnce();
    });

    it('[T06] it counts up to the last millisecond before the message is read again', () => {
      const call = askCut(kind).to(AGAIN - 1);
      expect(readings(call)).toBe(1);
      call.run(yes(AGAIN - 1)).expectOnce();
    });

    it('[T06] in the guard window itself it does nothing', () => {
      for (const at of [CUT, WHOLE_MOMENT - 1]) askCut(kind, yes(at)).expectAskedAgain();
    });

    it('[T06] a no cancels at any time, and a yes or a 1 after it does nothing', () => {
      for (const at of [CUT, WHOLE_MOMENT, OWN_YES, AGAIN - 1, AGAIN, AGAIN + 1_000]) {
        const call = askCut(kind, words('No.', at));
        expect(call.h.flow.reasons(), `a no at ${String(at)}`).toEqual(['cancelled']);
        expect(call.h.session.gate.pending()).toBeNull();
        call.run(key('1', at + 10), yes(at + YES_MS));
        call.to(at + 20_000);
        expect(call.consents()).toBe(0);
        expect(call.h.flow.endings).toHaveLength(1);
      }
    });
  },
);

describe.each(kinds)(
  '[T06] a %s: what comes between unfinished words in the last guard window and the yes',
  (kind) => {
    /** The yes counts without what comes between: the twin of every order here. */
    const twin = (at = OWN_YES, options?: AskOptions): void => {
      cut(ask(kind, options), yes(at)).expectOnce('with nothing in between');
    };

    describe('[T06] the finish of the reading is taken back', () => {
      const DOUBTS: readonly (readonly [string, (at: number) => At])[] = [
        [
          'a second report that the call stopped speaking',
          (at) => ({ at, frame: callSpeaks('off') }),
        ],
        [
          'a late piece of something else',
          (at) => ({ at, frame: piecePlayed('Something quite different.') }),
        ],
      ];
      const TIMES = [
        ['in the guard window', CUT + 50],
        ['after it', WHOLE_MOMENT + 200],
        ['just before the yes', OWN_YES - 1],
      ] as const;

      it.each(
        DOUBTS.flatMap(([title, doubt]) =>
          TIMES.map(([when, at]) => [title, when, doubt(at)] as const),
        ),
      )('[T06] by %s, %s: nothing comes of the yes', (_title, _when, doubt) => {
        for (const at of [OWN_YES, AGAIN - 1]) {
          expectNothingLater(askCut(kind, doubt, yes(at)));
          twin(at);
        }
      });
    });

    it.each([
      ['in the guard window', CUT + 50],
      ['as it ends', WHOLE_MOMENT],
      ['after it', WHOLE_MOMENT + 500],
      ['just before the yes', OWN_YES - 1],
    ])(
      '[T06] a report that the caller cut the message off, %s: nothing comes of the yes',
      (_when, at) => {
        expectNothingLater(askCut(kind, interrupt(at), yes(OWN_YES)));
        twin();
      },
    );

    it('[T06] other finished words in the guard window: nothing comes of the yes', () => {
      for (const at of [OWN_YES, CUT + 50 + FINISHED_WAIT_MS - 1]) {
        askCut(kind, words('Hello there.', CUT + 50), yes(at)).expectNothing();
        twin(at);
      }
    });

    describe('[T06] the message was sent again', () => {
      it.each([
        ['just now', 0],
        ['a second ago', 1_000],
      ])('[T06] %s and nothing of it was played: nothing comes of the yes', (_when, later) => {
        const call = askCut(kind).to(AGAIN + later);
        expect(readings(call)).toBe(2);
        call.run(yes(AGAIN + later));
        expectNothingLater(call);
        twin(AGAIN - 1);
      });

      it('[T06] and is being played: nothing comes of a yes over it, and the first yes after it still counts as begun early, for the words that never became whole; the next one counts once, and so does a 1', () => {
        const again = (): AskedCall => askCut(kind).to(AGAIN).readAgain();
        const [begins, piece] = played(kind);
        if (begins === undefined || piece === undefined) throw new Error('No reading.');
        again()
          .run(begins, piece, yes(piece.at + 100))
          .expectNothing('over the new reading');
        const first = again().run(...played(kind), yes(OWN_YES));
        first.expectAskedAgain('the first yes after it');
        first.run(...readAfterLine(first), yes(OWN_YES)).expectOnce('the next yes');
        again()
          .run(...played(kind), key('1', WHOLE_MOMENT))
          .expectOnce('a 1 to the new reading');
      });
    });

    describe('[T06] the third reading in a row was lost to them', () => {
      /**
       * So many readings were lost, and the next one was sent just now. Unfinished words that never
       * became whole make the next yes early by themselves. Whole words over a reading do not: with
       * those, only the number of lost readings can stand against the yes.
       */
      function readingAfter(
        times: number,
        lostTo: 'unfinished words' | 'whole words over it',
      ): AskedCall {
        const call = ask(kind);
        const over = -500;
        for (let lost = 1; lost <= times; lost += 1) {
          if (lostTo === 'unfinished words') cut(call).to(AGAIN);
          else {
            call.run(...cutByVoice(played(kind), over, 'What is the total?'));
            call.to(over + 834 + FINISHED_WAIT_MS);
          }
          expect(readings(call)).toBe(lost + 1);
          call.readAgain();
        }
        return call;
      }

      it.each(['unfinished words', 'whole words over it'] as const)(
        '[T06] the two before it to %s: nothing comes of a yes before the call says that it stops reading, nor of one after',
        (lostTo) => {
          for (const at of [OWN_YES, AGAIN - 1, AGAIN, AGAIN + 3_000]) {
            const call = cut(readingAfter(2, lostTo));
            expect(call.h.session.gate.pending()?.interruptions).toBe(3);
            call.to(at);
            expect(call.h.port.count(STOPPED_LINE)).toBe(at < AGAIN ? 0 : 1);
            expect(readings(call), 'no fourth reading').toBe(3);
            call.run(yes(at)).expectNothing(`a yes at ${String(at)}`);
          }
        },
      );

      it('[T06] the same yes counts once when only the second reading was lost to them, and when nothing disturbed the third', () => {
        cut(readingAfter(1, 'whole words over it'), yes(OWN_YES)).expectOnce('the second reading');
        readingAfter(2, 'whole words over it')
          .run(...played(kind), yes(OWN_YES))
          .expectOnce('the third reading');
      });
    });

    it('[T06] an alert since the question is not said before the yes, which counts once; the alert comes once after it', () => {
      const LINE = 'Something else is said here.';
      const call = askCut(kind).to(WHOLE_MOMENT + 100);
      call.say(LINE, 'alert');
      call.to(AGAIN - 1);
      expect(call.h.port.count(LINE)).toBe(0);
      call.run(yes(AGAIN - 1)).expectOnce();
      call.to(AGAIN + 20_000);
      expect(call.h.port.count(LINE)).toBe(1);
      call.expectOnce('after the alert');
    });

    it.each(['outcome', 'answer', 'safety'] as const)(
      '[T06] something else was said since the question (%s): nothing comes of the yes',
      (priority) => {
        const LINE = 'Something else is said here.';
        for (const says of [true, false]) {
          const call = askCut(kind).to(WHOLE_MOMENT + 100);
          if (says) call.say(LINE, priority);
          call.to(AGAIN - 1);
          expect(call.h.port.count(LINE)).toBe(says ? 1 : 0);
          call.run(yes(AGAIN - 1));
          if (says) call.expectNothing();
          else call.expectOnce();
        }
      },
    );

    it('[T06] words over an earlier reading are still being worked out: nothing comes of the yes', () => {
      for (const workedOut of [false, true]) {
        const call = ask(kind);
        if (!workedOut) call.h.flow.onSpeech = () => undefined;
        const over = -500;
        call.run(...cutByVoice(played(kind), over, 'What is the total?'));
        call.to(over + 834 + FINISHED_WAIT_MS).readAgain();
        cut(call, yes(OWN_YES));
        if (workedOut) call.expectOnce('once they were worked out');
        else call.expectNothing();
      }
    });

    it('[T06] the bill line or the request changed: nothing comes of the yes', () => {
      for (const changes of [true, false]) {
        const call = askCut(kind).to(OWN_YES - 1);
        if (changes) call.target.version = 5;
        call.run(yes(OWN_YES));
        call.to(OWN_YES + 20_000);
        expect(call.consents()).toBe(changes ? 0 : 1);
        call.run(key('1', call.now()));
        expect(call.consents(), 'nor of a 1 after it').toBe(changes ? 0 : 1);
      }
    });

    it('[T06] the 45 seconds are up: nothing comes of the yes', () => {
      expect(DRAFT_LIFETIME_MS).toBe(45_000);
      for (const [left, counted] of [
        [0, 0],
        [1, 1],
      ] as const) {
        // Four yeses that were begun too early use up most of the time.
        const call = ask(kind);
        let reading = played(kind);
        for (let round = 0; round < 4; round += 1) {
          call.run(...reading, sign('speaking', OWN_MOMENT), yes(5_000)).expectAskedAgain();
          reading = readAfterLine(call);
        }
        const begins = reading[0]?.at ?? 0;
        const timeLeft = call.opened.expiresAt - call.h.scheduler.now();
        const yesAt = timeLeft - OPENING_MS + begins - left;
        expect(yesAt, 'the yes would have its time').toBeGreaterThan(OWN_YES);
        call.run(...reading, sign('interim', CUT), yes(yesAt));
        expect(call.opened.expiresAt - call.h.scheduler.now()).toBe(left);
        expect(call.consents()).toBe(counted);
        expect(call.h.flow.reasons()).toEqual(counted === 0 ? ['expired'] : []);
      }
    });

    it.each([
      ['in the guard window', CUT + 50],
      ['as it ends', WHOLE_MOMENT],
      ['after it', WHOLE_MOMENT + 500],
      ['just before the yes', OWN_YES - 1],
    ])('[T06] a 1 that did not count, %s: nothing comes of the yes either', (_when, at) => {
      for (const yesAt of [OWN_YES, AGAIN - 1]) {
        const call = askCut(kind, key('1', at));
        call.expectNothing('the 1');
        expect(call.h.flow.gateKeys).toEqual(['discarded']);
        call.run(yes(yesAt)).expectNothing('the yes');
        twin(yesAt);
      }
    });
  },
);

describe.each(kinds)(
  '[T06] a %s: a 1 after unfinished words about the end of the last guard window',
  (kind) => {
    const LOST = [0, 150, 299] as const;
    const KEPT = [300, 301] as const;
    const KEYS = [
      ['a millisecond before the window ends', WHOLE_MOMENT - 1],
      ['as the window ends', WHOLE_MOMENT],
      ['400 ms after the window', WHOLE_MOMENT + 400],
    ] as const;
    const THEN = [
      ['no finished words', []],
      ['finished words', ['Hello there.']],
    ] as const;
    const rows = <T extends number>(offsets: readonly T[]) =>
      offsets.flatMap((ms) =>
        THEN.flatMap(([then, texts]) =>
          KEYS.map(([when, at]) => [ms, then, when, texts, at] as const),
        ),
      );

    /** The message was heard, with the unfinished words and what follows them in the same instant. */
    const signsAt = (ms: number, texts: readonly string[]): At[] => [
      sign('partial', WHOLE_END + ms),
      ...texts.map((text) => words(text, WHOLE_END + ms)),
    ];

    it.each(rows(LOST))(
      '[T06] the words %i ms after the message, %s after them, and the 1 %s: it does nothing, the message is read again, and only a 1 after the new reading and its guard window counts, once',
      (ms, _then, _when, texts, at) => {
        const call = ask(kind).run(...played(kind), ...signsAt(ms, texts), key('1', at));
        call.expectNothing('the 1');
        expect(call.h.flow.gateKeys).toEqual(['discarded']);
        expect(call.h.session.gate.pending()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 1,
        });

        const again = WHOLE_END + ms + (texts.length > 0 ? FINISHED_WAIT_MS : UNFINISHED_WAIT_MS);
        call.to(again - 1);
        expect(readings(call), 'not yet read again').toBe(1);
        call.run(key('1', again - 1)).expectNothing('a 1 before the new reading');
        call.to(again);
        expect(readings(call), 'read again').toBe(2);
        call.readAgain();
        call
          .run(...played(kind), key('1', WHOLE_MOMENT - 1))
          .expectNothing('a 1 too soon after it');
        call.run(key('1', WHOLE_MOMENT)).expectOnce('a fresh 1');
      },
    );

    it.each(rows(KEPT))(
      '[T06] the words %i ms after the message, %s after them, and the 1 %s: they change nothing for it, and the message is not read again',
      (ms, _then, _when, texts, at) => {
        const call = ask(kind).run(...played(kind), ...signsAt(ms, texts), key('1', at));
        // The words come after a 1 inside the window, which is too early by itself.
        if (at < WHOLE_MOMENT) {
          call.expectNothing('a 1 inside the window');
          expect(call.h.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
          call.run(key('1', WHOLE_MOMENT + 400));
        }
        call.expectOnce('a 1 after the window');
        call.to(WHOLE_MOMENT + 20_000);
        expect(readings(call)).toBe(1);
      },
    );
  },
);
