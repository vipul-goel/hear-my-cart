import { describe, expect, it } from 'vitest';

import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import type { Resolution } from '../types.js';
import { HELP_IN_OTHER_WORDS, REPEAT_IN_OTHER_WORDS } from './key-lines-support.js';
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
 * reads as one (docs/FEATURES.md, F03 and section 6.5; docs/TRD.md, section 9.4). It gets help: the
 * keys that act as the confirmation stands, which say what 7 does whenever 7 acts. It sends,
 * withdraws, reads back and ends nothing, and the turn counts as worked out. Spoken help is worked
 * out as well, but has the question read again right after it, so it names the keys that act while
 * the question is read, and a 1 counts only once that was heard. The words on the closed list, such as "Say that again.",
 * never reach the resolver then, and have the question read again as 7 does (spoken-answer.test.ts).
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

/* What help says while a confirmation is pending, word for word. */

/**
 * A readback heard to the end, before its replays stop: 1, 2, 7 and star. The gate keeps the hash
 * key until then.
 */
const DRAFT_HELP_BEFORE_STOP =
  'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, or star to pause speech.';
/**
 * A readback being read, or waiting to be read again after the caller's words, as it always is once
 * spoken help is said: 2 and star, the keys that act then.
 */
const DRAFT_HELP_WHILE_READ = 'Press 2 to cancel it, or star to pause speech.';
const OFFER_HELP_WHILE_READ = 'Press 2 to keep it, or star to pause speech.';
const DRAFT_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?';
const OFFER_QUESTION = 'Do you want to withdraw your request for instant coffee?';
/** A readback after its replays stop: 2, 7, star and the hash key. The gate drops every 1 then. */
const DRAFT_HELP_AFTER_STOP =
  'Press 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key for the keypad menu.';
const OFFER_HELP_BEFORE_STOP =
  'Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, or star to pause speech.';
const OFFER_HELP_AFTER_STOP =
  'Press 2 to keep it, 7 to hear the offer again, star to pause speech, or the hash key for the keypad menu.';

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
  expect(h.said().at(-1)).toBe(sessionPrompts.readbackStopped());
}

/** A state in which a request waits for its key. */
interface Waiting {
  /** As the test names say it. */
  readonly name: string;
  /** Brings a call that has just started to the state. */
  readonly reach: (h: ConversationHarness) => Promise<void>;
  /** What a spoken repeat says in the state. */
  readonly help: string;
  /** What spoken help says in the state, and then the question, read again. */
  readonly spokenHelp: readonly [string, string];
}

const DRAFT_SPOKEN_HELP = [DRAFT_HELP_WHILE_READ, DRAFT_QUESTION] as const;
const OFFER_SPOKEN_HELP = [OFFER_HELP_WHILE_READ, OFFER_QUESTION] as const;

const READBACK_ARMED: Waiting = {
  name: 'a readback heard to the end, before its replays stop',
  reach: async (h) => {
    await readbackPending(h);
    await heardToTheEnd(h);
  },
  help: DRAFT_HELP_BEFORE_STOP,
  spokenHelp: DRAFT_SPOKEN_HELP,
};

const READBACK_STOPPED: Waiting = {
  name: 'a readback after its replays stopped',
  reach: async (h) => {
    await readbackPending(h);
    await stopReplays(h);
  },
  help: DRAFT_HELP_AFTER_STOP,
  spokenHelp: DRAFT_SPOKEN_HELP,
};

const OFFER_ARMED: Waiting = {
  name: 'an offer to withdraw heard to the end, before its replays stop',
  reach: async (h) => {
    await offerPending(h);
    await heardToTheEnd(h);
  },
  help: OFFER_HELP_BEFORE_STOP,
  spokenHelp: OFFER_SPOKEN_HELP,
};

const OFFER_STOPPED: Waiting = {
  name: 'an offer to withdraw after its replays stopped',
  reach: async (h) => {
    await offerPending(h);
    await stopReplays(h);
  },
  help: OFFER_HELP_AFTER_STOP,
  spokenHelp: OFFER_SPOKEN_HELP,
};

