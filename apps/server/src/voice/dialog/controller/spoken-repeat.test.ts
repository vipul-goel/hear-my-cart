import { describe, expect, it } from 'vitest';

import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import type { Resolution } from '../types.js';
import {
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  stoppedLine,
  WAITING_HELP,
} from './key-lines-support.js';
import {
  QUIET_MS,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from './test-support.js';

/*
 * A repeat asked for in speech while a request waits for its answer, in words that only the resolver
 * reads as one (docs/FEATURES.md, F03 and sections 6.2 and 6.5; docs/TRD.md, section 9.4). It does
 * what 7 does, as the words on the closed list do ("Say that again.", spoken-answer.test.ts): the
 * question is read again with no other line, and the turn is reported to the gate as a repeat. It
 * sends, withdraws and ends nothing, and neither a 1 nor a yes counts before that reading was heard
 * to its end. Spoken help says what the caller can say, with no key, and then has the question read
 * again in the same way, also once the replays of an interrupted question have stopped.
 * With no confirmation pending, a spoken repeat says the last answer again, as 7 does.
 */

/** How long the gate waits before it reads an interrupted readback again. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** How long a test waits after the words for anything more the call says or does. */
const AFTER_MS = 5_000;

const ASK_FOR_A_REPEAT = REPEAT_IN_OTHER_WORDS;
const ASK_FOR_HELP = HELP_IN_OTHER_WORDS;

const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });
const HELP: Resolution = Object.freeze({ kind: 'help' });
const TOTAL: Resolution = Object.freeze({
  kind: 'query',
  question: Object.freeze({ field: 'total' }),
});

/* What the call says, word for word. */

const DRAFT_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const OFFER_QUESTION =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
/** For a key, or a yes, that came before the question was heard to its end. */
const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
const OFFER_TOO_EARLY =
  'That key came too early, so it did not count. Your request was not withdrawn.';

/** A staffed call whose resolver answers every utterance with what the test sets, with no model. */
async function scriptedCall(): Promise<{ h: ConversationHarness; resolver: ScriptedResolver }> {
  const resolver = scriptedResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

/** What the caller heard for one utterance, and the dialog modules it reached. */
interface Heard {
  readonly said: string[];
  /** Outermost only. */
  readonly calls: string[];
}

/** Speaks words that the resolver answers with `resolution`. */
async function speak(
  h: ConversationHarness,
  resolver: ScriptedResolver,
  resolution: Resolution,
  words: string,
): Promise<Heard> {
  resolver.next = resolution;
  h.fresh();
  h.freshCalls();
  h.speak(words);
  await h.settle();
  return { said: h.fresh(), calls: h.freshCalls() };
}

/** The innermost module call open at each facade step of the trace, in order. */
function enclosing(trace: readonly string[], step: string): (string | null)[] {
  const open: string[] = [];
  const found: (string | null)[] = [];
  for (const entry of trace) {
    if (entry === `facade ${step}`) found.push(open.at(-1) ?? null);
    else if (entry.startsWith('facade ')) continue;
    else if (entry.startsWith('/')) open.pop();
    else open.push(entry);
  }
  return found;
}

/** Every step through the request facade that sent or withdrew a request, in order. */
function requestSteps(h: ConversationHarness): string[] {
  return h.trace.filter(
    (entry) => entry === 'facade request.submit' || entry === 'facade request.withdraw',
  );
}

/** The status of every request, oldest first. */
function statuses(h: ConversationHarness): string[] {
  return h.fakes.requests.sent().map((request) => request.status);
}

function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('expected a confirmation pending');
  return pending;
}

/**
 * Fails unless the same confirmation is being read again: it is as it was `before` in everything but
 * its state and the reading, which is a new one. No interruption more was counted.
 */
function expectReadAgain(h: ConversationHarness, before: Confirmation): void {
  const now = pendingOf(h);
  expect(now, 'the same confirmation, being read').toEqual({
    ...before,
    state: 'reading',
    utteranceId: now.utteranceId,
  });
  expect(now.utteranceId, 'a reading is on its way').not.toBeNull();
  expect(now.utteranceId, 'the reading is a new one').not.toBe(before.utteranceId);
}

/** Opens the readback of a removal through the keypad menu. */
async function readbackPending(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.settle();
  expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
}

/** Sends a request, then has the offer to withdraw it read. */
async function offerPending(h: ConversationHarness): Promise<void> {
  await sendRemovalOfFirstItem(h);
  h.press('6');
  await h.settle();
  expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
}

/** Lets the readback be heard to the end: the confirmation is armed. */
async function heardToTheEnd(h: ConversationHarness): Promise<void> {
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state).toBe('armed');
}

