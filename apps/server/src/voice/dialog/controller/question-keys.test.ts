import { describe, expect, it, vi } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type CallFlow,
  type FlowSession,
  type FlowSpeechQueue,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type UtteranceId,
} from '../../session/index.js';
import {
  CALLER_ON,
  PLATFORM_ERROR,
  SPEECH_ON,
  cutOff,
  inbound,
  playedOut,
  type Wire,
} from '../../session/playback/test-support.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { DialogDeps, QuestionAsking, Resolution } from '../types.js';
import { conversationParts, createConversationFlow, type ConversationParts } from './index.js';
import {
  COFFEE,
  answerArrives,
  chooseCoffee,
  coalesceMs,
  feedLossLine,
  holdWaitMs,
  pressKey,
  sendRemoval,
  stageOf,
  stoppedLine,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { GUARD_MS, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * Which keys the question of a request is read with (docs/FEATURES.md, F05 and section 6.5;
 * docs/TEST_PLAN.md, T06): none, as long as the caller can simply say yes or no, but how to say it;
 * the keys beside yes and no once the caller has asked which keys there are, or once two answers in a
 * row came to nothing, whatever the call is told of its own readings; and the keys alone while speech
 * is paused. A question that the call asks back begins that count again, and the offer of the keypad
 * after two of them counts as the second at least, as in the call's own count with nothing waiting.
 * The same holds for what the caller hears where the question is not read: the line in its place while
 * the bill cannot be checked, and the line for words the call cannot take up once it has said that it
 * still cannot tell whether the question was heard. All of it on whole calls, since it takes four
 * parts of one: the tracker, which may never tell anything of a reading, the consent gate, which
 * reads the question, the draft dialog, which words it and counts the answers, and the conversation.
 */

const CANNOT_HELP = "I can't help with that.";
const SORRY = "Sorry, I didn't catch that.";

const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };
const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const TIMEOUT: Resolution = { kind: 'recover', reason: 'timeout' };
const FINISHED: Resolution = { kind: 'finish' };

/** What waits for the caller's answer. The one key after `before` has its question read. */
interface Waits {
  readonly what: string;
  /** Brings a call, with speech paused first if so, to where that key opens it. */
  readonly before: (h: ConversationHarness, pause: () => Promise<void>) => Promise<void>;
  readonly key: '2' | '6';
  /** The question by itself, with which every reading begins. */
  readonly asks: string;
  /** The reading as a rule: the question, and how to answer it in words. */
  readonly question: string;
  /** The reading once its keys are due. */
  readonly withKeys: string;
  /** The reading while speech is paused. */
  readonly keysAlone: string;
  /** Said before the question for a yes that did not count. */
  readonly notCounted: string;
  /** Said in its place for a yes that may have come too early. */
  readonly tooEarly: string;
  /** Said before the question when it cannot be told whether it was heard. */
  readonly uncertain: string;
  /** Said once nothing can come of any answer. */
  readonly cannotTell: string;
  readonly cancelled: string;
  readonly timedOut: string;
  /** The step that a consent takes, once. */
  readonly step: 'facade request.submit' | 'facade request.withdraw';
}

const DRAFT: Waits = {
  what: 'a request',
  before: async (h, pause) => {
    await pause();
    await chooseCoffee(h);
  },
  key: '2',
  asks: 'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?',
  question:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
  withKeys:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.',
  keysAlone:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Press 1 for yes, 2 for no.',
  notCounted: 'Nothing was sent yet. Let me ask again.',
  tooEarly: 'That may have come too early, so nothing was sent. Let me ask again.',
  uncertain:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  cannotTell:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  cancelled: 'Request cancelled. Nothing was sent.',
  timedOut:
    'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.',
  step: 'facade request.submit',
};

const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  before: async (h, pause) => {
    await sendRemoval(h);
    await pause();
  },
  key: '6',
  asks: 'Do you want to withdraw your request for instant coffee?',
  question:
    'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.',
  withKeys:
    'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.',
  keysAlone: 'Do you want to withdraw your request for instant coffee? Press 1 for yes, 2 for no.',
  notCounted: 'Your request was not withdrawn yet. Let me ask again.',
  tooEarly:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  uncertain:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
  cannotTell:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
  cancelled: 'Your request was not withdrawn and is still open.',
  timedOut: 'The offer to withdraw timed out. Your request was not withdrawn.',
  step: 'facade request.withdraw',
};

const BOTH = [DRAFT, WITHDRAWAL];

/** A call, and what happens to what it says. */
interface Talk {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  /** Everything said since is heard to its end, and the guard window passes. */
  readonly heard: () => Promise<void>;
  /** The caller's voice cuts off what is being said. */
  readonly cutsIn: () => void;
}

type Parts = Pick<Talk, 'heard' | 'cutsIn'>;

/** What a call can know of its own readings, from the key that opens what waits on. */
interface Kind {
  readonly call: string;
  /** Whether it is ever told anything of a reading. */
  readonly tells: boolean;
  /** The tracker, over the scripted one that brings the call there; `there`: it has come there. */
  readonly track: (scripted: ScriptedPlaybackTracker, there: () => boolean) => PlaybackTracker;
  readonly parts: (h: ConversationHarness) => Parts;
}

/** The platform sends the call these messages. */
function platformSends(h: ConversationHarness, ...wires: readonly Wire[]): void {
  for (const wire of wires) h.callSession.onMessage(inbound(wire));
}

/** A tracker that takes over from the scripted one for every line sent once the call has come there. */
function takingOver(
  next: PlaybackTracker,
  scripted: ScriptedPlaybackTracker,
  there: () => boolean,
): PlaybackTracker {
  const its = new Set<UtteranceId>();
  return {
    variant: next.variant,
    utteranceSent: (line) => {
      if (there()) its.add(line.id);
      (there() ? next : scripted).utteranceSent(line);
    },
    observe: (message) => {
      (there() ? next : scripted).observe(message);
    },
    answer: (id) => (its.has(id) ? next : scripted).answer(id),
    onChange: (listener) => {
      const stops = [scripted.onChange(listener), next.onChange(listener)];
      return () => {
        for (const stop of stops) stop();
      };
    },
    observedShapes: () => next.observedShapes(),
  };
}

const TYPED: Kind = {
  call: 'a typed call',
  tells: true,
  track: (scripted) => scripted,
  parts: (h) => ({
    heard: () => h.armReadback(),
    cutsIn: () => {
      h.interrupt();
    },
  }),
};

const REPORTED: Kind = {
  call: 'a phone call that is told what it has played',
  tells: true,
  track: (scripted, there) =>
    takingOver(
      createEventPlaybackTracker({
        clock: { now: () => 0 },
        logger: createLogger({ destination: createLineCapture().destination }),
      }),
      scripted,
      there,
    ),
  parts: (h) => {
    let played = h.said().length;
    const unplayed = (): readonly string[] => {
      const lines = h.said().slice(played);
      if (lines.length === 0) throw new Error('Everything said has been played.');
      played = h.said().length;
      return lines;
    };
    return {
      heard: async () => {
        await h.settle();
        platformSends(h, ...playedOut(...unplayed()));
        await h.settle(GUARD_MS);
      },
      cutsIn: () => {
        const [first = ''] = unplayed();
        const heard = first.split(' ').slice(0, 2).join(' ');
        platformSends(h, SPEECH_ON, CALLER_ON, ...cutOff(heard));
      },
    };
  },
};

const UNTOLD: Kind = {
  call: 'a phone call that is told nothing of what it has played',
  tells: false,
  track: (scripted, there) => takingOver(createFailClosedPlaybackTracker(), scripted, there),
  parts: (h) => ({
    heard: () => h.settle(GUARD_MS),
    cutsIn: () => {
      h.interrupt();
    },
  }),
};

const KINDS = [TYPED, REPORTED, UNTOLD];
const EACH = KINDS.flatMap((kind) =>
  BOTH.map((waits) => ({ call: kind.call, what: waits.what, kind, waits })),
);
const EACH_TOLD = EACH.filter(({ kind }) => kind.tells);

/** The session as the conversation is handed it, where a test changes what it sees of it. */
type Seen = (session: FlowSession) => FlowSession;

/** How the question is opened: with speech paused or not, how it is then read, and what is `Seen`. */
interface OpenedAs {
  readonly paused: boolean;
  readonly reads: 'question' | 'keysAlone';
  readonly seen?: Seen;
}
const AS_EVER: OpenedAs = { paused: false, reads: 'question' };