/** What a call heard and did from one utterance on, up to a 1 pressed after it. */
interface Outcome {
  /** The last thing the caller heard before the words. */
  readonly lastBefore: string | undefined;
  readonly words: string[];
  readonly calls: string[];
  /** Whether the words' turn was reported to the gate as worked out. */
  readonly workedOut: boolean;
  /** The confirmation's interrupted readbacks, once the words were answered. */
  readonly interruptions: number | null;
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
  const lastBefore = h.said().at(-1);
  const mark = h.trace.length;
  const heard = await speak(h, resolver, resolution, words);
  const turn = h.turns.at(-1);
  const interruptions = h.callSession.gate.pending()?.interruptions ?? null;
  await beforeOne(h);
  const between = h.fresh();
  h.press('1');
  await h.settle();
  const after = h.trace.slice(mark);
  return {
    lastBefore,
    words: heard.said,
    calls: heard.calls,
    workedOut: turn !== undefined && h.understood.includes(turn.turn),
    interruptions,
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

describe('[T06][F03] a spoken repeat while a request waits for its key gets help', () => {
  it.each([READBACK_ARMED, READBACK_STOPPED, OFFER_ARMED, OFFER_STOPPED])(
    '[T06][F03] $name: a spoken repeat gets the keys that act there, is worked out, and sends, withdraws, reads back and ends nothing; spoken help gets the keys that act while the question is read, and then the question',
    async (state) => {
      const { h, resolver } = await scriptedCall();
      await state.reach(h);
      const before = { ...pendingOf(h) };
      const stepsBefore = requestSteps(h);
      const statusesBefore = statuses(h);

      const repeat = await speak(h, resolver, REPEAT, ASK_FOR_A_REPEAT);
      expect(repeat.said, 'what the caller heard for the words').toEqual([state.help]);
      // The resolver took the words, and the draft dialog was asked once what waits, as the line
      // was sent. No other dialog module was asked for them: not the help dialog, whose repeat is
      // the speech queue's.
      expect(repeat.calls, 'the dialog modules the words reached').toEqual([
        'resolver.resolve',
        'draft.waiting',
      ]);
      const turn = h.turns.at(-1);
      if (turn === undefined) throw new Error('expected the turn of the words');
      expect(h.understood, 'the turns reported as worked out').toContain(turn.turn);

      // Nothing more is said or done: the readback or the offer is not read again, and the
      // confirmation is the same one, in the same state, with no new readback.
      await h.settle(AFTER_MS);
      expect(h.fresh(), 'what the caller heard after the words').toEqual([]);
      expect(h.freshCalls(), 'the dialog modules reached after the words').toEqual([]);
      expect(h.callSession.gate.pending(), 'the confirmation, field by field').toEqual(before);
      expect(requestSteps(h), 'requests sent or withdrawn').toEqual(stepsBefore);
      expect(statuses(h), 'the requests').toEqual(statusesBefore);
      expect(h.trace, "the help dialog's repeat").not.toContain('help.repeat');

      // Spoken help, in the same state, has the question read again right after it.
      const help = await speak(h, resolver, HELP, ASK_FOR_HELP);
      expect(help.said, 'what the caller heard for spoken help').toEqual(state.spokenHelp);
      expect(help.calls, 'the dialog modules spoken help reached').toEqual([
        'resolver.resolve',
        'draft.waiting',
      ]);
      expect(pendingOf(h), 'the same confirmation, being read').toMatchObject({
        id: before.id,
        state: 'reading',
        interruptions: before.interruptions,
      });
      expect(requestSteps(h), 'requests sent or withdrawn').toEqual(stepsBefore);
    },
  );

  it.each([
    {
      ...READBACK_ARMED,
      sentInside: ['draft.consented'],
      withdrawnInside: [],
      statusesAfter: ['QUEUED'],
    },
    {
      ...OFFER_ARMED,
      sentInside: [],
      withdrawnInside: ['draft.consented'],
      statusesAfter: ['WITHDRAWN'],
    },
  ])(
    '[T06][F03] $name: a fresh 1 right after a spoken repeat acts, once; right after spoken help it does nothing, and it acts, once, when the question was heard again',
    async (state) => {
      const tooEarly = await wordsThenOne(state.reach, HELP, ASK_FOR_HELP, pressAtOnce);
      expect(tooEarly.words, 'what the caller heard for spoken help').toEqual(state.spokenHelp);
      expect(tooEarly.workedOut, 'spoken help is reported as worked out').toBe(true);
      expect(
        [...tooEarly.sentInside, ...tooEarly.withdrawnInside],
        'sent and withdrawn by a 1 right after spoken help',
      ).toEqual([]);
      expect(tooEarly.pending, 'a confirmation pending after that 1').toBe(true);

      const afterHelp = await wordsThenOne(state.reach, HELP, ASK_FOR_HELP, heardToTheEnd);
      const afterRepeat = await wordsThenOne(state.reach, REPEAT, ASK_FOR_A_REPEAT, pressAtOnce);
      expect(afterRepeat).toEqual({ ...afterHelp, words: [state.help] });
      expect(afterRepeat.words, 'what the caller heard for the words').toEqual([state.help]);
      expect(afterRepeat.workedOut, 'the turn is reported as worked out').toBe(true);
      // The 1 consents once, from inside the draft dialog's consented.
      expect(afterRepeat.sentInside, 'requests sent by the 1').toEqual(state.sentInside);
      expect(afterRepeat.withdrawnInside, 'withdrawals made by the 1').toEqual(
        state.withdrawnInside,
      );
      expect(afterRepeat.statuses, 'the requests after the 1').toEqual(state.statusesAfter);
      expect(afterRepeat.pending, 'a confirmation pending after the 1').toBe(false);
    },
  );

  it('[T06][F03] a spoken repeat that cuts into a readback gets the words of spoken help; the readback is read again once, at once after spoken help and after the wait for quiet after a repeat, and a 1 then sends', async () => {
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
    expect(afterHelp.words, 'what the caller heard for spoken help').toEqual(DRAFT_SPOKEN_HELP);
    expect(afterHelp.between, 'nothing more after the wait').toEqual([]);
    expect(afterRepeat).toEqual({
      ...afterHelp,
      words: [DRAFT_HELP_WHILE_READ],
      between: [DRAFT_QUESTION],
    });
    // The words cut into the readback like any speech; the help is said before it is read again,
    // so it names only the keys that act until then: 2 and star.
    expect(afterRepeat.words, 'what the caller heard for the words').toEqual([
      DRAFT_HELP_WHILE_READ,
    ]);
    expect(afterRepeat.interruptions, 'interrupted readbacks').toBe(1);
    expect(afterRepeat.between, 'the readback, read again').toEqual([afterRepeat.lastBefore]);
    expect(afterRepeat.workedOut, 'the turn is reported as worked out').toBe(true);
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
