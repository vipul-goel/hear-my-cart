import { describe, expect, it } from 'vitest';

import type {
  CallFlow,
  FlowConsentGate,
  FlowSession,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { SPOKEN_HELP } from '../help/words.js';
import type { Resolution } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  AFTER_MS,
  COFFEE,
  HELP_IN_OTHER_WORDS,
  HELP_ON_THE_BILL,
  HELP_WHILE_READING,
  answerArrives,
  coalesceMs,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  pressKey,
  saidWithin,
  stopReplays,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * Where a line of spoken help holds, and what it says when the call has moved on before the line
 * is sent (docs/FEATURES.md, F03 and sections 6.2 and 6.5; docs/TEST_PLAN.md, T06 and T12). Help
 * says what the caller can say where the call stands, so it is true only there:
 * - asked for with nothing waiting, it is not said once the keypad menu is open, which takes no
 *   speech, nor once a request or an offer to withdraw has come to wait, whose question must be
 *   the last thing heard;
 * - asked for while a question waits, it is not said once the keypad menu is open. Help has the
 *   question read again, and a hash key during that reading comes too early to open the menu, so
 *   the menu can open before the line is sent only when no reading followed: when the call could
 *   not read its consent gate for the turn.
 * Where the line is still said, its words are those for the call as the line is sent, and a gate
 * that cannot be read then does not stop the line. Each case is asked for by a sentence on the
 * call's closed list, and in words that only the model reads.
 */

const HELP: Resolution = { kind: 'help' };
const CANCELLED = 'Request cancelled. Nothing was sent.';
const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
/** How every line of spoken help ends, whatever the state of the bill it follows. */
const HELP_ENDS = /To hear the keys, say, which keys\.$/;
const MENU_OPENED = /^Keypad menu\./;
/** Said in place of the question of a request while the bill cannot be checked. */
const WITHHELD = /^I cannot check the bill right now, so I cannot read your request back\./;

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** A staffed call with its basket, whose words a test resolver answers as the model would. */
async function call(): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

/** A way to ask for help. */
interface Asking {
  /** As the test names say it. */
  readonly asking: string;
  readonly ask: (c: Call) => void;
}

const ASKINGS: readonly Asking[] = [
  {
    asking: '"Help.", which the call settles itself',
    ask: (c) => {
      c.h.speak('Help.');
    },
  },
  {
    asking: 'help in words that the model reads',
    ask: (c) => {
      c.resolver.next = HELP;
      c.h.speak(HELP_IN_OTHER_WORDS);
    },
  },
];

/** Help was asked for and its line is queued, but nothing of it has been sent. */
async function askedButUnsent(c: Call, { ask }: Asking): Promise<void> {
  expect(c.h.fresh(), 'lines sent before the words that the test did not read').toEqual([]);
  ask(c);
  await answerArrives();
  expect(c.h.fresh(), 'what is sent before the caller goes on').toEqual([]);
}

/** The removal of instant coffee, as the model would read a request for it. */
function removal(h: ConversationHarness): Resolution {
  return {
    kind: 'change',
    change: { lineId: lineOf(h, COFFEE).lineId, proposal: { kind: 'remove' } },
  };
}

/** The lines of spoken help among those said. */
const helpAmong = (said: readonly string[]): string[] =>
  said.filter((line) => HELP_ENDS.test(line));

describe('[T12][F03] help asked for with nothing waiting holds for where it was asked', () => {
  it.each(ASKINGS)(
    '[T12][F03] $asking, and nothing else: the line is said, once',
    async (asking) => {
      const c = await call();
      await askedButUnsent(c, asking);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([HELP_ON_THE_BILL.staffed]);
      expect(await saidWithin(c.h, AFTER_MS), 'and not again').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[T12][F03][F04] $asking, then the hash key before the line is sent: the keypad menu opens, and no help line is said in it',
    async (asking) => {
      const c = await call();
      await askedButUnsent(c, asking);
      c.h.press('#');
      const said = await saidWithin(c.h, AFTER_MS);
      expect(helpAmong(said), 'help lines said in the menu').toEqual([]);
      expect(said).toEqual([expect.stringMatching(MENU_OPENED)]);
      expect(c.h.inputMode()).toBe('menu');
    },
  );

  it.each(ASKINGS)(
    '[T06][T12][F03] $asking, then a request for a change before the line is sent: the question of the request is read with no help line before it or after it',
    async (asking) => {
      const c = await call();
      await askedButUnsent(c, asking);
      c.resolver.next = removal(c.h);
      c.h.speak('Please take that off.');
      await answerArrives();
      const said = await saidWithin(c.h, 0);
      const facts = c.h.fakes.draft.current();
      if (facts === null) throw new Error('expected a draft');
      expect(helpAmong(said), 'help lines said').toEqual([]);
      expect(said).toEqual([draftReadback(facts)]);
      expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits').toBe('draft');
      await hearToTheEnd(c.h);
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );
});

describe('[T06][T12][F03] help asked for while a question waits holds until the keypad menu', () => {
  /** A request whose question was cut off three times: the hash key now opens the keypad menu. */
  async function replaysStopped(): Promise<Call> {
    const c = await call();
    const facts = await draftRemoval(c.h);
    await stopReplays(c.h, () => draftReadback(facts));
    return c;
  }

  it.each(ASKINGS)(
    '[T06][T12][F03] after three interrupted readings, $asking, and nothing else: the line for a question that waits is said',
    async (asking) => {
      const c = await replaysStopped();
      await askedButUnsent(c, asking);
      const said = await saidWithin(c.h, coalesceMs(c.h));
      expect(said[0]).toBe(SPOKEN_HELP.questionWaits);
      expect(helpAmong(said), 'once').toHaveLength(1);
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[T06][T12][F03][F04] after three interrupted readings, $asking, then the hash key before the line is sent: help has the question read again, so the hash key comes too early for that reading and opens no keypad menu; the help line and the question are said where they are true',
    async (asking) => {
      const c = await replaysStopped();
      const question = c.h.fakes.draft.current();
      if (question === null) throw new Error('expected a draft');
      await askedButUnsent(c, asking);
      c.h.press('#');
      const said = await saidWithin(c.h, coalesceMs(c.h));
      expect(said).toEqual([SPOKEN_HELP.questionWaits, draftReadback(question), TOO_EARLY]);
      expect(
        said.filter((line) => MENU_OPENED.test(line)),
        'lines of the menu',
      ).toEqual([]);
      expect(c.h.inputMode(), 'the keypad menu is not open').not.toBe('menu');
      expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits').toBe('draft');
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );

  /**
   * Help is asked for in a turn for which the gate cannot be read: the call settles no command by
   * itself then, so the model reads either wording, and no reading of the question follows.
   */
  async function askedWithGateUnread(c: UnreadableCall, words: string): Promise<void> {
    expect(c.h.fresh(), 'lines sent before the words that the test did not read').toEqual([]);
    c.reads.failAsRouted = true;
    c.resolver.next = HELP;
    c.h.speak(words);
    await answerArrives();
    c.reads.failAsRouted = false;
    expect(c.h.fresh(), 'what is sent before the caller goes on').toEqual([]);
  }

  const WORDINGS = ['Help.', HELP_IN_OTHER_WORDS] as const;

  it.each(WORDINGS)(
    '[T06][T12][F03][F04] after three interrupted readings, "%s" in a turn for which the gate could not be read, so that no reading follows it, then the hash key before the line is sent: the request is cancelled, the keypad menu opens, and no help line is said in it',
    async (words) => {
      const c = await callWithGateReads();
      const facts = await draftRemoval(c.h);
      await stopReplays(c.h, () => draftReadback(facts));
      await askedWithGateUnread(c, words);
      c.h.press('#');
      const said = await saidWithin(c.h, AFTER_MS);
      expect(helpAmong(said), 'help lines said in the menu').toEqual([]);
      expect(said.at(-1)).toMatch(MENU_OPENED);
      expect(c.h.inputMode()).toBe('menu');
      expect(c.h.callSession.gate.pending(), 'what waits').toBeNull();
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );

  it.each(WORDINGS)(
    '[T06][T12][F03] the same for "%s" with no hash key: the line for a question that waits is said, once',
    async (words) => {
      const c = await callWithGateReads();
      const facts = await draftRemoval(c.h);
      await stopReplays(c.h, () => draftReadback(facts));
      await askedWithGateUnread(c, words);
      const said = await saidWithin(c.h, coalesceMs(c.h));
      expect(said[0]).toBe(SPOKEN_HELP.questionWaits);
      expect(helpAmong(said), 'once').toHaveLength(1);
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a question heard to its end, $asking, then a 2 that cancels the request before the line is sent: the line says what can be said once nothing waits, with no yes or no, and no question follows',
    async (asking) => {
      const c = await call();
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      await askedButUnsent(c, asking);
      c.h.press('2');
      expect(c.h.callSession.gate.pending(), 'a confirmation pending after 2').toBeNull();
      const said = await saidWithin(c.h, coalesceMs(c.h));
      expect([...said].sort()).toEqual([HELP_ON_THE_BILL.staffed, CANCELLED].sort());
      expect(await saidWithin(c.h, AFTER_MS), 'what follows by itself').toEqual([]);
      expect(await pressKey(c.h, '1'), 'a 1 after it').not.toContain('Sending your request.');
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A gate that cannot be read
 * ------------------------------------------------------------------------------------------ */

/** When the conversation cannot read the gate. */
interface GateReads {
  /** While a line it queued is being worded for sending. */
  failAsSent: boolean;
  /** At every other time: as the caller's words and keys are routed. */
  failAsRouted: boolean;
  /** How often the gate was asked and could not be read. */
  failed: number;
}

/**
 * The conversation over a view of the session whose gate cannot be read as `reads` says. The gate
 * itself, the speech queue and everything else are the call's own.
 */
function gateReadAs(flow: CallFlow, reads: GateReads): CallFlow {
  let wrapped: FlowSession | null = null;
  let sending = 0;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const speech: SpeechQueue = Object.freeze({
      say: (utterance: Utterance): UtteranceId =>
        session.speech.say({
          ...utterance,
          render: () => {
            sending += 1;
            try {
              return utterance.render();
            } finally {
              sending -= 1;
            }
          },
        }),
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
    });
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => session.gate.begin(request),
      pending: () => {
        if (sending > 0 ? reads.failAsSent : reads.failAsRouted) {
          reads.failed += 1;
          throw new Error('The gate cannot be read.');
        }
        return session.gate.pending();
      },
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn, then) => {
        session.gate.understood(turn, then);
      },
    });
    wrapped = Object.freeze({
      handle: session.handle,
      turns: session.turns,
      input: session.input,
      speech,
      playback: session.playback,
      gate,
      get ended(): boolean {
        return session.ended;
      },
      paused: () => session.paused(),
      setPaused: (next: boolean) => {
        session.setPaused(next);
      },
      end: () => {
        session.end();
      },
    });
    return wrapped;
  };
  return {
    prompts: flow.prompts,
    started(session) {
      flow.started(view(session));
    },
    key(key, session) {
      flow.key(key, view(session));
    },
    digitsCollected(entry, session) {
      flow.digitsCollected(entry, view(session));
    },
    speech(spoken, session) {
      flow.speech(spoken, view(session));
    },
    consented(confirmation, session) {
      flow.consented(confirmation, view(session));
    },
    confirmationEnded(confirmation, reason, session) {
      flow.confirmationEnded(confirmation, reason, view(session));
    },
    gateKey(result, pending, session) {
      flow.gateKey?.(result, pending, view(session));
    },
    ended(source, session) {
      flow.ended(source, view(session));
    },
  };
}

interface UnreadableCall extends Call {
  readonly reads: GateReads;
}

/** A staffed call whose consent gate the test can make unreadable to the conversation. */
async function callWithGateReads(): Promise<UnreadableCall> {
  const reads: GateReads = { failAsSent: false, failAsRouted: false, failed: 0 };
  const resolver = wordsResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateReadAs(createConversationFlow(deps, { ...conversationParts(deps), resolver }), reads),
  });
  return { h, resolver, reads };
}

describe('[T06][F03] the gate cannot be read as the help line is sent', () => {
  it.each(ASKINGS)(
    '[T06][F03] a question heard to its end, $asking: the line for a question that waits, whole, then the question; the call goes on, and one fresh 1 after that reading sends the request once',
    async (asking) => {
      const c = await callWithGateReads();
      const facts = await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      await askedButUnsent(c, asking);
      c.reads.failAsSent = true;
      const said = await saidWithin(c.h, coalesceMs(c.h));
      c.reads.failAsSent = false;
      expect(c.reads.failed, 'the gate could not be read as the line was sent').toBeGreaterThan(0);
      expect(said).toEqual([SPOKEN_HELP.questionWaits, draftReadback(facts)]);
      expect(c.h.callSession.ended, 'the call goes on').toBe(false);
      expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits').toBe('draft');
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
      await hearToTheEnd(c.h);
      await pressKey(c.h, '1');
      expect(c.h.fakes.requests.sent(), 'one request').toHaveLength(1);
    },
  );

  it.each(ASKINGS)(
    '[T06][T13][F03] a request heard to its end, and the bill cannot be checked either, $asking: the line that offers the no alone, then the line in place of the question; nothing is sent',
    async (asking) => {
      const c = await callWithGateReads();
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      c.h.fakes.register.setAvailability('gap');
      expect(await saidWithin(c.h, 0), 'what is said as the bill is lost').toEqual([]);
      await askedButUnsent(c, asking);
      c.reads.failAsSent = true;
      const said = await saidWithin(c.h, coalesceMs(c.h));
      c.reads.failAsSent = false;
      expect(c.reads.failed, 'the gate could not be read as the line was sent').toBeGreaterThan(0);
      expect(said).toEqual([SPOKEN_HELP.requestUnchecked, expect.stringMatching(WITHHELD)]);
      expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits').toBe('draft');
      expect(c.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[F03] nothing waits, $asking: the line is what it is on any such call',
    async (asking) => {
      const c = await callWithGateReads();
      await askedButUnsent(c, asking);
      c.reads.failAsSent = true;
      const said = await saidWithin(c.h, AFTER_MS);
      c.reads.failAsSent = false;
      expect(c.reads.failed, 'the gate could not be read as the line was sent').toBeGreaterThan(0);
      expect(said).toEqual([HELP_WHILE_READING]);
      expect(c.h.callSession.ended, 'the call goes on').toBe(false);
    },
  );
});