/** A call flow that is handed the session as `seen` gives it. */
function handed(flow: CallFlow, seen: Seen): CallFlow {
  let its: FlowSession | null = null;
  const view: Seen = (session) => (its ??= seen(session));
  return {
    prompts: flow.prompts,
    started: (session) => {
      flow.started(view(session));
    },
    key: (key, session) => {
      flow.key(key, view(session));
    },
    digitsCollected: (entry, session) => {
      flow.digitsCollected(entry, view(session));
    },
    speech: (turn, session) => {
      flow.speech(turn, view(session));
    },
    consented: (confirmation, session) => {
      flow.consented(confirmation, view(session));
    },
    confirmationEnded: (confirmation, reason, session) => {
      flow.confirmationEnded(confirmation, reason, view(session));
    },
    gateKey: (result, pending, session) => {
      flow.gateKey?.(result, pending, view(session));
    },
    gateAnswer: (result, pending, session) => {
      flow.gateAnswer?.(result, pending, view(session));
    },
    ended: (source, session) => {
      flow.ended(source, view(session));
    },
  };
}

/** A call of that kind on which the question has just been sent, read as `reads` says. */
async function opened(
  { track, parts }: Kind,
  waits: Waits,
  { paused, reads, seen }: OpenedAs = AS_EVER,
): Promise<Talk> {
  let there = false;
  const resolver = wordsResolver();
  const h = await staffedCall({
    track: (scripted) => track(scripted, () => there),
    ...(seen === undefined
      ? { parts: (real: ConversationParts) => ({ ...real, resolver }) }
      : {
          flow: (deps: DialogDeps) =>
            handed(createConversationFlow(deps, { ...conversationParts(deps), resolver }), seen),
        }),
  });
  await waits.before(h, async () => {
    if (paused) expect(await pressKey(h, '*')).toEqual([SPEECH_PAUSED]);
  });
  there = true;
  const talk: Talk = { h, resolver, ...parts(h) };
  expect((await pressKey(h, waits.key)).at(-1)).toBe(waits[reads]);
  return talk;
}

/**
 * From a question heard to its end to the beginning of a "Yes." that counts: the word comes half a
 * second later, and one that comes sooner than 3.12 seconds after the question does not count.
 */
const QUESTION_HEARD_MS = 2_620;

/** The caller says this, and the call answers: every line sent for it. */
async function answer(
  { h }: Pick<Talk, 'h'>,
  words: string,
  afterMs = 100,
): Promise<readonly string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.utter(words, afterMs);
  await h.settle();
  return h.fresh();
}

/** The same for words that the resolver takes to be this. */
function answerAs(talk: Talk, resolution: Resolution): Promise<readonly string[]> {
  talk.resolver.next = resolution;
  return answer(talk, 'Tell me a story about a fox.');
}

/** How often a request was sent, or withdrawn, for what waits. */
const acts = ({ h }: Talk, { step }: Waits): number =>
  h.trace.filter((entry) => entry === step).length;

/** How the latest request stands, as the caller is told of it. */
const statusOf = ({ h }: Talk): string =>
  requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());

/** The caller cuts in, and says something that comes to nothing. Every line said for it. */
interface Failure {
  readonly failure: string;
  readonly happens: (talk: Talk) => Promise<readonly string[]>;
  readonly line: (waits: Waits) => string;
}

const YES_OVER_IT: Failure = {
  failure: 'a yes over the question',
  happens: (talk) => {
    talk.cutsIn();
    return answer(talk, 'Yes.');
  },
  line: (waits) => waits.tooEarly,
};
/** Words that the resolver takes to be something that the call cannot take up now. */
interface ForNothing extends Failure {
  readonly resolution: Resolution;
}
const WORDS_FOR_NOTHING: readonly ForNothing[] = [
  { failure: 'an unsupported request', resolution: UNSUPPORTED, line: CANNOT_HELP },
  { failure: 'words that could not be made out', resolution: TIMEOUT, line: SORRY },
  { failure: 'that the caller is finished', resolution: FINISHED, line: CANNOT_HELP },
].map(({ failure, resolution, line }) => ({
  failure,
  resolution,
  happens: (talk) => {
    talk.cutsIn();
    return answerAs(talk, resolution);
  },
  line: () => line,
}));

/* ------------------------------------------------------------------------------------------ *
 * After answers that came to nothing
 * ------------------------------------------------------------------------------------------ */

