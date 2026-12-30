import { describe, expect, it } from 'vitest';

import {
  FIRST_SIGN_MS,
  GUARD_MS,
  KINDS,
  OWN_MOMENT,
  QUESTION,
  SENTENCE,
  SENTENCE_MS,
  UNFINISHED,
  WHOLE_END,
  WHOLE_MOMENT,
  YESES,
  YES_MS,
  ask,
  cutByKey,
  cutByVoice,
  interrupt,
  joinedPieces,
  key,
  ownPieces,
  playback,
  played,
  playedJoined,
  readbackOf,
  sign,
  words,
  yes,
  type AskOptions,
  type AskedCall,
  type At,
  type Kind,
  type Piece,
} from './yes-by-time-support.js';
import { callSpeaks, piecePlayed } from './consent-harness.js';

/*
 * When a spoken yes counts (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). A yes to a request
 * that was read back, or to the offer to withdraw one, counts by the time at which its words arrive.
 * That time is held against the end of the question itself, when the platform reported it, and
 * against the end of the whole message in every other case. The gate still arms only when the whole
 * message has finished. Every test that expects nothing has a twin in which one thing differs and the
 * yes counts once. Nothing here is evidence for a phone call.
 */

/** The time from which a plain "yes" counts, after the end of the question. */
const OWN_YES = OWN_MOMENT + YES_MS;
const WHOLE_YES = WHOLE_MOMENT + YES_MS;

const kinds = KINDS.map((kind) => [kind] as const);

/** The yes to a fresh reading that was played sentence by sentence, as early as one can count. */
function answerTheNewReading(call: AskedCall): void {
  const line = call.h.port.texts().at(-2) ?? '';
  call.run(...playback([{ text: line, takesMs: 1_400 }, ...ownPieces(call.kind)]), yes(OWN_YES));
  call.expectOnce('a yes to the new reading');
}

describe.each(kinds)('[T06] a %s: a yes after the message, played by sentences', (kind) => {
  const SIGNS: readonly (readonly [string, (wordsAt: number) => At[]])[] = [
    ['with no sign that the caller began', () => []],
    ['whose only sign comes 2 ms before its words', (at) => [sign('speaking', at - 2)]],
    ['whose only sign comes together with its words', (at) => [sign('speaking', at)]],
    ['whose only sign is unfinished words 2 ms before', (at) => [sign('interim', at - 2)]],
  ];
  it.each(
    SIGNS.flatMap(([title, signs]) =>
      [1_550, 2_000, 2_250].map((after) => [title, after, signs] as const),
    ),
  )('[T06] a yes %s, %i ms after the end of the message, counts once', (_title, after, signs) => {
    const at = WHOLE_END + after;
    ask(kind)
      .run(...played(kind), ...signs(at), yes(at))
      .expectOnce();
  });

  it('[T06] the same yes does not count when the platform reported the question and the sentence after it in one piece', () => {
    const at = WHOLE_END + 2_250;
    ask(kind)
      .run(...playedJoined(kind), yes(at))
      .expectAskedAgain();
  });
});

describe.each(KINDS.flatMap((kind) => YESES[kind].map((each) => [each.text, kind, each] as const)))(
  '[T06] "%s" to a %s: the first instant at which it counts',
  (_text, kind, { text, countsMs }) => {
    const ENDS: readonly (readonly [string, At[], number])[] = [
      ['the question itself', played(kind), OWN_MOMENT],
      ['the whole message, where only that end is known', playedJoined(kind), WHOLE_MOMENT],
    ];

    it.each(ENDS)(
      '[T06] counted from the end of %s, words 1 ms before the time do nothing',
      (_end, reading, moment) => {
        const call = ask(kind).run(...reading, words(text, moment + countsMs - 1));
        call.expectAskedAgain();
        answerTheNewReading(call);
      },
    );

    it.each(ENDS)(
      '[T06] counted from the end of %s, words at the time count once',
      (_end, reading, moment) => {
        ask(kind)
          .run(...reading, words(text, moment + countsMs))
          .expectOnce();
      },
    );
  },
);