/** Interrupts the readback until the gate stops reading it again. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < MAX_INTERRUPTED_READBACKS; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle();
    await h.settle(HOLD_WAIT_MS);
  }
  expect(h.said().at(-1)).toBe(stoppedLine(h));
}

/** A state in which a request waits for its answer. */
interface Waiting {
  /** As the test names say it. */
  readonly name: string;
  /** Brings a call that has just started to the state. */
  readonly reach: (h: ConversationHarness) => Promise<void>;
  /** The question that waits. */
  readonly question: string;
  /** True once the gate no longer reads an interrupted question again by itself. */
  readonly stopped: boolean;
}

const READBACK_ARMED: Waiting = {
  name: 'a readback heard to the end, before its replays stop',
  reach: async (h) => {
    await readbackPending(h);
    await heardToTheEnd(h);
  },
  question: DRAFT_QUESTION,
  stopped: false,
};

const READBACK_STOPPED: Waiting = {
  name: 'a readback after its replays stopped',
  reach: async (h) => {
    await readbackPending(h);
    await stopReplays(h);
  },
  question: DRAFT_QUESTION,
  stopped: true,
};

const OFFER_ARMED: Waiting = {
  name: 'an offer to withdraw heard to the end, before its replays stop',
  reach: async (h) => {
    await offerPending(h);
    await heardToTheEnd(h);
  },
  question: OFFER_QUESTION,
  stopped: false,
};

const OFFER_STOPPED: Waiting = {
  name: 'an offer to withdraw after its replays stopped',
  reach: async (h) => {
    await offerPending(h);
    await stopReplays(h);
  },
  question: OFFER_QUESTION,
  stopped: true,
};

/** What a call heard and did from one utterance on, up to a 1 pressed after it. */
interface Outcome {
  readonly words: string[];
  readonly calls: string[];
  /** Whether the words' turn was reported to the gate as worked out. */
  readonly workedOut: boolean;
  /** Why the gate was told to read the question again; null when it was not. */
  readonly reason: string | null;
  /** What the caller heard between the words and the 1. */
  readonly between: string[];
  /** What the caller heard for the 1. */
  readonly one: string[];
  /** The module each request sent from the words on was sent inside. */
  readonly sentInside: (string | null)[];
  /** The module each withdrawal made from the words on was made inside. */
  readonly withdrawnInside: (string | null)[];
  /** The status of every request, after the 1. */
  readonly statuses: string[];
  /** Whether a confirmation is still pending after the 1. */
  readonly pending: boolean;
}

/**
 * A call brought to a state, then words the resolver answers with `resolution`, then `beforeOne`,
 * then a 1.
 */
async function wordsThenOne(
  reach: (h: ConversationHarness) => Promise<void>,
  resolution: Resolution,
  words: string,
  beforeOne: (h: ConversationHarness) => Promise<void>,
): Promise<Outcome> {
  const { h, resolver } = await scriptedCall();
  await reach(h);
  const mark = h.trace.length;
  const heard = await speak(h, resolver, resolution, words);
  const turn = h.turns.at(-1);
  const reported = turn === undefined ? -1 : h.understood.lastIndexOf(turn.turn);
  await beforeOne(h);
  const between = h.fresh();
  h.press('1');
  await h.settle(AFTER_MS);
  const after = h.trace.slice(mark);
  return {
    words: heard.said,
    calls: heard.calls,
    workedOut: reported !== -1,
    reason: reported === -1 ? null : (h.reasons[reported] ?? null),
    between,
    one: h.fresh(),
    sentInside: enclosing(after, 'request.submit'),
    withdrawnInside: enclosing(after, 'request.withdraw'),
    statuses: statuses(h),
    pending: h.callSession.gate.pending() !== null,
  };
}

/** Nothing between the words and the 1: the 1 is the next thing the caller does. */
const pressAtOnce = (): Promise<void> => Promise.resolve();