describe('[T06] answers in a row that came to nothing', () => {
  const FAILURES = [YES_OVER_IT, ...WORDS_FOR_NOTHING];

  it.each(EACH_TOLD.flatMap((on) => FAILURES.map((failure) => ({ ...on, ...failure }))))(
    '[T06][F05] $call, $what, $failure: from the second on the question comes with the keys, and it is asked every time',
    async ({ kind, waits, happens, line }) => {
      const talk = await opened(kind, waits);
      expect(await happens(talk)).toEqual([line(waits), waits.question]);
      for (let more = 0; more < 5; more += 1) {
        expect(await happens(talk)).toEqual([line(waits), waits.withKeys]);
      }
      await talk.heard();
      expect(await answer(talk, 'Yes.', QUESTION_HEARD_MS)).toEqual([statusOf(talk)]);
      expect(acts(talk, waits)).toBe(1);
    },
  );

  it.each(BOTH.flatMap((waits) => WORDS_FOR_NOTHING.map((failure) => ({ ...failure, waits }))))(
    '[T06][F05] a call that is told nothing of what it has played, $waits.what, $failure: from the second on the question comes with the keys there too, and nothing is sent',
    async ({ waits, happens, line }) => {
      const talk = await opened(UNTOLD, waits);
      expect(await happens(talk)).toEqual([line(waits), waits.question]);
      for (let more = 0; more < 4; more += 1) {
        expect(await happens(talk)).toEqual([line(waits), waits.withKeys]);
      }
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] a call that is told nothing of what it has played, $what: a second yes that does not count brings the keys, over the question or after it, and the third in a row hears that nothing can come of it',
    async (waits) => {
      const uncertain: Failure = {
        failure: 'a yes after it',
        happens: (talk) => answer(talk, 'Yes.'),
        line: () => waits.uncertain,
      };
      for (const first of [YES_OVER_IT, uncertain]) {
        for (const second of [YES_OVER_IT, uncertain]) {
          for (const third of [YES_OVER_IT, uncertain]) {
            const talk = await opened(UNTOLD, waits);
            expect(await first.happens(talk)).toEqual([first.line(waits), waits.question]);
            expect(await second.happens(talk)).toEqual([second.line(waits), waits.withKeys]);
            expect(await third.happens(talk)).toEqual([waits.cannotTell]);
            expect(acts(talk, waits)).toBe(0);
          }
        }
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The caller asks for the keys
 * ------------------------------------------------------------------------------------------ */

/** One way to have the question read once more. */
interface Again {
  readonly again: string;
  readonly by: (talk: Talk) => Promise<readonly string[]>;
}

const REPLAY: Again = {
  again: 'cut off, and read again by itself',
  by: async ({ h, cutsIn }) => {
    cutsIn();
    await h.settle(holdWaitMs(h));
    return h.fresh();
  },
};
const SEVEN: Again = {
  again: 'by a 7',
  by: async (talk) => {
    await talk.heard();
    return pressKey(talk.h, '7');
  },
};
const REPEAT: Again = {
  again: 'by a repeat asked for',
  by: async (talk) => {
    await talk.heard();
    const atOnce = await answer(talk, 'Say that again.');
    // Words that cut the reading off have it read by itself, once the caller has been quiet.
    await talk.h.settle(holdWaitMs(talk.h) - 1);
    return [...atOnce, ...talk.h.fresh()];
  },
};
const IN_SPEECH: readonly Again[] = [
  REPEAT,
  { again: 'for a yes that does not count', by: (talk) => YES_OVER_IT.happens(talk) },
  ...WORDS_FOR_NOTHING.map(({ failure, happens }) => ({ again: `for ${failure}`, by: happens })),
];
const EVERY_WAY = [REPLAY, SEVEN, ...IN_SPEECH];

describe('[T06] the caller asks which keys there are', () => {
  it.each(EACH)(
    '[T06][F05] $call, $what: the question comes with them at once, and in every reading from then on, whatever has it read',
    async ({ kind, waits }) => {
      for (const { again, by } of EVERY_WAY) {
        const talk = await opened(kind, waits);
        expect(await answer(talk, 'Which keys can I press?')).toEqual([waits.withKeys]);
        expect((await by(talk)).at(-1), again).toBe(waits.withKeys);
        // And in the one after that.
        expect((await REPEAT.by(talk)).at(-1), again).toBe(waits.withKeys);
        expect(acts(talk, waits)).toBe(0);
      }
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: until a question about the bill is answered',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits);
      await answer(talk, 'Which keys can I press?');
      await talk.heard();
      const answered = await answerAs(talk, TOTAL);
      expect(answered, 'the answer, and the question again').toHaveLength(2);
      expect(answered.at(-1), 'without the keys').toBe(waits.question);
      expect((await REPEAT.by(talk)).at(-1)).toBe(waits.question);
      // Asked for again, they are back.
      expect((await answer(talk, 'Which keys can I press?')).at(-1)).toBe(waits.withKeys);
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: and not for the next one, once this one has ended',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits);
      await answer(talk, 'Which keys can I press?');
      expect(await answer(talk, 'No.')).toEqual([waits.cancelled]);
      await talk.h.settle(100);
      if (waits === DRAFT) await chooseCoffee(talk.h);
      expect((await pressKey(talk.h, waits.key)).at(-1)).toBe(waits.question);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Speech is paused
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a question opened by key while speech is paused', () => {
  const PAUSED: OpenedAs = { paused: true, reads: 'keysAlone' };

  it.each(EACH)(
    '[T06][F05] $call, $what: every reading has the keys alone, since nothing said can be an answer',
    async ({ kind, waits }) => {
      for (const { again, by } of [REPLAY, SEVEN]) {
        const talk = await opened(kind, waits, PAUSED);
        for (let time = 0; time < 2; time += 1) {
          expect((await by(talk)).at(-1), again).toBe(waits.keysAlone);
        }
        // Words are dropped, and have nothing read.
        for (const words of ['Yes.', 'No.', 'Which keys can I press?']) {
          expect(await answer(talk, words), words).toEqual([]);
        }
        expect(stageOf(talk.h)).toBe('reading');
        expect(acts(talk, waits)).toBe(0);
      }
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: also when a 7 asks for it once it is no longer read by itself',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits, PAUSED);
      for (let cut = 1; cut < MAX_INTERRUPTED_READBACKS; cut += 1) await REPLAY.by(talk);
      // Speech is paused, so the line that stops the replays has the keys alone, for what waits.
      expect(await REPLAY.by(talk)).toEqual([stoppedLine(talk.h)]);
      expect(await pressKey(talk.h, '7')).toEqual([waits.keysAlone]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH_TOLD)(
    '[T06][F05] $call, $what: a 1 after it was heard counts',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits, PAUSED);
      await talk.heard();
      await pressKey(talk.h, '1');
      expect(acts(talk, waits)).toBe(1);
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: nothing is asked in a silence, and it runs out',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits, PAUSED);
      await talk.heard();
      await talk.h.settle(60_000);
      expect(talk.h.fresh()).toEqual([waits.timedOut]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: once a star has turned speech on, the next reading names no key and says how to answer in words',
    async ({ kind, waits }) => {
      for (const { again, by } of EVERY_WAY) {
        const talk = await opened(kind, waits, PAUSED);
        expect(await pressKey(talk.h, '*')).toEqual([SPEECH_RESUMED]);
        expect((await by(talk)).at(-1), again).toBe(waits.question);
        expect(acts(talk, waits)).toBe(0);
      }
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: it is decided as the reading is sent, not as it is asked for',
    async ({ kind, waits }) => {
      const { asks, question } = waits;
      const questionsIn = (lines: readonly string[]): readonly string[] =>
        lines.filter((line) => line.startsWith(asks));

      // A 7 and a star at once: speech is on by the time the reading is sent.
      const bySeven = await opened(kind, waits, PAUSED);
      await bySeven.heard();
      bySeven.h.press('7*');
      await bySeven.h.settle();
      expect(questionsIn(bySeven.h.fresh())).toEqual([question]);

      // The star comes while the call waits to read a question that was cut off again.
      const cut = await opened(kind, waits, PAUSED);
      cut.cutsIn();
      await cut.h.settle(1_000);
      expect(await pressKey(cut.h, '*')).toEqual([SPEECH_RESUMED]);
      await cut.h.settle(holdWaitMs(cut.h));
      expect(questionsIn(cut.h.fresh())).toEqual([question]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * What follows a question read again
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the question comes again after a line that nothing came of the words', () => {
  const CASES = EACH_TOLD.flatMap((on) => WORDS_FOR_NOTHING.map((words) => ({ ...on, ...words })));

  it.each(CASES)(
    '[T06][F05] $call, $what, $failure: the first 1 after it was heard counts, since nothing holds it any more',
    async ({ kind, waits, line, resolution }) => {
      for (const before of ['heard to its end', 'cut off'] as const) {
        const talk = await opened(kind, waits);
        if (before === 'cut off') talk.cutsIn();
        else await talk.heard();
        expect(await answerAs(talk, resolution)).toEqual([line(waits), waits.question]);
        await talk.heard();
        expect(stageOf(talk.h)).toBe('armed');
        expect(await pressKey(talk.h, '1'), before).toEqual([
          requestStatusAnswer(talk.h.fakes.request.latest(), talk.h.fakes.query.view()),
        ]);
        expect(acts(talk, waits), before).toBe(1);
      }
    },
  );

  it.each(CASES)(
    '[T06][F05] $call, $what, $failure: a 1 before that sends nothing, though the question was heard before',
    async ({ kind, waits, line, resolution }) => {
      const talk = await opened(kind, waits);
      await talk.heard();
      expect(await answerAs(talk, resolution)).toEqual([line(waits), waits.question]);
      await pressKey(talk.h, '1');
      expect(acts(talk, waits)).toBe(0);
    },
  );
});

describe('[T06] a caller who says nothing, on a call that is told nothing of what it has played', () => {
  it.each(BOTH)(
    '[T06][F05] $what: hears the question again as often as its time allows, a request once and an offer twice, and then how it ended; nothing is sent, and nothing more is said',
    async (waits) => {
      const talk = await opened(UNTOLD, waits);
      await talk.h.settle(60_000);
      const lines = talk.h.fresh();
      const readings = lines.filter((line) => line === waits.question).length;
      expect(readings).toBe(waits === DRAFT ? 1 : 2);
      expect(lines).toEqual([
        ...Array.from({ length: readings }, () => [waits.uncertain, waits.question]).flat(),
        waits.timedOut,
      ]);
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(acts(talk, waits)).toBe(0);
      await talk.h.settle(120_000);
      expect(talk.h.fresh()).toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Help once the call has said that it still cannot tell whether the question was heard
 * ------------------------------------------------------------------------------------------ */

const HELP: Resolution = { kind: 'help' };
const HELP_WHILE_IT_WAITS =
  'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.';
/** No yes can count there until a reading has been heard to its end: help offers only the no. */
const helpOnceGivenUp = (waits: Waits): string =>
  waits === DRAFT
    ? 'You can say no to cancel your request, or ask about your bill. To hear the keys, say, which keys.'
    : 'You can say no to keep your request, or ask about your bill. To hear the keys, say, which keys.';

/** A call on which yes after yes came to nothing, until it said that nothing can come of one. */
async function givenUp(kind: Kind, waits: Waits, seen?: Seen): Promise<Talk> {
  const talk = await opened(kind, waits, seen === undefined ? AS_EVER : { ...AS_EVER, seen });
  for (const due of [waits.question, waits.withKeys, waits.cannotTell]) {
    expect((await answer(talk, 'Yes.')).at(-1), 'what a yes gets').toBe(due);
  }
  expect(talk.h.callSession.gate.pending()?.gaveUp, 'and the gate says so').toBe(true);
  expect(acts(talk, waits)).toBe(0);
  return talk;
}

describe('[T06][T12] help once the call cannot tell whether the question was heard', () => {
  it.each(BOTH)(
    '[T06][T12] a call that is told nothing of what it has played, $what: help, on the closed list and as the model reads it, offers the no and the bill, with no yes and no key; no question follows, and nothing is sent',
    async (waits) => {
      const talk = await givenUp(UNTOLD, waits);
      const sent = talk.h.fakes.requests.sent().length;
      expect(await answer(talk, 'Help.')).toEqual([helpOnceGivenUp(waits)]);
      expect(await answerAs(talk, HELP)).toEqual([helpOnceGivenUp(waits)]);
      expect(await answer(talk, 'What can I say?')).toEqual([helpOnceGivenUp(waits)]);
      await talk.h.settle(holdWaitMs(talk.h));
      expect(talk.h.fresh(), 'no question of its own accord').toEqual([]);
      expect(talk.h.callSession.gate.pending()?.gaveUp, 'it still waits, given up').toBe(true);
      expect(acts(talk, waits)).toBe(0);
      expect(talk.h.fakes.requests.sent()).toHaveLength(sent);
    },
  );

  it.each(BOTH)(
    '[T06][T12] a call that is told nothing of what it has played, $what: the no that help names ends it, and nothing is sent or withdrawn',
    async (waits) => {
      const talk = await givenUp(UNTOLD, waits);
      const sent = talk.h.fakes.requests.sent().length;
      expect(await answer(talk, 'Help.')).toEqual([helpOnceGivenUp(waits)]);
      expect(await answer(talk, 'No.')).toEqual([waits.cancelled]);
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(acts(talk, waits)).toBe(0);
      expect(talk.h.fakes.requests.sent()).toHaveLength(sent);
      if (waits === WITHDRAWAL) {
        expect(talk.h.fakes.request.open(), 'the request is kept').not.toBeNull();
      }
    },
  );

  it.each(BOTH)(
    '[T06][T12] a phone call that is told what it has played, $what: after a 7 and a reading heard to its end, help offers yes and no again, the question follows, and a yes counts once',
    async (waits) => {
      const talk = await givenUp(REPORTED, waits);
      expect(await answer(talk, 'Help.')).toEqual([helpOnceGivenUp(waits)]);
      expect((await pressKey(talk.h, '7')).at(-1), 'a 7 has it read').toBe(waits.question);
      await talk.heard();
      const pending = talk.h.callSession.gate.pending();
      expect(pending?.state).toBe('armed');
      expect(pending, 'no longer given up').not.toHaveProperty('gaveUp');
      expect(await answer(talk, 'Help.')).toEqual([HELP_WHILE_IT_WAITS, waits.question]);
      await talk.heard();
      expect(await answer(talk, 'Yes.', QUESTION_HEARD_MS)).toEqual([statusOf(talk)]);
      expect(acts(talk, waits)).toBe(1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Help while a request waits and the bill cannot be checked
 * ------------------------------------------------------------------------------------------ */

/** The question of a request cannot be read then, so no yes can count: help offers the no alone. */
const HELP_UNCHECKED = 'You can say no to cancel your request. To hear the keys, say, which keys.';
/**
 * Said in place of the question of a request while the bill cannot be checked: with no key; with the
 * keys, once they are due; and with the keys alone while speech is paused.
 */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
const WITHHELD_KEYS_ALONE =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';

/** The call can no longer check the bill, or can again. Nothing is said for either. */
async function billCheckable({ h }: Talk, checkable: boolean): Promise<void> {
  h.fakes.register.setAvailability(checkable ? null : 'gap');
  await h.settle();
  expect(h.fresh(), 'what is said as that changes').toEqual([]);
}

/** A state a request waits in, and what follows help there while the bill cannot be checked. */
interface Unchecked {
  readonly state: string;
  readonly reach: () => Promise<Talk>;
  /** After the line of help. */
  readonly then: readonly string[];
  readonly follows: string;
}

const UNCHECKED: readonly Unchecked[] = [
  {
    state: 'a request heard to its end',
    reach: async () => {
      const talk = await opened(TYPED, DRAFT);
      await talk.heard();
      return talk;
    },
    then: [WITHHELD],
    follows: 'the line in place of the question follows',
  },
  {
    state: 'a request whose replays stopped after three interruptions',
    reach: async () => {
      const talk = await opened(TYPED, DRAFT);
      for (let cut = 1; cut < MAX_INTERRUPTED_READBACKS; cut += 1) await REPLAY.by(talk);
      expect(await REPLAY.by(talk)).toEqual([stoppedLine(talk.h)]);
      return talk;
    },
    then: [WITHHELD],
    follows: 'the line in place of the question follows',
  },
  {
    state:
      'a request on which the call has said that it still cannot tell whether the question was heard',
    reach: () => givenUp(UNTOLD, DRAFT),
    then: [],
    follows: 'nothing follows',
  },
];

describe('[T06][T12] help while a request waits and the bill cannot be checked', () => {
  it.each(UNCHECKED)(
    '[T06][T12] $state: help, on the closed list and as the model reads it, offers the no alone, with no yes, no bill and no key, and $follows; a yes and a 1 then send nothing',
    async ({ reach, then }) => {
      const talk = await reach();
      await billCheckable(talk, false);
      expect(await answer(talk, 'Help.')).toEqual([HELP_UNCHECKED, ...then]);
      expect(await answerAs(talk, HELP)).toEqual([HELP_UNCHECKED, ...then]);
      await talk.h.settle(holdWaitMs(talk.h));
      expect(talk.h.fresh(), 'nothing more of its own accord').toEqual([]);

      await answer(talk, 'Yes.', QUESTION_HEARD_MS);
      await talk.h.settle(holdWaitMs(talk.h));
      expect(acts(talk, DRAFT), 'sent for a yes').toBe(0);
      await pressKey(talk.h, '1');
      await talk.h.settle(holdWaitMs(talk.h));
      expect(acts(talk, DRAFT), 'sent for a 1').toBe(0);
      expect(talk.h.fakes.requests.sent()).toEqual([]);
      expect(talk.h.callSession.gate.pending()?.subject.kind, 'it still waits').toBe('draft');
    },
  );

  it.each(UNCHECKED)(
    '[T06][T12] $state: the no that help names cancels the request, and nothing is sent',
    async ({ reach, then }) => {
      const talk = await reach();
      await billCheckable(talk, false);
      expect(await answer(talk, 'Help.')).toEqual([HELP_UNCHECKED, ...then]);
      expect(await answer(talk, 'No.')).toEqual([DRAFT.cancelled]);
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(acts(talk, DRAFT)).toBe(0);
      expect(talk.h.fakes.requests.sent()).toEqual([]);
    },
  );

  it('[T06][T12] a request heard to its end, help asked for while the bill cannot be checked, which can be checked again before the line is sent: help offers yes and no, and the question follows', async () => {
    const talk = await opened(TYPED, DRAFT);
    await talk.heard();
    await billCheckable(talk, false);
    talk.h.speak('Help.');
    await answerArrives();
    expect(talk.h.fresh(), 'what is sent before the bill can be checked again').toEqual([]);
    talk.h.fakes.register.setAvailability(null);
    await talk.h.settle();
    expect(talk.h.fresh()).toEqual([HELP_WHILE_IT_WAITS, DRAFT.question]);
  });

  it('[T06][T12] a request heard to its end, help asked for while the bill can be checked, which cannot be any more before the line is sent: help offers the no alone, and the line in place of the question follows', async () => {
    const talk = await opened(TYPED, DRAFT);
    await talk.heard();
    talk.h.speak('Help.');
    await answerArrives();
    expect(talk.h.fresh(), 'what is sent before the bill can no longer be checked').toEqual([]);
    talk.h.fakes.register.setAvailability('gap');
    await talk.h.settle();
    expect(talk.h.fresh()).toEqual([HELP_UNCHECKED, WITHHELD]);
    expect(acts(talk, DRAFT)).toBe(0);
  });

  it('[T06][T12] a request on which the call has said that it still cannot tell, whose item changed while the bill could not be checked: the look at the bill as help is sent finds that out and ends the request, so help offers no answer to it; the call then says that the item changed, and nothing is sent', async () => {
    const talk = await givenUp(UNTOLD, DRAFT);
    const { query, register } = talk.h.fakes;
    await billCheckable(talk, false);
    register.setQuantity(COFFEE, 3);
    talk.h.speak('Help.');
    await answerArrives();
    expect(talk.h.fresh(), 'what is sent before the call looks at the bill').toEqual([]);
    expect(talk.h.callSession.gate.pending()?.gaveUp, 'it still waits, given up').toBe(true);
    const own = query.view.bind(query);
    vi.spyOn(query, 'view').mockImplementationOnce(() => {
      register.setAvailability(null);
      return own();
    });
    await talk.h.settle();
    expect(talk.h.fresh()).toEqual([
      'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. You can also ask the cashier to add an item, or for help. To hear the keys, say, which keys.',
      'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
    ]);
    expect(talk.h.callSession.gate.pending(), 'the request has ended').toBeNull();
    expect(acts(talk, DRAFT)).toBe(0);
  });

  it('[T06][T12] an offer to withdraw heard to its end, the bill not checkable: help offers yes and no as ever, the question follows, and a yes to it withdraws the request, once', async () => {
    const talk = await opened(TYPED, WITHDRAWAL);
    await talk.heard();
    await billCheckable(talk, false);
    expect(await answer(talk, 'Help.')).toEqual([HELP_WHILE_IT_WAITS, WITHDRAWAL.question]);
    expect(await answerAs(talk, HELP)).toEqual([HELP_WHILE_IT_WAITS, WITHDRAWAL.question]);
    await talk.heard();
    await answer(talk, 'Yes.', QUESTION_HEARD_MS);
    expect(acts(talk, WITHDRAWAL)).toBe(1);
  });

  it('[T06][T12] an offer to withdraw on which the call has said that it still cannot tell, the bill not checkable: help offers the no that keeps the request, and the bill, as ever', async () => {
    const talk = await givenUp(UNTOLD, WITHDRAWAL);
    await billCheckable(talk, false);
    expect(await answer(talk, 'Help.')).toEqual([helpOnceGivenUp(WITHDRAWAL)]);
    expect(await answerAs(talk, HELP)).toEqual([helpOnceGivenUp(WITHDRAWAL)]);
    expect(acts(talk, WITHDRAWAL)).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The line in place of the question of a request while the bill cannot be checked
 * ------------------------------------------------------------------------------------------ */

/** How often the model was asked for words of the caller. */
const askedModel = ({ h }: Talk): number =>
  h.trace.filter((entry) => entry === 'resolver.resolve').length;

/** The register's feed is lost: the bill is stale from now on, which a staffed call says once. */
async function feedLost({ h }: Talk): Promise<void> {
  h.fakes.register.setAvailability('stale');
  await h.settle();
  expect(h.fresh()).toEqual([feedLossLine()]);
}

/** A request whose question was heard, on a call that has lost the register's feed since. */
async function unread(kind: Kind): Promise<Talk> {
  const talk = await opened(kind, DRAFT);
  await talk.heard();
  await feedLost(talk);
  return talk;
}

/**
 * "Repeat.", and everything said for it: on a call that is told nothing the words may have cut the
 * question off, and it is then tried again once the caller has been quiet.
 */
async function repeats(talk: Talk): Promise<readonly string[]> {
  const atOnce = await answer(talk, 'Repeat.');
  if (atOnce.length > 0) return atOnce;
  await talk.h.settle(holdWaitMs(talk.h) - 1);
  return talk.h.fresh();
}

/** A key that the gate does nothing for, and the line for it, which waits for more such keys first. */
async function idleKey({ h }: Talk, key: '1' | '5'): Promise<readonly string[]> {
  expect(await pressKey(h, key)).toEqual([]);
  await h.settle(coalesceMs(h));
  return h.fresh();
}

describe('[T06] the line in place of the question while the bill cannot be checked', () => {
  it.each(KINDS)(
    '[T06][F05] $call: "Repeat." tries the question again, as often as it is said, the line names no key, and the model is asked for none of it; once the bill can be checked, "Repeat." reads the question',
    async (kind) => {
      const talk = await unread(kind);
      for (let time = 0; time < 3; time += 1) {
        expect(await repeats(talk)).toEqual([WITHHELD]);
      }
      await billCheckable(talk, true);
      expect(await answer(talk, 'Repeat.')).toEqual([DRAFT.question]);
      expect(askedModel(talk)).toBe(0);
      expect(acts(talk, DRAFT)).toBe(0);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: "No." after the line cancels the request, the model is not asked, and nothing is sent',
    async (kind) => {
      const talk = await unread(kind);
      expect(await repeats(talk)).toEqual([WITHHELD]);
      expect(await answer(talk, 'No.')).toEqual([DRAFT.cancelled]);
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(askedModel(talk)).toBe(0);
      expect(acts(talk, DRAFT)).toBe(0);
      expect(talk.h.fakes.requests.sent()).toEqual([]);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: a 7 that asks for the question gets the line that names no key as well, as long as nothing failed',
    async (kind) => {
      const talk = await unread(kind);
      expect((await pressKey(talk.h, '7')).at(-1)).toBe(WITHHELD);
      expect(await pressKey(talk.h, '7')).toEqual([WITHHELD]);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: once the caller has asked which keys there are, the line names them, until a question about the bill is answered, which it cannot be meanwhile',
    async (kind) => {
      const talk = await unread(kind);
      expect(await answer(talk, 'Which keys can I press?')).toEqual([WITHHELD_WITH_KEYS]);
      expect(await repeats(talk)).toEqual([WITHHELD_WITH_KEYS]);
      expect((await answerAs(talk, TOTAL)).at(-1), 'no fact was given').toBe(WITHHELD_WITH_KEYS);
      await billCheckable(talk, true);
      expect((await answerAs(talk, TOTAL)).at(-1)).toBe(DRAFT.question);
      await talk.heard();
      await feedLost(talk);
      expect(await repeats(talk)).toEqual([WITHHELD]);
    },
  );

  it.each(KINDS.flatMap((kind) => WORDS_FOR_NOTHING.map((failure) => ({ ...failure, kind }))))(
    '[T06][F05] $kind.call, $failure: from the second in a row on the line names the keys, and no more after a turn that was understood',
    async ({ kind, resolution, line }) => {
      const talk = await unread(kind);
      expect(await answerAs(talk, resolution)).toEqual([line(DRAFT), WITHHELD]);
      for (let more = 0; more < 2; more += 1) {
        expect(await answerAs(talk, resolution)).toEqual([line(DRAFT), WITHHELD_WITH_KEYS]);
      }
      expect((await answerAs(talk, TOTAL)).at(-1)).toBe(WITHHELD);
      expect(await answerAs(talk, resolution)).toEqual([line(DRAFT), WITHHELD]);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: a yes after the line does not count, and the second in a row brings the keys',
    async (kind) => {
      const talk = await unread(kind);
      expect(await repeats(talk)).toEqual([WITHHELD]);
      expect(await answer(talk, 'Yes.')).toEqual([DRAFT.notCounted, WITHHELD]);
      expect(await answer(talk, 'Yes.')).toEqual([DRAFT.notCounted, WITHHELD_WITH_KEYS]);
      expect(acts(talk, DRAFT)).toBe(0);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: a key that does nothing is answered with the keys at once, and the next reading asked for goes by the answers that failed again',
    async (kind) => {
      const talk = await unread(kind);
      expect(await repeats(talk)).toEqual([WITHHELD]);
      expect(await idleKey(talk, '5')).toEqual([WITHHELD_WITH_KEYS]);
      expect(await idleKey(talk, '1')).toEqual([WITHHELD_WITH_KEYS]);
      expect(await repeats(talk)).toEqual([WITHHELD]);
      expect(acts(talk, DRAFT)).toBe(0);
    },
  );

  it.each(KINDS)(
    '[T06][F05] $call: with speech paused the line has the keys alone, for a 7 and for a key that does nothing; a star before it is sent gives it with no key',
    async (kind) => {
      const talk = await opened(kind, DRAFT, { paused: true, reads: 'keysAlone' });
      await talk.heard();
      await billCheckable(talk, false);
      expect((await pressKey(talk.h, '7')).at(-1)).toBe(WITHHELD_KEYS_ALONE);
      expect(await idleKey(talk, '5')).toEqual([WITHHELD_KEYS_ALONE]);
      talk.h.press('7*');
      await talk.h.settle();
      expect(talk.h.fresh().filter((line) => line.startsWith('I cannot check'))).toEqual([
        WITHHELD,
      ]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Words that come to nothing once the call has said that it still cannot tell whether the question
 * was heard
 * ------------------------------------------------------------------------------------------ */

/** What can be done there, with what to say before each key. */
const WHAT_ACTS: Readonly<Record<'draft' | 'withdrawal' | 'unchecked', string>> = {
  draft: ' Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  withdrawal:
    ' Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
  unchecked: ' Say repeat or press 7 to try again, or say no or press 2 to cancel it.',
};
const whatActs = (waits: Waits): string =>
  waits === DRAFT ? WHAT_ACTS.draft : WHAT_ACTS.withdrawal;

/** A line for such words: at the first failure in a row, and what it says before what can be done. */
interface Lost {
  readonly failure: string;
  readonly resolution: Resolution;
  readonly first: string;
  readonly lead: string;
}

const SORRY_FIRST = "Sorry, I didn't catch that. Please say it again.";
const CANNOT_HELP_FIRST = "I can't help with that. Say help to hear what you can ask.";

const MODEL_LATE: Lost = {
  failure: 'the model does not answer in time',
  resolution: TIMEOUT,
  first: SORRY_FIRST,
  lead: SORRY,
};
const NOT_SUPPORTED: Lost = {
  failure: 'an unsupported request',
  resolution: UNSUPPORTED,
  first: CANNOT_HELP_FIRST,
  lead: CANNOT_HELP,
};
const LOST: readonly Lost[] = [
  MODEL_LATE,
  {
    failure: 'the model is out of reach',
    resolution: { kind: 'recover', reason: 'unavailable' },
    first: SORRY_FIRST,
    lead: SORRY,
  },
  {
    failure: 'the model gives invalid output',
    resolution: { kind: 'recover', reason: 'invalid' },
    first: SORRY_FIRST,
    lead: SORRY,
  },
  NOT_SUPPORTED,
  {
    failure: 'that the caller is finished',
    resolution: FINISHED,
    first: CANNOT_HELP_FIRST,
    lead: CANNOT_HELP,
  },
];

const TWO_QUESTIONS_BACK: Resolution = { kind: 'recover', reason: 'clarificationLimit' };
const USE_THE_KEYPAD = 'You can use the keypad instead.';

/** The calls that can come there: the ones on which it may not be known what was heard. */
const EACH_UNSURE = EACH.filter(({ kind }) => kind !== TYPED);
const EACH_LOST = EACH_UNSURE.flatMap((on) => LOST.map((lost) => ({ ...on, ...lost })));

/** A question about the bill is answered there, and nothing follows: no answer in a row has failed. */
async function understoodThere(talk: Talk): Promise<void> {
  expect(await answerAs(talk, TOTAL), 'the answer, and no question after it').toHaveLength(1);
}

/** Nothing more is said by itself, nothing was sent, and the call has still given up on it. */
async function nothingMore(talk: Talk, waits: Waits): Promise<void> {
  await talk.h.settle(holdWaitMs(talk.h));
  expect(talk.h.fresh(), 'said of its own accord').toEqual([]);
  expect(talk.h.callSession.gate.pending()?.gaveUp, 'it still waits, given up').toBe(true);
  expect(acts(talk, waits)).toBe(0);
}

describe('[T06][T12] words the call cannot take up once it has said that it still cannot tell', () => {
  it.each(EACH_LOST)(
    '[T06][T12] $call, $what, $failure: the first in a row asks for the words again and names no key, every later one says what acts, with what to say before each key, and no question follows any',
    async ({ kind, waits, resolution, first, lead }) => {
      const talk = await givenUp(kind, waits);
      await understoodThere(talk);
      expect(await answerAs(talk, resolution)).toEqual([first]);
      for (let more = 0; more < 3; more += 1) {
        expect(await answerAs(talk, resolution)).toEqual([lead + whatActs(waits)]);
      }
      await nothingMore(talk, waits);
    },
  );

  it.each(EACH_LOST)(
    '[T06][T12] $call, $what, $failure: after the yeses that came to nothing the very first says what acts, since they count in the same row',
    async ({ kind, waits, resolution, lead }) => {
      const talk = await givenUp(kind, waits);
      expect(await answerAs(talk, resolution)).toEqual([lead + whatActs(waits)]);
      await nothingMore(talk, waits);
    },
  );

  it.each(BOTH)(
    '[T06][T12] a call that is told nothing of what it has played, $what: one yes that failed before is enough: after a silence, a yes, an answer about the bill, which begins the count again, and one more yes, the first words that come to nothing are the second in a row',
    async (waits) => {
      const talk = await opened(UNTOLD, waits);
      const lines: string[] = [];
      for (let second = 0; second < 30 && lines.length < 2; second += 1) {
        await talk.h.settle(1_000);
        lines.push(...talk.h.fresh());
      }
      expect(lines).toEqual([waits.uncertain, waits.question]);
      expect(await answer(talk, 'Yes.')).toEqual([waits.uncertain, waits.question]);
      expect((await answerAs(talk, TOTAL)).at(-1)).toBe(waits.question);
      expect(await answer(talk, 'Yes.')).toEqual([waits.cannotTell]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
    },
  );

  it('[T06][T12] the same for an offer to withdraw, which has the time for two silences: after both and one yes, the first words that come to nothing are the second in a row', async () => {
    const talk = await opened(UNTOLD, WITHDRAWAL);
    const { uncertain, question, cannotTell } = WITHDRAWAL;
    const lines: string[] = [];
    // In short steps: little of the offer's time is left after the second silence.
    for (let waited = 0; waited < 44_000 && lines.length < 4; waited += 100) {
      await talk.h.settle(100);
      lines.push(...talk.h.fresh());
    }
    expect(lines).toEqual([uncertain, question, uncertain, question]);
    expect(await answer(talk, 'Yes.')).toEqual([cannotTell]);
    expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(WITHDRAWAL)]);
  });

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: the line after two questions back says what acts at once, and so does every failure after it',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await understoodThere(talk);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD + whatActs(waits)]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD + whatActs(waits)]);
      await nothingMore(talk, waits);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: every turn that was understood sets the row back: an answer about the bill, and help',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      for (const understood of [
        () => understoodThere(talk),
        async () => {
          expect(await answer(talk, 'Help.')).toEqual([helpOnceGivenUp(waits)]);
        },
      ]) {
        await understood();
        expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
        expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP + whatActs(waits)]);
      }
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: each failure counts once: after one of them the question that is asked for comes without its keys, and after two with them',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await understoodThere(talk);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      expect((await answer(talk, 'Repeat.')).at(-1)).toBe(waits.question);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP + whatActs(waits)]);
      expect((await answer(talk, 'Repeat.')).at(-1)).toBe(waits.withKeys);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: these failures do not count for the call: once what waits was cancelled, the next one is the first in its row',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
      expect(await answer(talk, 'No.')).toEqual([waits.cancelled]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([
        "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.",
      ]);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: while the bill cannot be checked, a request is offered to try again, and an offer is worded as ever; the first in a row names no key',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await billCheckable(talk, false);
      const due = waits === DRAFT ? WHAT_ACTS.unchecked : WHAT_ACTS.withdrawal;
      for (const { resolution, lead } of [MODEL_LATE, NOT_SUPPORTED]) {
        expect(await answerAs(talk, resolution)).toEqual([lead + due]);
      }
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD + due]);
      await understoodThere(talk);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      await nothingMore(talk, waits);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: what the line names is what acts: "Repeat." and 7 read the question, "No." and 2 end it, and nothing is sent',
    async ({ kind, waits }) => {
      for (const again of ['Repeat.', '7'] as const) {
        for (const no of ['No.', '2'] as const) {
          const talk = await givenUp(kind, waits);
          const asked = askedModel(talk);
          await answerAs(talk, TIMEOUT);
          const reading = again === '7' ? pressKey(talk.h, '7') : answer(talk, again);
          expect((await reading).at(-1), again).toBe(waits.withKeys);
          const ending = no === '2' ? pressKey(talk.h, '2') : answer(talk, no);
          expect(await ending, no).toEqual([waits.cancelled]);
          expect(talk.h.callSession.gate.pending()).toBeNull();
          expect(askedModel(talk) - asked, 'only the words that came to nothing').toBe(1);
          expect(acts(talk, waits)).toBe(0);
        }
      }
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Questions back, and the offer of the keypad after two of them, while a question waits
 * ------------------------------------------------------------------------------------------ */

const HOW_MANY = 'How many should remain?';
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';

/** "How many should remain?" about the coffee. */
function howMany({ h }: Talk): Resolution {
  const coffee = h.fakes.register.line(COFFEE);
  if (coffee === null) throw new Error('No coffee is on the bill.');
  return { kind: 'clarify', question: { kind: 'howManyRemain', item: coffee.item } };
}

/** The call asks something back: that question alone, and nothing is read after it. */
async function asksBack(talk: Talk): Promise<void> {
  expect(await answerAs(talk, howMany(talk))).toEqual([HOW_MANY]);
}

/** How many answers in a row have come to nothing, as the draft dialog counts them. */
type Count = () => number | undefined;

/** An opened question on a typed call, and its count. */
async function counted(waits: Waits): Promise<{ readonly talk: Talk; readonly count: Count }> {
  let count: Count = () => undefined;
  const resolver = wordsResolver();
  const h = await staffedCall({
    parts: (real) => {
      count = () => real.draft.asking?.failedInARow?.();
      return { ...real, resolver };
    },
  });
  await waits.before(h, () => Promise.resolve());
  expect((await pressKey(h, waits.key)).at(-1)).toBe(waits.question);
  return { talk: { h, resolver, ...TYPED.parts(h) }, count };
}

describe('[T06][T12] questions back while a question waits count as they do for the whole call', () => {
  it.each(EACH)(
    '[T06][T12] $call, $what: the offer of the keypad after two questions back counts as two failures, so the question after it has its keys at once, until a turn that was understood',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD, waits.withKeys]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.withKeys]);
      expect((await answerAs(talk, TOTAL)).at(-1)).toBe(waits.question);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP, waits.question]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH)(
    '[T06][T12] $call, $what: a failure, a question back and a failure: that one is the first again, so the question has no keys, and one more brings them',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.question]);
      await asksBack(talk);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP, waits.question]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.withKeys]);
      await asksBack(talk);
      expect(await answerAs(talk, TIMEOUT), 'after two of them too').toEqual([
        SORRY,
        waits.question,
      ]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH)(
    '[T06][T12] $call, $what: a failure, a question back and then the offer of the keypad: the question has its keys',
    async ({ kind, waits }) => {
      const talk = await opened(kind, waits);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.question]);
      await asksBack(talk);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD, waits.withKeys]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH)(
    '[T06][F05] $call, $what: a caller who asked for the keys goes on hearing them after a question back, until a question about the bill is answered; the offer of the keypad is no such wish',
    async ({ kind, waits }) => {
      const asked = await opened(kind, waits);
      expect(await answer(asked, 'Which keys can I press?')).toEqual([waits.withKeys]);
      await asksBack(asked);
      expect(await answerAs(asked, TIMEOUT)).toEqual([SORRY, waits.withKeys]);
      expect((await answerAs(asked, TOTAL)).at(-1)).toBe(waits.question);

      const offered = await opened(kind, waits);
      await answerAs(offered, TWO_QUESTIONS_BACK);
      await asksBack(offered);
      expect(await answerAs(offered, TIMEOUT)).toEqual([SORRY, waits.question]);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what, once the call has given up on the question: after a question back the first failure names no key, and the second says what acts',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await asksBack(talk);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      expect((await answer(talk, 'Repeat.')).at(-1), 'one failure').toBe(waits.question);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP + whatActs(waits)]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what, once the call has given up on the question: the offer of the keypad says what acts, and the question asked for after it has its keys',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await asksBack(talk);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD + whatActs(waits)]);
      await nothingMore(talk, waits);
      expect((await answer(talk, 'Repeat.')).at(-1)).toBe(waits.withKeys);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][T12] $what: each of the caller’s sentences counts once: one more for a failure, two at least for the offer of the keypad, and none after a question back',
    async (waits) => {
      const { talk, count } = await counted(waits);
      const row: (number | undefined)[] = [count()];
      for (const resolution of [
        TWO_QUESTIONS_BACK,
        TIMEOUT,
        TWO_QUESTIONS_BACK,
        howMany(talk),
        TIMEOUT,
        TWO_QUESTIONS_BACK,
        howMany(talk),
        howMany(talk),
        UNSUPPORTED,
        FINISHED,
        { kind: 'abandoned' } as const,
      ]) {
        await answerAs(talk, resolution);
        row.push(count());
      }
      expect(row).toEqual([0, 2, 3, 4, 0, 1, 2, 0, 0, 1, 2, 2]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it('[T06][F05] an offer to withdraw, a question back that is not asked, as a request is open: the line in its place begins the count again too, also when a step of it fails', async () => {
    for (const fails of [false, true]) {
      const { talk, count } = await counted(WITHDRAWAL);
      await answerAs(talk, TIMEOUT);
      await answerAs(talk, TIMEOUT);
      expect(count()).toBe(2);
      talk.resolver.marksQuestions = true;
      if (fails) {
        talk.resolver.forgetQuestion = () => {
          throw new Error('The question cannot be forgotten.');
        };
      }
      const said = await answerAs(talk, howMany(talk));
      expect(said[0]).toBe(REQUEST_OPEN);
      if (!fails) expect(said.slice(1)).toEqual([WITHDRAWAL.question]);
      expect(count(), fails ? 'a step failed' : 'no step failed').toBe(0);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, WITHDRAWAL.question]);
      expect(acts(talk, WITHDRAWAL)).toBe(0);
    }
  });

  it.each([
    { how: 'is not told of a question back', askedBack: undefined },
    {
      how: 'fails when it is told of one',
      askedBack: (): void => {
        throw new Error('The draft dialog cannot take it.');
      },
    },
  ])(
    '[T06][T12] with a draft dialog that $how, the question is asked back all the same, and no step has failed',
    async ({ askedBack }) => {
      const resolver = wordsResolver();
      const h = await staffedCall({
        parts: (real) => {
          const { asking } = real.draft;
          if (asking === undefined) throw new Error('The draft dialog tells of no answers.');
          const its: QuestionAsking = {
            again: (reason, session, atLeast) => {
              asking.again(reason, session, atLeast);
            },
            answered: () => {
              asking.answered();
            },
            ...(askedBack === undefined ? {} : { askedBack }),
          };
          return { ...real, resolver, draft: Object.assign({}, real.draft, { asking: its }) };
        },
      });
      const talk: Talk = { h, resolver, ...TYPED.parts(h) };
      await chooseCoffee(h);
      expect((await pressKey(h, '2')).at(-1)).toBe(DRAFT.question);
      await asksBack(talk);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, DRAFT.question]);
      expect(
        h.capture.records().filter(({ event }) => event === 'conversationFailed'),
        'steps logged as failed',
      ).toEqual([]);
    },
  );
});

describe('[T06] an answer once the call has said that it still cannot tell', () => {
  it.each(EACH_UNSURE)(
    '[T06][F05] $call, $what: a yes and a 1 send and withdraw nothing, after words that came to nothing as before them; the yes hears that line again, the 1 has the question read; and nothing is read by itself, to the end',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      for (let time = 0; time < 2; time += 1) {
        expect(await answer(talk, 'Yes.')).toEqual([waits.cannotTell]);
        await nothingMore(talk, waits);
        expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
        await nothingMore(talk, waits);
      }
      expect(await pressKey(talk.h, '1')).toEqual([waits.uncertain, waits.withKeys]);
      expect(acts(talk, waits)).toBe(0);
      await answerAs(talk, TIMEOUT);
      await nothingMore(talk, waits);
      await talk.h.settle(60_000);
      const rest = talk.h.fresh();
      expect(rest.at(-1)).toBe(waits.timedOut);
      expect(rest.filter((line) => line.startsWith(waits.asks))).toEqual([]);
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] a phone call that is told what it has played, $what: after words that came to nothing, a reading asked for and heard to its end lets a yes count, or a 1, once',
    async (waits) => {
      for (const by of ['yes', '1'] as const) {
        const talk = await givenUp(REPORTED, waits);
        expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
        expect((await answer(talk, 'Repeat.')).at(-1)).toBe(waits.withKeys);
        expect(acts(talk, waits), 'before it was heard').toBe(0);
        await talk.heard();
        const said =
          by === '1' ? await pressKey(talk.h, '1') : await answer(talk, 'Yes.', QUESTION_HEARD_MS);
        expect(said, by).toEqual([statusOf(talk)]);
        expect(acts(talk, waits), by).toBe(1);
      }
    },
  );
});

describe('[T06][T12] the line for such words goes by the state it is sent in, and keeps its number', () => {
  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: what waits is cancelled before the line is sent: it is worded as with nothing waiting',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      talk.resolver.next = TIMEOUT;
      talk.h.speak('Tell me a story about a fox.');
      await answerArrives();
      expect(talk.h.fresh(), 'sent before the key').toEqual([]);
      talk.h.press('2');
      await talk.h.settle();
      expect(talk.h.fresh()).toEqual([SORRY_FIRST, waits.cancelled]);
    },
  );

  it('[T06][T12] a request whose item changed while the bill could not be checked: the look at the bill as the line is sent ends the request, so the line offers no answer to it', async () => {
    const talk = await givenUp(UNTOLD, DRAFT);
    const { query, register } = talk.h.fakes;
    await billCheckable(talk, false);
    register.setQuantity(COFFEE, 3);
    talk.resolver.next = TIMEOUT;
    talk.h.speak('Tell me a story about a fox.');
    await answerArrives();
    expect(talk.h.callSession.gate.pending()?.gaveUp, 'it still waits, given up').toBe(true);
    const own = query.view.bind(query);
    vi.spyOn(query, 'view').mockImplementationOnce(() => {
      register.setAvailability(null);
      return own();
    });
    await talk.h.settle();
    expect(talk.h.fresh()).toEqual([
      SORRY_FIRST,
      'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
    ]);
    expect(talk.h.callSession.gate.pending(), 'the request has ended').toBeNull();
    expect(acts(talk, DRAFT)).toBe(0);
  });

  it.each([
    { from: 'can', to: 'cannot', before: true, due: WHAT_ACTS.unchecked },
    { from: 'cannot', to: 'can', before: false, due: WHAT_ACTS.draft },
  ])(
    '[T06][T12] a request, the words come while the bill $from be checked, and it $to be by the time the line is sent: the line says what a repeat does then',
    async ({ before, due }) => {
      const talk = await givenUp(UNTOLD, DRAFT);
      await billCheckable(talk, before);
      talk.resolver.next = TIMEOUT;
      talk.h.speak('Tell me a story about a fox.');
      await answerArrives();
      expect(talk.h.fresh(), 'sent before that changes').toEqual([]);
      talk.h.fakes.register.setAvailability(before ? 'gap' : null);
      await talk.h.settle();
      expect(talk.h.fresh()).toEqual([SORRY + due]);
    },
  );

  it.each(BOTH)(
    '[T06][T12] a phone call that is told what it has played, $what: once a reading was heard to its end the call has not given up any more, and the line is said alone; given up again, it says what acts again',
    async (waits) => {
      const talk = await givenUp(REPORTED, waits);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
      const line = talk.h.queued.at(-1);
      expect((await pressKey(talk.h, '7')).at(-1)).toBe(waits.withKeys);
      expect(line?.render(), 'while the reading is not heard yet').toBe(SORRY + whatActs(waits));
      await talk.heard();
      expect(talk.h.callSession.gate.pending()).not.toHaveProperty('gaveUp');
      expect(line?.render(), 'once it was heard').toBe(SORRY);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.withKeys]);
    },
  );

  it.each(BOTH)(
    '[T06][T12] a call that is told nothing of what it has played, $what: a line queued before the call gave up has the number it had then: the first in its row names no key, and the second says what acts',
    async (waits) => {
      const talk = await opened(UNTOLD, waits);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY, waits.question]);
      const first = talk.h.queued.at(-1);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP, waits.withKeys]);
      const second = talk.h.queued.at(-1);
      expect(first?.render(), 'before the call gave up').toBe(SORRY);
      for (const due of [waits.withKeys, waits.withKeys, waits.cannotTell]) {
        expect((await answer(talk, 'Yes.')).at(-1)).toBe(due);
      }
      expect(first?.render()).toBe(SORRY_FIRST);
      expect(second?.render()).toBe(CANNOT_HELP + whatActs(waits));
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: worded as it is queued, before the failure is counted for the question, the line has the words it has when it is sent after that',
    async ({ kind, waits }) => {
      let atOnce: string[] | null = null;
      const talk = await givenUp(kind, waits, (session) => {
        const say: FlowSpeechQueue['say'] = (line, options) => {
          atOnce?.push(line.render());
          return session.speech.say(line, options);
        };
        const speech = Object.create(session.speech, { say: { value: say } }) as FlowSpeechQueue;
        return Object.create(session, { speech: { value: speech } }) as FlowSession;
      });
      await understoodThere(talk);
      for (const { resolution, due } of [
        { resolution: TIMEOUT, due: SORRY_FIRST },
        { resolution: UNSUPPORTED, due: CANNOT_HELP + whatActs(waits) },
        { resolution: TWO_QUESTIONS_BACK, due: USE_THE_KEYPAD + whatActs(waits) },
      ]) {
        const queued: string[] = [];
        atOnce = queued;
        expect(await answerAs(talk, resolution), 'as it is sent').toEqual([due]);
        expect(queued, 'as it is queued').toEqual([due]);
        atOnce = null;
      }
    },
  );

  it.each([
    { how: 'does not count the answers that failed', count: undefined },
    {
      how: 'cannot say how many answers failed',
      count: (): number => {
        throw new Error('The count cannot be read.');
      },
    },
  ])(
    '[T06][T12] with a draft dialog that $how, every such line is worded as the first in a row, but for the one after two questions back, and the call goes on',
    async ({ count }) => {
      const resolver = wordsResolver();
      const h = await staffedCall({
        track: () => createFailClosedPlaybackTracker(),
        parts: (real) => {
          const { asking } = real.draft;
          if (asking === undefined) throw new Error('The draft dialog tells of no answers.');
          const its: QuestionAsking = {
            again: (reason, session, atLeast) => {
              asking.again(reason, session, atLeast);
            },
            askedBack: () => {
              asking.askedBack?.();
            },
            answered: () => {
              asking.answered();
            },
            ...(count === undefined ? {} : { failedInARow: count }),
          };
          return { ...real, resolver, draft: Object.assign({}, real.draft, { asking: its }) };
        },
      });
      const talk: Talk = { h, resolver, ...UNTOLD.parts(h) };
      await chooseCoffee(h);
      expect((await pressKey(h, '2')).at(-1)).toBe(DRAFT.question);
      for (const due of [DRAFT.question, DRAFT.withKeys, DRAFT.cannotTell]) {
        expect((await answer(talk, 'Yes.')).at(-1)).toBe(due);
      }
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      expect(await answerAs(talk, UNSUPPORTED)).toEqual([CANNOT_HELP_FIRST]);
      expect(await answerAs(talk, TWO_QUESTIONS_BACK)).toEqual([USE_THE_KEYPAD + WHAT_ACTS.draft]);
      expect(await answer(talk, 'No.')).toEqual([DRAFT.cancelled]);
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: were speech paused as the line is sent, it would name the keys alone, whatever its number',
    async ({ kind, waits }) => {
      let paused = false;
      const talk = await givenUp(
        kind,
        waits,
        (session) =>
          Object.create(session, {
            paused: { value: () => paused || session.paused() },
          }) as FlowSession,
      );
      await understoodThere(talk);
      const keys = (checkable: boolean): string =>
        waits === WITHDRAWAL
          ? ' Press 7 to hear the offer again, or 2 to keep your request.'
          : checkable
            ? ' Press 7 to hear the request again, or 2 to cancel it.'
            : ' Press 7 to try again, or 2 to cancel it.';
      for (const checkable of [true, false]) {
        await billCheckable(talk, checkable);
        for (const { resolution, lead } of [
          MODEL_LATE,
          NOT_SUPPORTED,
          { resolution: TWO_QUESTIONS_BACK, lead: USE_THE_KEYPAD },
        ]) {
          talk.resolver.next = resolution;
          talk.h.speak('Tell me a story about a fox.');
          await answerArrives();
          expect(talk.h.fresh(), 'sent before speech is paused').toEqual([]);
          paused = true;
          await talk.h.settle();
          paused = false;
          expect(talk.h.fresh()).toEqual([lead + keys(checkable)]);
        }
      }
    },
  );

  it.each(EACH_UNSURE)(
    '[T06][T12] $call, $what: a copy that is sent again after an error of the platform has the same words, though the failure has been counted since',
    async ({ kind, waits }) => {
      const talk = await givenUp(kind, waits);
      await understoodThere(talk);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY_FIRST]);
      platformSends(talk.h, PLATFORM_ERROR);
      await talk.h.settle();
      expect(talk.h.fresh()).toEqual([SORRY_FIRST]);
      expect(await answerAs(talk, TIMEOUT)).toEqual([SORRY + whatActs(waits)]);
      platformSends(talk.h, PLATFORM_ERROR);
      await talk.h.settle();
      expect(talk.h.fresh()).toEqual([SORRY + whatActs(waits)]);
    },
  );
});