describe.each(kinds)('[T06] a %s: the first sign of the yes', (kind) => {
  // The sentence is short here, so that every sign comes when the call has stopped speaking.
  const ENDS: readonly (readonly [string, At[], number])[] = [
    ['the question itself', played(kind, 100), OWN_MOMENT],
    ['the whole message, where only that end is known', playedJoined(kind), WHOLE_MOMENT],
  ];
  const signsAndEnds = (['speaking', 'partial', 'interim', 'start'] as const).flatMap((name) =>
    ENDS.map(([end, reading, moment]) => [name, end, reading, moment] as const),
  );

  it.each(signsAndEnds)(
    '[T06] "%s" less than 300 ms after the moment, counted from the end of %s, makes the yes too early, however late its words come',
    (name, _end, reading, moment) => {
      for (const later of [0, 2_000]) {
        ask(kind)
          .run(...reading, sign(name, moment + FIRST_SIGN_MS - 1), yes(moment + YES_MS + later))
          .expectAskedAgain();
      }
    },
  );

  it.each(signsAndEnds)(
    '[T06] "%s" 300 ms after the moment, counted from the end of %s, is no reason against the yes',
    (name, _end, reading, moment) => {
      ask(kind)
        .run(...reading, sign(name, moment + FIRST_SIGN_MS), yes(moment + YES_MS))
        .expectOnce();
    },
  );

  it('[T06] a first sign in good time never makes up for words that come too soon', () => {
    ask(kind)
      .run(...played(kind, 100), sign('speaking', OWN_MOMENT + 500), yes(OWN_YES - 1))
      .expectAskedAgain();
    ask(kind)
      .run(...played(kind, 100), sign('speaking', OWN_MOMENT + 500), yes(OWN_YES))
      .expectOnce();
  });
});

const LINE = 'Something else was said first.';

interface Heard {
  readonly title: string;
  readonly pieces: (kind: Kind) => readonly Piece[];
  readonly options?: AskOptions;
}

const piece = (text: string, takesMs = 500): Piece => ({ text, takesMs });
const sentence = (kind: Kind): Piece => piece(SENTENCE[kind], SENTENCE_MS);

/** Every piece ends where a word ends. */
const wordByWord = (text: string): Piece[] => text.split(' ').map((word) => piece(word, 100));

/** The last word of the question, joined with what follows or with what precedes it. */
const allButLastWord = (kind: Kind): [string, string] => {
  const question = QUESTION[kind].join(' ');
  const at = question.lastIndexOf(' ');
  return [question.slice(0, at), question.slice(at + 1)];
};

const QUESTION_KNOWN: readonly Heard[] = [
  {
    title: 'the whole question is one piece',
    pieces: (kind) => [piece(QUESTION[kind].join(' ')), sentence(kind)],
  },
  {
    title: 'the question comes word by word',
    pieces: (kind) => [...wordByWord(QUESTION[kind].join(' ')), sentence(kind)],
  },
  {
    title: 'a line before it in the same speech ends with a piece of its own',
    pieces: (kind) => [piece(LINE), ...ownPieces(kind)],
    options: { before: LINE },
  },
  {
    title:
      'a line before it in the same speech is joined with the question, which ends with a piece',
    pieces: (kind) => [piece(`${LINE} ${QUESTION[kind].join(' ')}`), sentence(kind)],
    options: { before: LINE },
  },
  {
    title:
      'a line before it had its turn in a stretch of its own, reported to begin and to stop and without a piece',
    pieces: ownPieces,
    options: { withoutPiece: LINE },
  },
];

const QUESTION_NOT_KNOWN: readonly Heard[] = [
  { title: 'the question and the sentence after it are one piece', pieces: joinedPieces },
  {
    title: 'the whole message is one piece',
    pieces: (kind) => [piece(readbackOf(kind), 2_800 + SENTENCE_MS)],
  },
  {
    title: 'the last word of the question comes with the sentence after it',
    pieces: (kind) => {
      const [first, last] = allButLastWord(kind);
      return [piece(first), piece(`${last} ${SENTENCE[kind]}`, SENTENCE_MS + 200)];
    },
  },
  {
    title: 'the first word after the question comes with it',
    pieces: (kind) => {
      const [first = '', ...rest] = SENTENCE[kind].split(' ');
      return [
        piece(`${QUESTION[kind].join(' ')} ${first}`),
        piece(rest.join(' '), SENTENCE_MS - 100),
      ];
    },
  },
  {
    title: 'a line before it ends with a piece of its own, and the question does not',
    pieces: (kind) => [piece(LINE), ...joinedPieces(kind)],
    options: { before: LINE },
  },
  {
    title: 'a line before it is joined with the question and the sentence',
    pieces: (kind) => [piece(`${LINE} ${readbackOf(kind)}`, 4_000 + SENTENCE_MS)],
    options: { before: LINE },
  },
  {
    title: 'a line said earlier may still have been played with it, and is not reported',
    pieces: ownPieces,
    options: { unheard: LINE },
  },
  {
    title: 'a line said earlier may have been cut off for good, and is reported with it',
    pieces: (kind) => [piece(LINE), ...ownPieces(kind)],
    options: { unheard: LINE },
  },
];