describe('[T06][F03] a spoken repeat while a request waits for its answer does what 7 does', () => {
  it.each([READBACK_ARMED, READBACK_STOPPED, OFFER_ARMED, OFFER_STOPPED])(
    '[T06][F03] $name: a spoken repeat has the question read again, with no other line and no key, is reported as a repeat, and sends, withdraws and ends nothing; spoken help says what the caller can say, and then the question',
    async (state) => {
      const { h, resolver } = await scriptedCall();
      await state.reach(h);
      const before = { ...pendingOf(h) };
      const stepsBefore = requestSteps(h);
      const statusesBefore = statuses(h);

      const repeat = await speak(h, resolver, REPEAT, ASK_FOR_A_REPEAT);
      expect(repeat.said, 'what the caller heard for the words').toEqual([state.question]);
      // The resolver took the words. No dialog module was asked for them: not the draft dialog, and
      // not the help dialog, whose repeat is the speech queue's.
      expect(repeat.calls, 'the dialog modules the words reached').toEqual(['resolver.resolve']);
      const turn = h.turns.at(-1);
      if (turn === undefined) throw new Error('expected the turn of the words');
      expect(h.understood, 'the turns reported to the gate').toContain(turn.turn);
      expect(h.reasons.at(-1), 'why the question is read again').toBe('repeat');
      expectReadAgain(h, before);

      // Nothing more is said or done until the reading was heard.
      await h.settle(AFTER_MS);
      expect(h.fresh(), 'what the caller heard after the words').toEqual([]);
      expect(h.freshCalls(), 'the dialog modules reached after the words').toEqual([]);
      expect(requestSteps(h), 'requests sent or withdrawn').toEqual(stepsBefore);
      expect(statuses(h), 'the requests').toEqual(statusesBefore);
      expect(h.trace, "the help dialog's repeat").not.toContain('help.repeat');

      // Spoken help, with the question heard to its end again, or stopped again.
      if (state.stopped) await stopReplays(h);
      else await heardToTheEnd(h);
      h.fresh();
      // Where the replays had stopped, one more reading cut off stops them again: after that nothing is
      // being read, so the other cuts count for nothing.
      const beforeHelp = { ...pendingOf(h) };
      expect(beforeHelp.interruptions, 'interruptions before the help').toBe(
        before.interruptions + (state.stopped ? 1 : 0),
      );
      const help = await speak(h, resolver, HELP, ASK_FOR_HELP);
      expect(help.said, 'what the caller heard for spoken help').toEqual([
        WAITING_HELP,
        state.question,
      ]);
      expect(help.calls, 'the dialog modules spoken help reached').toEqual(['resolver.resolve']);
      expect(h.reasons.at(-1), 'why the gate was told of spoken help').toBe('answered');
      expectReadAgain(h, beforeHelp);
      expect(requestSteps(h), 'requests sent or withdrawn').toEqual(stepsBefore);
    },
  );

  it.each([
    {
      ...READBACK_ARMED,
      forOne: TOO_EARLY,
      sentInside: ['draft.consented'],
      withdrawnInside: [],
      statusesAfter: ['QUEUED'],
    },
    {
      ...OFFER_ARMED,
      forOne: OFFER_TOO_EARLY,
      sentInside: [],
      withdrawnInside: ['draft.consented'],
      statusesAfter: ['WITHDRAWN'],
    },
  ])(
    '[T06][F03] $name: a 1 right after a spoken repeat, or right after spoken help, does nothing; it acts, once, when the question was heard again',
    async (state) => {
      for (const [resolution, words, line] of [
        [REPEAT, ASK_FOR_A_REPEAT, []],
        [HELP, ASK_FOR_HELP, [WAITING_HELP]],
      ] as const) {
        const tooEarly = await wordsThenOne(state.reach, resolution, words, pressAtOnce);
        expect(tooEarly.words, `what the caller heard for "${words}"`).toEqual([
          ...line,
          state.question,
        ]);
        expect(tooEarly.workedOut, 'the turn is reported to the gate').toBe(true);
        expect(tooEarly.one, 'what the 1 gets').toEqual([state.forOne]);
        expect(
          [...tooEarly.sentInside, ...tooEarly.withdrawnInside],
          'sent and withdrawn by a 1 right after the words',
        ).toEqual([]);
        expect(tooEarly.pending, 'a confirmation pending after that 1').toBe(true);

        const heard = await wordsThenOne(state.reach, resolution, words, heardToTheEnd);
        expect(heard.reason, 'why the question was read again').toBe(
          resolution === REPEAT ? 'repeat' : 'answered',
        );
        // The 1 consents once, from inside the draft dialog's consented.
        expect(heard.sentInside, 'requests sent by the 1').toEqual(state.sentInside);
        expect(heard.withdrawnInside, 'withdrawals made by the 1').toEqual(state.withdrawnInside);
        expect(heard.statuses, 'the requests after the 1').toEqual(state.statusesAfter);
        expect(heard.pending, 'a confirmation pending after the 1').toBe(false);
      }
    },
  );

  it.each([
    { ...READBACK_ARMED, statusesAfter: ['QUEUED'] },
    { ...OFFER_ARMED, statusesAfter: ['WITHDRAWN'] },
  ])(
    '[T06][F03] $name, a question back still waiting from words before: a spoken repeat does not end that wait with no new reading, so neither a 1 nor a yes begun after it acts before the reading was heard to its end',
    async (state) => {
      for (const answer of ['1', 'Yes.'] as const) {
        const { h, resolver } = await scriptedCall();
        await state.reach(h);
        const stepsBefore = requestSteps(h);
        // Words the call asks something back about: the question that waits is read again after
        // them, and is heard to its end.
        const coffee = h.fakes.register.line('COF-I');
        if (coffee === null) throw new Error('expected instant coffee on the bill');
        await speak(
          h,
          resolver,
          { kind: 'clarify', question: { kind: 'howManyRemain', item: coffee.item } },
          'Take some of the coffee off.',
        );
        await h.settle(AFTER_MS);
        if (pendingOf(h).state !== 'armed') await heardToTheEnd(h);
        h.fresh();

        const repeat = await speak(h, resolver, REPEAT, ASK_FOR_A_REPEAT);
        expect(repeat.said.at(-1), 'the question, read again').toBe(state.question);
        expect(h.reasons.at(-1), 'why the question is read again').toBe('repeat');
        expect(pendingOf(h).state, 'the question is being read').toBe('reading');

        // Before the reading was heard: the answer sends and withdraws nothing.
        if (answer === '1') h.press('1');
        else await h.utter(answer);
        await h.settle();
        expect(requestSteps(h), `sent or withdrawn by "${answer}" before the reading`).toEqual(
          stepsBefore,
        );
        expect(h.callSession.gate.pending(), 'the confirmation still waits').not.toBeNull();

        // Once it was heard to its end, the same answer acts, once.
        await h.settle(AFTER_MS);
        if (pendingOf(h).state !== 'armed') await heardToTheEnd(h);
        if (answer === '1') h.press('1');
        else await h.utter(answer);
        await h.settle();
        expect(
          requestSteps(h).slice(stepsBefore.length),
          'sent or withdrawn after it',
        ).toHaveLength(1);
        expect(statuses(h), 'the requests after it').toEqual(state.statusesAfter);
      }
    },
  );

  it('[T06][F03] a spoken repeat that cuts into a readback says no line of its own; the readback is read again once, at once after the words of spoken help and after the wait for quiet after a repeat, and a 1 then sends', async () => {
    const readAgainAndHeard = async (h: ConversationHarness): Promise<void> => {
      await h.settle(HOLD_WAIT_MS);
      await heardToTheEnd(h);
    };
    const afterHelp = await wordsThenOne(readbackPending, HELP, ASK_FOR_HELP, readAgainAndHeard);
    const afterRepeat = await wordsThenOne(
      readbackPending,
      REPEAT,
      ASK_FOR_A_REPEAT,
      readAgainAndHeard,
    );
    expect(afterHelp.words, 'what the caller heard for spoken help').toEqual([
      WAITING_HELP,
      DRAFT_QUESTION,
    ]);
    expect(afterHelp.between, 'nothing more after the wait').toEqual([]);
    // The words cut into the readback like any speech. As after a 7 pressed into it, the gate reads
    // it again once, after its wait for quiet, and no line is said for the words before that.
    expect(afterRepeat.words, 'what the caller heard for the repeat').toEqual([]);
    expect(afterRepeat.between, 'the readback, read again').toEqual([DRAFT_QUESTION]);
    expect(afterRepeat).toEqual({
      ...afterHelp,
      words: [],
      between: [DRAFT_QUESTION],
      reason: 'repeat',
    });
    expect(afterRepeat.workedOut, 'the turn is reported to the gate').toBe(true);
    expect(afterRepeat.sentInside, 'requests sent by the 1').toEqual(['draft.consented']);
    expect(afterRepeat.statuses, 'the requests after the 1').toEqual(['QUEUED']);
  });
});

describe('[T12][F03] with no confirmation pending, a spoken repeat is answered as before', () => {
  it('[T12][F03] a spoken repeat says the last answer again, through the help dialog, as 7 does', async () => {
    const { h, resolver } = await scriptedCall();
    const total = await speak(h, resolver, TOTAL, 'What is the total?');
    expect(total.said, 'the answer').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);

    const repeat = await speak(h, resolver, REPEAT, ASK_FOR_A_REPEAT);
    expect(repeat.said, 'what the caller heard for the words').toEqual(total.said);
    expect(repeat.calls, 'the dialog modules the words reached').toEqual([
      'resolver.resolve',
      'help.repeat',
    ]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();

    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 says').toEqual(total.said);
    expect(h.freshCalls(), 'the dialog modules 7 reached').toEqual(['help.repeat']);
  });
});
