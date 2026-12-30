import type { IntentFailure } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { ANSWER_KEYS, draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import type { DtmfKey } from '../../twilio/types.js';
import { SPOKEN_HELP } from '../help/words.js';
import type { CallMode, Resolution } from '../types.js';
import {
  AFTER_MS,
  COFFEE,
  answerArrives,
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  WAITING_HELP,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  statusForSix,
  wordsResolver,
  type WaitingStage,
  type WordsResolver,
} from './key-lines-support.js';
import {
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * What the caller can steer by voice without the language model, and help as the state of the call
 * words it (docs/FEATURES.md, F03, F05 and sections 6.2 and 6.5; docs/TEST_PLAN.md, T06 and T12).
 * Short whole sentences on the call's closed list are settled by the call itself, with a
 * confirmation waiting or not, and the model is never asked for them:
 * - "which keys": with nothing waiting, what 0 says; while a question waits, the question again
 *   with its keys;
 * - "help": what the caller can say, worded by the state of the call as the line is sent, with no
 *   key; while a question waits, one fixed line and then the question again;
 * - "repeat": what 7 does: the last answer again, or the question that waits, read again;
 * - "status": what 6 does; a question that waited is read again after it;
 * - "stop listening": what star does, which ends a confirmation that waits.
 * Help, a repeat and the status get the same when the model reads the wish in other words.
 *
 * While a question waits, no command sends or withdraws anything, and a 1 pressed right after one
 * does nothing either: each has the question read again, and only an answer after that reading was
 * heard to its end counts.
 *
 * The calls are on the sample basket, whose first item is instant coffee. Where a test says that the
 * model is out of reach, the call has its own resolver, and the fake model is set to fail for the
 * words: the failure is never met. Where a test says that the model reads the wish, a test resolver
 * answers the words. Each case with nothing waiting, and a request being read, runs on each of the
 * three playback trackers; a question heard to its end, and an offer to withdraw, on the scripted
 * one, the only one that reports a reading as heard.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

type Track = ConversationHarnessOptions['track'];

const TRACKERS: readonly { readonly tracker: string; readonly track: Track }[] = [
  { tracker: 'the scripted tracker', track: undefined },
  { tracker: 'the fail-closed tracker', track: () => createFailClosedPlaybackTracker() },
  {
    tracker: 'the event tracker',
    track: () =>
      createEventPlaybackTracker({
        clock: { now: () => 0 },
        logger: createLogger({ destination: createLineCapture().destination }),
      }),
  },
];

const SCRIPTED = TRACKERS.slice(0, 1);

const MODES: readonly CallMode[] = ['staffed', 'solo'];

const FAILURES: readonly IntentFailure[] = ['timeout', 'unavailable', 'invalid'];

/** A call with its basket, and its own resolver over the fake model. */
async function linked(mode: CallMode, track: Track): Promise<ConversationHarness> {
  const options = track === undefined ? {} : { track };
  return mode === 'solo' ? soloCall(options) : staffedCall(options);
}

interface ResolverCall {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** A call whose words a test resolver answers, as the model would read them. */
async function withResolver(mode: CallMode): Promise<ResolverCall> {
  const resolver = wordsResolver();
  const options: ConversationHarnessOptions = { parts: (real) => ({ ...real, resolver }) };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver };
}

/** The total, asked for with 3: the last answer of the call. */
async function totalSaid(h: ConversationHarness): Promise<string> {
  const total = queryAnswer(h.fakes.query.view(), { field: 'total' });
  expect(await pressKey(h, '3'), 'the answer to 3').toEqual([total]);
  return total;
}

/** What a call is in, as far as a command can change it. */
function stateOf(h: ConversationHarness): unknown {
  const pending = h.callSession.gate.pending();
  return {
    paused: h.callSession.paused(),
    waits: pending === null ? null : pending.subject.kind,
    input: h.inputMode(),
    requests: h.fakes.requests.sent().map((request) => request.status),
  };
}

/** Sends and withdrawals through the request facade, oldest first. */
function requestSteps(h: ConversationHarness): string[] {
  return h.trace.filter(
    (entry) => entry === 'facade request.submit' || entry === 'facade request.withdraw',
  );
}

/**
 * The caller says the words while the model is out of reach for them: every line sent, until the
 * call is quiet. The model was not asked, so the failure set for the words was never met.
 */
async function saidWithoutModel(
  h: ConversationHarness,
  words: string,
  failure: IntentFailure = 'unavailable',
): Promise<string[]> {
  const asked = h.intents.calls;
  const waiting = h.intents.pendingSteps();
  h.intents.script(words, { kind: 'failure', failure });
  const atOnce = await sayWords(h, words);
  const later = await saidWithin(h, AFTER_MS);
  expect(h.intents.calls - asked, 'how often the model was asked').toBe(0);
  expect(h.intents.pendingSteps() - waiting, 'the failure set for the words is unmet').toBe(1);
  return [...atOnce, ...later];
}

/** One key: every line sent for it, until the call is quiet. */
async function keyed(h: ConversationHarness, key: DtmfKey): Promise<string[]> {
  const atOnce = await pressKey(h, key);
  const later = await saidWithin(h, AFTER_MS);
  return [...atOnce, ...later];
}

/* ------------------------------------------------------------------------------------------ *
 * Nothing waits: a command does what its key does
 * ------------------------------------------------------------------------------------------ */

/** A command that a key also gives. */
interface Twin {
  /** As the test names say it. */
  readonly command: string;
  readonly key: DtmfKey;
  readonly forms: readonly string[];
  /** Brings the call to where the command is given; the same for the key and for the words. */
  readonly before?: (h: ConversationHarness) => Promise<unknown>;
}

const TWINS: readonly Twin[] = [
  {
    command: 'which keys',
    key: '0',
    forms: ['Which keys?', 'What can I press?', 'Keys.'],
  },
  {
    command: 'a repeat, after the total',
    key: '7',
    forms: ['Repeat.', 'Say that again.', 'Sorry, what did you say?'],
    before: totalSaid,
  },
  {
    command: 'the status, with no request',
    key: '6',
    forms: ['Status.', "What's the status of my request?", 'How is my request?'],
  },
  {
    command: 'stop listening',
    key: '*',
    forms: ['Stop listening.', 'Pause listening.'],
  },
];

/** The same with a request open, which only a reading reported as heard can send. */
const TWINS_WITH_REQUEST: readonly Twin[] = [
  {
    command: 'the status, with a request open, which opens the offer to withdraw it',
    key: '6',
    forms: ['Status.', "What's the status of my request?", 'How is my request?'],
    before: sendRemoval,
  },
];

function twinTests(twins: readonly Twin[], trackers: typeof TRACKERS): void {
  for (const mode of MODES) {
    for (const { tracker, track } of trackers) {
      for (const twin of twins) {
        it.each(twin.forms)(
          `[T12][F05] ${mode} call, ${tracker}, the model out of reach: ${twin.command}, said as "%s", does what ${twin.key === '*' ? 'star' : twin.key} does`,
          async (words) => {
            const byKey = await linked(mode, track);
            await twin.before?.(byKey);
            const forKey = await keyed(byKey, twin.key);
            expect(forKey, 'the key says something').not.toEqual([]);

            const byWords = await linked(mode, track);
            await twin.before?.(byWords);
            expect(await saidWithoutModel(byWords, words), 'what the words get').toEqual(forKey);
            expect(stateOf(byWords), 'the call after the words').toEqual(stateOf(byKey));
            expect(requestSteps(byWords), 'sent or withdrawn').toEqual(requestSteps(byKey));
          },
        );
      }
    }
  }
}

describe('[T12][F05] with nothing waiting, a command by voice does what its key does, and the model is not asked', () => {
  twinTests(TWINS, TRACKERS);
  twinTests(TWINS_WITH_REQUEST, SCRIPTED);

  it.each(FAILURES)(
    '[T12][F05] staffed call, the model failing with %s: "which keys", "repeat", "status" and "stop listening" are answered all the same, one after another',
    async (failure) => {
      const h = await linked('staffed', undefined);
      const total = await totalSaid(h);
      const keys = await keyed(await linked('staffed', undefined), '0');
      expect(await saidWithoutModel(h, 'Which keys?', failure)).toEqual(keys);
      h.tracker.finish();
      expect(await saidWithoutModel(h, 'Repeat.', failure)).toEqual(keys);
      h.tracker.finish();
      expect(await saidWithoutModel(h, 'Status.', failure)).toEqual([statusForSix(h)]);
      h.tracker.finish();
      expect(await saidWithoutModel(h, 'Stop listening.', failure)).toHaveLength(1);
      expect(h.callSession.paused(), 'speech is paused').toBe(true);
      expect(total).not.toBe('');
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Nothing waits: help says what the caller can say
 * ------------------------------------------------------------------------------------------ */

const HELP_FORMS = ['Help.', 'What can I say?', 'I need help.'] as const;

describe('[T12][F03] with nothing waiting, spoken help says what the caller can say, by the state of the call, and names no key', () => {
  for (const mode of MODES) {
    for (const { tracker, track } of TRACKERS) {
      it.each(HELP_FORMS)(
        `[T12][F03] ${mode} call, ${tracker}, the model out of reach: "%s" gets what can be asked on such a call`,
        async (words) => {
          const h = await linked(mode, track);
          const before = stateOf(h);
          const expected = mode === 'solo' ? SPOKEN_HELP.solo : SPOKEN_HELP.staffed;
          expect(await saidWithoutModel(h, words)).toEqual([expected]);
          expect(expected).not.toMatch(/\bpress\b/iu);
          expect(stateOf(h), 'the call after the words').toEqual(before);
        },
      );
    }

    it.each(HELP_FORMS)(
      `[T12][F03] ${mode} call with a request open, the model out of reach: "%s" gets what can be asked then, the status among it, and opens no offer`,
      async (words) => {
        const h = await linked(mode, undefined);
        await sendRemoval(h);
        expect(await saidWithoutModel(h, words)).toEqual([SPOKEN_HELP.requestOpen]);
        expect(SPOKEN_HELP.requestOpen).not.toMatch(/\bpress\b/iu);
        expect(h.callSession.gate.pending(), 'what waits for an answer').toBeNull();
      },
    );

    it(`[T12][F03] ${mode} call: help is worded as it is sent, so a request declined since the words were taken up gets the words for no request open`, async () => {
      const c = await withResolver(mode);
      const { h } = c;
      const open = await sendRemoval(h);
      c.resolver.next = { kind: 'help' };
      h.speak(HELP_IN_OTHER_WORDS);
      // The line is queued, and the cashier declines the request before it is sent.
      await answerArrives();
      h.fakes.requests.update(open.requestId, { status: 'DECLINED', decision: 'declined' });
      const said = await saidWithin(h, AFTER_MS);
      expect(said).toContain(mode === 'solo' ? SPOKEN_HELP.solo : SPOKEN_HELP.staffed);
      expect(said).not.toContain(SPOKEN_HELP.requestOpen);
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * A question waits
 * ------------------------------------------------------------------------------------------ */

/** A staffed call with a question waiting for its answer. */
interface Waiting {
  readonly h: ConversationHarness;
  /** The question, as the gate reads it. */
  readonly question: string;
  /** The same with its keys. */
  readonly withKeys: string;
  readonly stage: WaitingStage;
  /** The question is an offer to withdraw a request. */
  readonly offer: boolean;
  /** The confirmation as it waited before the command. */
  readonly id: string;
  /** Sends and withdrawals before the command. */
  readonly steps: readonly string[];
}

/** A situation in which a question waits. */
interface Situation {
  /** As the test names say it. */
  readonly name: string;
  readonly trackers: typeof TRACKERS;
  readonly reach: (h: ConversationHarness) => Promise<Read & { stage: WaitingStage }>;
}

/** What is read, and the same with its keys. */
type Read = Pick<Waiting, 'question' | 'withKeys'>;

async function draftRead(h: ConversationHarness): Promise<Read> {
  const facts = await draftRemoval(h);
  return { question: draftReadback(facts), withKeys: draftReadback(facts, ANSWER_KEYS) };
}

async function offerRead(h: ConversationHarness): Promise<Read> {
  await sendRemoval(h);
  await offerWithdrawal(h);
  const { item } = lineOf(h, COFFEE);
  return { question: withdrawOffer(item), withKeys: withdrawOffer(item, ANSWER_KEYS) };
}

const SITUATIONS: readonly Situation[] = [
  {
    name: 'a request being read',
    trackers: TRACKERS,
    reach: async (h) => ({ ...(await draftRead(h)), stage: 'reading' }),
  },
  {
    name: 'a request heard to its end',
    trackers: SCRIPTED,
    reach: async (h) => {
      const read = await draftRead(h);
      await hearToTheEnd(h);
      return { ...read, stage: 'armed' };
    },
  },
  {
    name: 'an offer to withdraw being read',
    trackers: SCRIPTED,
    reach: async (h) => ({ ...(await offerRead(h)), stage: 'reading' }),
  },
  {
    name: 'an offer to withdraw heard to its end',
    trackers: SCRIPTED,
    reach: async (h) => {
      const read = await offerRead(h);
      await hearToTheEnd(h);
      return { ...read, stage: 'armed' };
    },
  },
];

async function reached(situation: Situation, h: ConversationHarness): Promise<Waiting> {
  const { question, withKeys, stage } = await situation.reach(h);
  expect(stageOf(h), 'the state reached').toBe(stage);
  const pending = pendingOf(h);
  const offer = pending.subject.kind === 'withdrawal';
  return { h, question, withKeys, stage, offer, id: pending.id, steps: requestSteps(h) };
}

/**
 * The question still waits, read again and not heard yet: the command sent and withdrew nothing,
 * and neither does a 1 pressed now. With a reason, the gate was told to read the same confirmation
 * again; with null, the offer was made anew, as 6 makes it, and the gate was told of plain words.
 */
async function stillWaitsUnanswered(w: Waiting, reason: string | null): Promise<void> {
  const { h } = w;
  expect(h.reasons.at(-1), 'why the gate was told to read the question again').toBe(reason);
  const now = pendingOf(h);
  if (reason === null) {
    expect(now.id, 'a new confirmation waits').not.toBe(w.id);
    expect(now.subject.kind, 'an offer to withdraw').toBe('withdrawal');
  } else {
    expect(now.id, 'the same confirmation waits').toBe(w.id);
  }
  expect(now.state, 'its question is being read').toBe('reading');
  expect(requestSteps(h), 'sent or withdrawn by the command').toEqual(w.steps);
  h.press('1');
  await h.settle(AFTER_MS);
  expect(requestSteps(h), 'sent or withdrawn by a 1 right after it').toEqual(w.steps);
  expect(h.callSession.gate.pending()?.id, 'the same confirmation still waits').toBe(now.id);
}

/** A command while a question waits, and what the caller hears for it. */
interface WaitingCommand {
  /** As the test names say it. */
  readonly command: string;
  readonly words: string;
  /** The same wish as the model reads it, in words on no closed list; null when it reads none. */
  readonly wish: { readonly words: string; readonly resolution: Resolution } | null;
  /** Why the gate reads the confirmation again; null where the question is asked anew. */
  readonly reason: (w: Waiting) => string | null;
  readonly gets: string;
  /** Every line for it, until the call is quiet. */
  readonly lines: (w: Waiting) => readonly string[];
}

const WAITING_COMMANDS: readonly WaitingCommand[] = [
  {
    command: 'which keys',
    words: 'Which keys?',
    wish: null,
    reason: () => 'asked',
    gets: 'the question again, with its keys',
    lines: (w) => [w.withKeys],
  },
  {
    command: 'help',
    words: 'Help.',
    wish: { words: HELP_IN_OTHER_WORDS, resolution: { kind: 'help' } },
    reason: () => 'answered',
    gets: 'one fixed line with no key, and then the question again',
    lines: (w) => [WAITING_HELP, w.question],
  },
  {
    command: 'repeat',
    words: 'Repeat.',
    wish: { words: REPEAT_IN_OTHER_WORDS, resolution: { kind: 'repeat' } },
    reason: () => 'repeat',
    gets: 'the question again and no other line, as for a 7',
    lines: (w) => [w.question],
  },
  {
    command: 'status',
    words: 'Status.',
    wish: { words: 'How is that request of mine coming along?', resolution: { kind: 'status' } },
    // With a request open, 6 makes the offer to withdraw it anew.
    reason: (w) => (w.offer ? null : 'answered'),
    gets: 'the status, as for 6, and then the question again',
    lines: (w) => [statusForSix(w.h), w.question],
  },
];

describe('[T06][T12][F05] while a question waits, a command by voice is settled without the model, and nothing is sent or withdrawn', () => {
  for (const situation of SITUATIONS) {
    for (const { tracker, track } of situation.trackers) {
      const at = `${situation.name}, ${tracker}`;

      for (const { command, words, reason, gets, lines } of WAITING_COMMANDS) {
        it(`[T06][T12][F05] ${at}, the model out of reach: "${command}" gets ${gets}; a 1 right after it does nothing`, async () => {
          const w = await reached(situation, await linked('staffed', track));
          expect(await saidWithoutModel(w.h, words)).toEqual(lines(w));
          await stillWaitsUnanswered(w, reason(w));
        });
      }

      it(`[T06][T12][F05] ${at}, the model out of reach: "stop listening" does what star does, which ends the question with nothing sent or withdrawn`, async () => {
        const byKey = await reached(situation, await linked('staffed', track));
        const forKey = await keyed(byKey.h, '*');
        const w = await reached(situation, await linked('staffed', track));
        expect(await saidWithoutModel(w.h, 'Stop listening.')).toEqual(forKey);
        expect(stateOf(w.h), 'the call after the words').toEqual(stateOf(byKey.h));
        expect(w.h.callSession.paused(), 'speech is paused').toBe(true);
        expect(w.h.callSession.gate.pending(), 'what waits for an answer').toBeNull();
        expect(requestSteps(w.h), 'sent or withdrawn').toEqual(w.steps);
      });
    }
  }
});

describe('[T06][T12][F05] the same wish, read by the model in other words, gets the same', () => {
  for (const situation of SITUATIONS) {
    for (const { command, wish, reason, gets, lines } of WAITING_COMMANDS) {
      if (wish === null) continue;
      it(`[T06][T12][F05] ${situation.name}: the model reads "${command}" and the call gives ${gets}; a 1 right after it does nothing`, async () => {
        const c = await withResolver('staffed');
        const w = await reached(situation, c.h);
        c.resolver.next = wish.resolution;
        const atOnce = await sayWords(c.h, wish.words);
        const later = await saidWithin(c.h, AFTER_MS);
        expect([...atOnce, ...later]).toEqual(lines(w));
        await stillWaitsUnanswered(w, reason(w));
      });
    }
  }

  for (const mode of MODES) {
    it(`[T12][F03] ${mode} call, nothing waiting: the model reads help, and the call says what can be asked, with no key`, async () => {
      const c = await withResolver(mode);
      c.resolver.next = { kind: 'help' };
      expect(await sayWords(c.h, HELP_IN_OTHER_WORDS)).toEqual([
        mode === 'solo' ? SPOKEN_HELP.solo : SPOKEN_HELP.staffed,
      ]);
    });

    it(`[T12][F03] ${mode} call, nothing waiting: the model reads a repeat, and the call says the last answer again, as 7 does`, async () => {
      const c = await withResolver(mode);
      const total = await totalSaid(c.h);
      c.resolver.next = { kind: 'repeat' };
      expect(await sayWords(c.h, REPEAT_IN_OTHER_WORDS)).toEqual([total]);
      c.h.tracker.finish();
      expect(await pressKey(c.h, '7'), 'what 7 says').toEqual([total]);
    });

    it(`[T12][F05] ${mode} call with a request open, nothing waiting: the model reads the status, and the call does what 6 does`, async () => {
      const byKey = await withResolver(mode);
      await sendRemoval(byKey.h);
      const forKey = await keyed(byKey.h, '6');

      const c = await withResolver(mode);
      await sendRemoval(c.h);
      c.resolver.next = { kind: 'status' };
      const atOnce = await sayWords(c.h, 'How is that request of mine coming along?');
      const later = await saidWithin(c.h, AFTER_MS);
      expect([...atOnce, ...later]).toEqual(forKey);
      expect(stateOf(c.h), 'the call after the words').toEqual(stateOf(byKey.h));
    });
  }
});