describe.each(kinds)('[T06] a %s: from which end the time counts', (kind) => {
  it.each(QUESTION_KNOWN.map((heard) => [heard.title, heard] as const))(
    '[T06] %s: from the end of the question',
    (_title, { pieces, options }) => {
      const reading = playback(pieces(kind));
      const call = ask(kind, options).run(...reading);
      call.to(WHOLE_MOMENT);
      expect(call.state(), 'the whole message was heard').toBe('armed');
      call.run(yes(OWN_YES - 1)).expectAskedAgain();
      ask(kind, options)
        .run(...reading, yes(OWN_YES))
        .expectOnce();
    },
  );

  it.each(QUESTION_NOT_KNOWN.map((heard) => [heard.title, heard] as const))(
    '[T06] %s: from the end of the whole message',
    (_title, { pieces, options }) => {
      const reading = playback(pieces(kind));
      for (const at of [OWN_YES, WHOLE_YES - 1]) {
        const call = ask(kind, options).run(...reading);
        call.to(WHOLE_MOMENT);
        expect(call.state(), 'the whole message was heard').toBe('armed');
        call.run(yes(at)).expectAskedAgain();
      }
      ask(kind, options)
        .run(...reading, yes(WHOLE_YES))
        .expectOnce();
    },
  );

  it('[T06] with two question marks the question ends at the last one', () => {
    const readback = `Is it about the tea? ${readbackOf(kind)}`;
    const reading = playback([piece('Is it about the tea?'), ...ownPieces(kind)]);
    ask(kind, { readback })
      .run(...reading, yes(OWN_YES - 1))
      .expectNothing();
    ask(kind, { readback })
      .run(...reading, yes(OWN_YES))
      .expectOnce();
  });

  it('[T06] a message that ends with its question has one end', () => {
    const readback = QUESTION[kind].join(' ');
    const reading = playback(ownPieces(kind).slice(0, -1), 0);
    ask(kind, { readback })
      .run(...reading, yes(OWN_YES - 1))
      .expectNothing();
    ask(kind, { readback })
      .run(...reading, yes(OWN_YES))
      .expectOnce();
  });

  it('[T06] every reading has a moment of its own: long after the first one, a yes too soon after the second does nothing', () => {
    const second = (): AskedCall => {
      const call = ask(kind).run(...played(kind), yes(OWN_YES - 1));
      call.expectAskedAgain();
      const line = call.h.port.texts().at(-2) ?? '';
      return call.run(...playback([piece(line, 1_400), ...ownPieces(kind)]));
    };
    second()
      .run(yes(OWN_YES - 1))
      .expectAskedAgain();
    second().run(yes(OWN_YES)).expectOnce();
  });
});

describe.each(kinds)('[T06] a %s: an answer before the message is over', (kind) => {
  const PLACES: readonly (readonly [string, number])[] = [
    ['over the question', -500],
    ['over the sentence after the question', 1_000],
    ['at the very end of that sentence', SENTENCE_MS - 1],
  ];

  it.each(PLACES)('[T06] a yes %s does nothing, and the message is read again', (_place, at) => {
    const call = ask(kind).run(...cutByVoice(played(kind), at, 'Yes.'));
    call.expectNothing();
    call.to(at + 834 + 6_000);
    call.expectNothing('in the silence after it');
    call.readAgain();
    const line = call.h.port.texts().at(-2) ?? '';
    const again = line === readbackOf(kind) ? [] : [piece(line, 1_400)];
    call.run(...playback([...again, ...ownPieces(kind)]), yes(OWN_YES));
    call.expectOnce('a yes after the new reading');
  });

  it('[T06] a yes over the sentence whose words come long after the question still does nothing: the message never finished', () => {
    ask(kind)
      .run(...cutByVoice(played(kind, 4_000), 3_900, 'Yes.'))
      .expectNothing();
    ask(kind)
      .run(...played(kind, 4_000), yes(3_900 + 834))
      .expectOnce();
  });

  it('[T06] words in the last guard window do nothing, and the message is read again', () => {
    for (const at of [WHOLE_END, WHOLE_MOMENT - 1]) {
      const call = ask(kind).run(...played(kind), yes(at));
      call.expectAskedAgain();
      answerTheNewReading(call);
    }
  });

  it('[T06] words in the last guard window do nothing either when their own time is over: the gate arms at its end', () => {
    // The sentence is long here, so that the yes has its time before the message is over.
    const [end, armsAt] = [4_000, 4_000 + GUARD_MS] as const;
    ask(kind)
      .run(...played(kind, end), yes(armsAt - 1))
      .expectNothing();
    ask(kind)
      .run(...played(kind, end), yes(armsAt))
      .expectOnce();
  });

  it.each(PLACES)('[T06] a 1 %s does nothing', (_place, at) => {
    const call = ask(kind).run(...cutByKey(played(kind), at, '1'));
    call.expectNothing();
    call.to(at + 6_000);
    call.expectNothing('in the silence after it');
  });

  it('[T06] a 1 in the last guard window does nothing, and one at its end counts once, but not after unfinished words in that window', () => {
    ask(kind)
      .run(...played(kind), key('1', WHOLE_MOMENT - 1))
      .expectNothing();
    ask(kind)
      .run(...played(kind), key('1', WHOLE_MOMENT))
      .expectOnce();
    for (const name of UNFINISHED) {
      for (const at of [WHOLE_MOMENT - 1, WHOLE_MOMENT]) {
        ask(kind)
          .run(...played(kind), sign(name, WHOLE_END + 10), key('1', at))
          .expectNothing();
      }
    }
  });
});

