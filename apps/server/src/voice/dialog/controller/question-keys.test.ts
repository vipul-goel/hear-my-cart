import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type UtteranceId,
} from '../../session/index.js';
import {
  CALLER_ON,
  SPEECH_ON,
  cutOff,
  inbound,
  playedOut,
  type Wire,
} from '../../session/playback/test-support.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { Resolution } from '../types.js';
import {
  chooseCoffee,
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
 * docs/TEST_PLAN.md, T06): none, as long as the caller can simply say yes or no; the keys beside yes
 * and no once the caller has asked which keys there are, or once two answers in a row came to nothing
 * on a call where a key could do better; and the keys alone while speech is paused. All of it on whole
 * calls, since it takes three parts of one: the tracker, which may never tell anything of a reading,
 * the consent gate, which reads the question, and the draft dialog, which words it.
 */

const WITH_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
const KEYS_ALONE = ' Press 1 for yes, 2 for no.';
const UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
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
  readonly question: string;
  /** Said before the question for a yes that did not count. */
  readonly notCounted: string;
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
  question:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?',
  notCounted: 'Nothing was sent yet. Let me ask again.',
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
  question: 'Do you want to withdraw your request for instant coffee?',
  notCounted: 'Your request was not withdrawn yet. Let me ask again.',
  cannotTell:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
  cancelled: 'Nothing was sent. Your request was not withdrawn and is still open.',
  timedOut: 'The offer to withdraw timed out. Nothing was sent. Your request was not withdrawn.',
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

/** A call of that kind on which the question has just been sent, read as `ending` says. */
async function opened(
  { track, parts }: Kind,
  waits: Waits,
  { paused, ending }: { readonly paused: boolean; readonly ending: string } = {
    paused: false,
    ending: '',
  },
): Promise<Talk> {
  let there = false;
  const resolver = wordsResolver();
  const h = await staffedCall({
    track: (scripted) => track(scripted, () => there),
    parts: (real) => ({ ...real, resolver }),
  });
  await waits.before(h, async () => {
    if (paused) expect(await pressKey(h, '*')).toEqual([SPEECH_PAUSED]);
  });
  there = true;
  const talk: Talk = { h, resolver, ...parts(h) };
  expect((await pressKey(h, waits.key)).at(-1)).toBe(waits.question + ending);
  return talk;
}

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
  line: (waits) => waits.notCounted,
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
        expect(await happens(talk)).toEqual([line(waits), waits.question + WITH_KEYS]);
      }
      await talk.heard();
      expect(await answer(talk, 'Yes.', 1_000)).toEqual([statusOf(talk)]);
      expect(acts(talk, waits)).toBe(1);
    },
  );

  it.each(BOTH.flatMap((waits) => WORDS_FOR_NOTHING.map((failure) => ({ ...failure, waits }))))(
    '[T06][F05] a call that is told nothing of what it has played, $waits.what, $failure: the question never comes with keys, since no key could do better',
    async ({ waits, happens, line }) => {
      const talk = await opened(UNTOLD, waits);
      for (let time = 0; time < 5; time += 1) {
        expect(await happens(talk)).toEqual([line(waits), waits.question]);
      }
      expect(acts(talk, waits)).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] a call that is told nothing of what it has played, $what: a yes brings no keys either, over the question or after it, and the third in a row hears that nothing can come of it',
    async (waits) => {
      const uncertain: Failure = {
        failure: 'a yes after it',
        happens: (talk) => answer(talk, 'Yes.'),
        line: () => UNCERTAIN,
      };
      for (const first of [YES_OVER_IT, uncertain]) {
        for (const second of [YES_OVER_IT, uncertain]) {
          for (const third of [YES_OVER_IT, uncertain]) {
            const talk = await opened(UNTOLD, waits);
            expect(await first.happens(talk)).toEqual([first.line(waits), waits.question]);
            expect(await second.happens(talk)).toEqual([second.line(waits), waits.question]);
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
        expect(await answer(talk, 'Which keys can I press?')).toEqual([waits.question + WITH_KEYS]);
        expect((await by(talk)).at(-1), again).toBe(waits.question + WITH_KEYS);
        // And in the one after that.
        expect((await REPEAT.by(talk)).at(-1), again).toBe(waits.question + WITH_KEYS);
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
      expect((await answer(talk, 'Which keys can I press?')).at(-1)).toBe(
        waits.question + WITH_KEYS,
      );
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
  const PAUSED = { paused: true, ending: KEYS_ALONE };

  it.each(EACH)(
    '[T06][F05] $call, $what: every reading has the keys alone, since nothing said can be an answer',
    async ({ kind, waits }) => {
      for (const { again, by } of [REPLAY, SEVEN]) {
        const talk = await opened(kind, waits, PAUSED);
        for (let time = 0; time < 2; time += 1) {
          expect((await by(talk)).at(-1), again).toBe(waits.question + KEYS_ALONE);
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
      expect(await REPLAY.by(talk)).toEqual([stoppedLine()]);
      expect(await pressKey(talk.h, '7')).toEqual([waits.question + KEYS_ALONE]);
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
    '[T06][F05] $call, $what: once a star has turned speech on, the next reading is the question by itself',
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
      const { question } = waits;
      const questionsIn = (lines: readonly string[]): readonly string[] =>
        lines.filter((line) => line.startsWith(question));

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
    '[T06][F05] $what: hears the question again at most twice, and then how it ended; nothing is sent, and nothing more is said',
    async (waits) => {
      const talk = await opened(UNTOLD, waits);
      await talk.h.settle(60_000);
      const lines = talk.h.fresh();
      const readings = lines.filter((line) => line === waits.question).length;
      expect(readings).toBeGreaterThan(0);
      expect(readings).toBeLessThanOrEqual(2);
      expect(lines).toEqual([
        ...Array.from({ length: readings }, () => [UNCERTAIN, waits.question]).flat(),
        waits.timedOut,
      ]);
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(acts(talk, waits)).toBe(0);
      await talk.h.settle(120_000);
      expect(talk.h.fresh()).toEqual([]);
    },
  );
});