describe.each(kinds)('[T06] a %s: signs of speech in the last guard window', (kind) => {
  it.each(UNFINISHED.flatMap((name) => [0, 1, 150, 299].map((ms) => [name, ms] as const)))(
    '[T06] unfinished words ("%s") %i ms after the message cost it the reading, and still the time of its words decides about a yes',
    (name, ms) => {
      const heard = (): AskedCall => {
        const call = ask(kind).run(...played(kind), sign(name, WHOLE_END + ms));
        for (const at of [WHOLE_END + ms, WHOLE_MOMENT, OWN_YES - 1]) {
          call.to(at);
          expect(call.h.session.gate.pending()).toMatchObject({
            state: 'reading',
            utteranceId: null,
            interruptions: 1,
          });
        }
        return call;
      };
      heard()
        .run(yes(OWN_YES - 1))
        .expectAskedAgain();
      heard().run(yes(OWN_YES)).expectOnce();
    },
  );

  it.each(UNFINISHED)(
    '[T06] unfinished words ("%s") there make the yes too early where only the end of the whole message is known',
    (name) => {
      ask(kind)
        .run(...playedJoined(kind), sign(name, WHOLE_END + 150), yes(WHOLE_YES + 500))
        .expectAskedAgain();
      ask(kind)
        .run(...playedJoined(kind), sign(name, WHOLE_MOMENT + 300), yes(WHOLE_YES + 500))
        .expectOnce();
    },
  );

  it('[T06] a report that the caller cut the message off does interrupt it, also there: a yes in time does nothing', () => {
    const call = ask(kind).run(...played(kind), interrupt(WHOLE_END + 150));
    call.to(WHOLE_MOMENT);
    expect(call.state()).toBe('reading');
    call.run(yes(OWN_YES)).expectNothing();
  });
});

describe.each(kinds)('[T06] a %s: a finish that is taken back', (kind) => {
  const DOUBTS: readonly (readonly [string, (at: number) => At])[] = [
    ['a second report that the call stopped speaking', (at) => ({ at, frame: callSpeaks('off') })],
    [
      'a late piece of something else',
      (at) => ({ at, frame: piecePlayed('Something quite different.') }),
    ],
    ['a report that the caller cut the message off', interrupt],
  ];
  const TIMES: readonly (readonly [string, number])[] = [
    ['in the last guard window', WHOLE_END + 100],
    ['after the gate armed', WHOLE_MOMENT + 200],
  ];
  const cases = DOUBTS.flatMap(([title, doubt]) =>
    TIMES.map(([when, at]) => [title, when, doubt(at)] as const),
  );

  it.each(cases)(
    '[T06] %s, %s: a yes that had its time from the end of the question does nothing',
    (_title, _when, doubt) => {
      ask(kind)
        .run(...played(kind), doubt, yes(OWN_YES))
        .expectNothing();
      ask(kind)
        .run(...played(kind), doubt, yes(WHOLE_YES + 1_000))
        .expectNothing('nor one that comes later');
      ask(kind)
        .run(...played(kind), yes(OWN_YES))
        .expectOnce('without the doubt');
    },
  );
});

describe.each(kinds)('[T06] a %s on a call with the default setting', (kind) => {
  it.each([OWN_YES, WHOLE_YES, 10_000, 20_000, 35_000])(
    '[T06] a yes %i ms after the question does nothing: no message is ever known to have been heard',
    (at) => {
      const reading = played(kind);
      const call = ask(kind, { defaultTracker: true }).run(...reading, yes(at));
      call.expectNothing();
      ask(kind)
        .run(...reading, yes(at))
        .expectOnce('with the events of the platform read');
    },
  );
});

describe.each(kinds)('[T06] a %s: the key 1 and a yes', (kind) => {
  it('[T06] a 1 straight after the guard window counts once, and a yes after it does nothing more', () => {
    const call = ask(kind).run(...played(kind), key('1', WHOLE_MOMENT));
    call.expectOnce();
    call.run(yes(OWN_YES), yes(WHOLE_YES + 2_000));
    call.expectOnce('still once');
  });

  it('[T06] a yes that counted and a 1 after it: once', () => {
    const call = ask(kind).run(...played(kind), yes(OWN_YES), key('1', OWN_YES + 10));
    call.run(yes(OWN_YES + 3_500));
    call.expectOnce();
  });
});
