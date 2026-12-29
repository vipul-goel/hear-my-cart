import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { LineFacts } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type CallFlow,
  type Confirmation,
  type FlowConsentGate,
  type FlowSession,
  type SpeechQueue,
  type Utterance,
  type UtteranceId,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { createDraftDialog } from '../draft/index.js';
import { READBACK_WITHHELD, keyResultText } from '../draft/spoken.js';
import { itemLine } from '../guided/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import type { Resolution, Resolver } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import { HELP_IN_OTHER_WORDS, REPEAT_IN_OTHER_WORDS } from './key-lines-support.js';
import {
  QUIET_MS,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * Help and a spoken repeat while a request waits for its key (docs/FEATURES.md, F03 and section
 * 6.5; docs/TRD.md, section 9.4). Either line names only the keys that act as it says, and it is
 * worded when it is sent, by the state the confirmation is in then:
 * - heard to the end, with the guard window passed: 1, 2, 7 and star;
 * - three interrupted readbacks and no reading in flight (the replays stopped): 2, 7, star and the
 *   hash key;
 * - being read: a reading queued or playing, the wait for the replay after the caller spoke, a
 *   readback not read because the bill could not be checked (also once the replays stopped), and
 *   an offer to withdraw a request that no longer stands as offered: 2 and star.
 * A confirmation that has ended by then is not named: the line is the help of the context the call
 * is in then. When the gate cannot be read as the line is sent, a confirmation context gets the
 * words for one being read, and any other context its own help. With no confirmation pending, help
 * by key and in speech, and a spoken repeat, which says the last answer again, are as they always
 * were. Both lines count as worked out, so the first 1 after the words for a request heard to the
 * end sends it.
 *
 * The gate may also be unreadable as the caller's words are routed. In a confirmation context the
 * line is still worded as it is sent: by the state then, if the gate can be read again by that
 * time, and otherwise with the words for one being read. In any other context, help is that
 * context's own and a spoken repeat says the last answer again. Such a turn is not reported to the
 * gate as worked out: if the gate can be read again as the line is sent, the words for a request
 * heard to the end name 2, 7 and star but not 1, and the first 1 after them sends nothing and gets
 * the line for a held 1.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee: the keypad
 * menu drafts its removal, or sends it, and then 6 offers to withdraw it. A test resolver answers
 * each utterance as the test says, with no model, and can hold its answer back until the test
 * releases it. Help and a repeat are asked for in words on no closed list, as the listed ones have
 * the question of a waiting request read again (spoken-answer.test.ts).
 * A line can also wait after it is queued: the line for a 1 that did not count waits
 * out its coalescing window before it is sent, and a line queued after it waits behind it, so the
 * confirmation can change between the moment a line is queued and the moment it is sent.
 */

/* ------------------------------------------------------------------------------------------ *
 * What the call says
 * ------------------------------------------------------------------------------------------ */

/** A readback heard to the end: 1, 2, 7 and star. The gate keeps the hash key until then. */
const DRAFT_ARMED =
  'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, or star to pause speech.';
/** An offer to withdraw heard to the end: 1, 2, 7 and star. */
const OFFER_ARMED =
  'Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, or star to pause speech.';
/** After the replays stopped: 2, 7, star and the hash key. The gate drops every 1 then. */
const DRAFT_STOPPED =
  'Press 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key for the keypad menu.';
const OFFER_STOPPED =
  'Press 2 to keep it, 7 to hear the offer again, star to pause speech, or the hash key for the keypad menu.';
/** While the request is being read, or is still to be read again by itself: 2 and star. */
const DRAFT_READING = 'Press 2 to cancel it, or star to pause speech.';
const OFFER_READING = 'Press 2 to keep it, or star to pause speech.';
/** Help in the linked call of a staffed checkout. */
const LINKED_HELP =
  'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, star to pause speech, or the hash key for the keypad menu.';

const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';
const KEPT_ON_PAUSE = 'Nothing was sent. Your request was not withdrawn.';
const COFFEE_CHANGED =
  'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.';
const OFFER_STATUS_CHANGED =
  'The status of your request changed, so it was not withdrawn. Nothing was sent. Press 6 for its status.';

/* ------------------------------------------------------------------------------------------ *
 * Time
 * ------------------------------------------------------------------------------------------ */

/** How long the gate waits before it reads an interrupted readback again. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** Long enough for everything the call says by itself after a line to be sent. */
const AFTER_MS = 5_000;

/** How long a line with a coalescing key waits before it can be sent. */
function coalesceMs(h: ConversationHarness): number {
  return h.config.timing.coalesceMs;
}

/* ------------------------------------------------------------------------------------------ *
 * The caller's words, and a resolver the test drives
 * ------------------------------------------------------------------------------------------ */

const HELP: Resolution = Object.freeze({ kind: 'help' });
const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });
/** Words the resolver drops: the turn is not worked out, so a confirmation it holds stays held. */
const DROPPED: Resolution = Object.freeze({ kind: 'abandoned' });
/** The question of a request for the total. */
const TOTAL_ASKED = Object.freeze({ field: 'total' as const });
const TOTAL: Resolution = Object.freeze({ kind: 'query', question: TOTAL_ASKED });

/** Help or a repeat, asked for in speech. */
interface Asking {
  /** As the test names say it. */
  readonly asking: string;
  readonly words: string;
  readonly resolution: Resolution;
}

const SPOKEN_HELP: Asking = {
  asking: 'spoken help',
  words: HELP_IN_OTHER_WORDS,
  resolution: HELP,
};
const SPOKEN_REPEAT: Asking = {
  asking: 'a spoken repeat',
  words: REPEAT_IN_OTHER_WORDS,
  resolution: REPEAT,
};
const ASKINGS: readonly Asking[] = [SPOKEN_HELP, SPOKEN_REPEAT];

/** A resolver that answers each utterance as the test says, with no model. */
interface TestResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** From now on each answer waits until `release`. */
  hold(): void;
  /** Gives every answer that waits, and answers at once from then on. */
  release(): void;
}

function testResolver(): TestResolver {
  let holding = false;
  const waiting: (() => void)[] = [];
  const resolver: TestResolver = {
    next: DROPPED,
    resolve(input) {
      const answer = resolver.next;
      const give = (): Resolution => (input.signal.aborted ? DROPPED : answer);
      if (!holding) return Promise.resolve(give());
      return new Promise<Resolution>((resolve) => {
        waiting.push(() => {
          resolve(give());
        });
      });
    },
    reset: () => undefined,
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const answer of waiting.splice(0)) answer();
    },
  };
  return resolver;
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: TestResolver;
}

async function staffed(): Promise<Call> {
  const resolver = testResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

/** The caller says `words`, which the resolver answers with `resolution`; what was said for them. */
async function say(c: Call, resolution: Resolution, words: string): Promise<string[]> {
  c.resolver.next = resolution;
  c.h.fresh();
  c.h.speak(words);
  await c.h.settle();
  return c.h.fresh();
}

/** The caller asks for help or a repeat in speech; what was said for it. */
function ask(c: Call, asking: Asking): Promise<string[]> {
  return say(c, asking.resolution, asking.words);
}

/* ------------------------------------------------------------------------------------------ *
 * Reading the call
 * ------------------------------------------------------------------------------------------ */

function pendingOf(h: ConversationHarness): Confirmation {
  const pending = h.callSession.gate.pending();
  if (pending === null) throw new Error('expected a confirmation pending');
  return pending;
}

function lastSaid(h: ConversationHarness): string {
  const last = h.said().at(-1);
  if (last === undefined) throw new Error('expected something said');
  return last;
}

/** Instant coffee on the bill, the first item. */
function coffee(h: ConversationHarness): LineFacts {
  const line = h.fakes.register.line('COF-I');
  if (line === null) throw new Error('expected instant coffee on the bill');
  return line;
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

/** True when the turn of the latest words was reported to the gate as worked out. */
function workedOut(h: ConversationHarness): boolean {
  const turn = h.turns.at(-1);
  if (turn === undefined) throw new Error('expected the turn of the words');
  return h.understood.includes(turn.turn);
}

/* ------------------------------------------------------------------------------------------ *
 * Bringing a call to a state
 * ------------------------------------------------------------------------------------------ */

/** The keypad menu drafts the removal of instant coffee, and its readback is sent; its words. */
async function readbackSent(h: ConversationHarness): Promise<string> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.settle();
  expect(pendingOf(h).subject.kind, 'a draft waits for its key').toBe('draft');
  return lastSaid(h);
}

/** That removal is sent, and 6 has the offer to withdraw it sent; the offer's words. */
async function offerSent(h: ConversationHarness): Promise<string> {
  await sendRemovalOfFirstItem(h);
  h.press('6');
  await h.settle();
  expect(pendingOf(h).subject.kind, 'the offer to withdraw waits for its key').toBe('withdrawal');
  return lastSaid(h);
}

/** The reading in flight is heard to the end and the guard window passes. */
async function heardToTheEnd(h: ConversationHarness): Promise<void> {
  await h.armReadback();
  expect(pendingOf(h).state, 'heard to the end').toBe('armed');
}

/** The caller cuts into the reading `times` times, each time once it has been read again. */
async function cutInto(h: ConversationHarness, times: number): Promise<void> {
  for (let round = 0; round < times; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle();
    await h.settle(HOLD_WAIT_MS);
  }
}

/** The caller cuts into the reading until the gate stops reading it again. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  await cutInto(h, MAX_INTERRUPTED_READBACKS);
  expect(lastSaid(h), 'the replays stopped').toBe(sessionPrompts.readbackStopped());
}

/** The bill cannot be checked from now on, and 7 asks for a reading, which is not read. */
async function readingWithheld(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability('stale');
  await h.settle();
  h.fresh();
  h.press('7');
  await h.settle();
  expect(h.fresh(), 'what is said in place of the reading').toEqual([READBACK_WITHHELD]);
}

/**
 * Words the call drops leave the confirmation held, so the 1 pressed next does not count: the line
 * for that 1 is queued, and waits out its coalescing window before it is sent. A line queued after
 * it waits behind it.
 */
async function heldOneQueued(c: Call): Promise<void> {
  const steps = requestSteps(c.h);
  expect(await say(c, DROPPED, 'Hmm.'), 'what was said for words the call dropped').toEqual([]);
  c.h.press('1');
  await c.h.settle();
  expect(c.h.fresh(), 'what was sent by now').toEqual([]);
  expect(requestSteps(c.h), 'requests sent or withdrawn, after that 1').toEqual(steps);
}

/** A staffed call whose draft dialog sees the open request as the request book holds it. */
interface ApprovalCall extends Call {
  /** The cashier approves the open request. The call is not told of it yet. */
  approveUnheard(): void;
}

async function callWithUnheardApproval(): Promise<ApprovalCall> {
  let approved: Request | null = null;
  const resolver = testResolver();
  const h = await staffedCall({
    parts: (real, deps) => ({
      ...real,
      resolver,
      draft: createDraftDialog({
        ...deps,
        facades: {
          ...deps.facades,
          request: {
            ...deps.facades.request,
            open: () => approved ?? deps.facades.request.open(),
          },
        },
      }),
    }),
  });
  return {
    h,
    resolver,
    approveUnheard() {
      const open = h.fakes.request.open();
      if (open === null) throw new Error('expected an open request');
      approved = { ...open, status: 'APPROVED_PENDING', version: open.version + 1 };
    },
  };
}

/** The cashier approves the open request, and the call is told at once. */
function approveHeard(h: ConversationHarness): void {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected an open request');
  const now = h.scheduler.now();
  h.fakes.requests.update(open.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...open.timestamps, approvedAt: now, updatedAt: now },
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The keys a line names, and what each does
 * ------------------------------------------------------------------------------------------ */

type Subject = 'draft' | 'withdrawal';
type NamedKey = '1' | '2' | '7' | '*' | '#';

const KEY_NAMES: Readonly<Record<NamedKey, string>> = {
  '1': '1',
  '2': '2',
  '7': '7',
  '*': 'star',
  '#': 'the hash key',
};

const WHAT_IT_DOES: Readonly<Record<Subject, Readonly<Record<NamedKey, string>>>> = {
  draft: {
    '1': 'sends the request once',
    '2': 'cancels it',
    '7': 'reads it again',
    '*': 'pauses speech',
    '#': 'opens the keypad menu',
  },
  withdrawal: {
    '1': 'withdraws the request once',
    '2': 'keeps it',
    '7': 'reads the offer again',
    '*': 'pauses speech',
    '#': 'opens the keypad menu',
  },
};

/** A call brought to a state, with the words of the request's reading there. */
interface Reached extends Call {
  /** The readback, or the offer to withdraw. */
  readonly reading: string;
}

/** Presses `key` and fails unless it does what the line said it does. */
async function expectKeyActs(c: Reached, subject: Subject, key: NamedKey): Promise<void> {
  const { h } = c;
  const mark = h.trace.length;
  const stepsBefore = requestSteps(h).length;
  const statusesBefore = statuses(h);
  const firstItem = coffee(h);
  h.fresh();
  h.press(key);
  await h.settle();
  const heard = h.fresh();

  if (key === '1') {
    const step = subject === 'draft' ? 'request.submit' : 'request.withdraw';
    expect(enclosing(h.trace.slice(mark), step), 'what the 1 sent or withdrew').toEqual([
      'draft.consented',
    ]);
    expect(h.callSession.gate.pending(), 'a confirmation pending after the 1').toBeNull();
    expect(statuses(h), 'the requests after the 1').toEqual([
      subject === 'draft' ? 'QUEUED' : 'WITHDRAWN',
    ]);
    return;
  }

  switch (key) {
    case '2':
      expect(heard, 'what 2 led to').toEqual([subject === 'draft' ? CANCELLED : KEPT]);
      expect(h.callSession.gate.pending(), 'a confirmation pending after 2').toBeNull();
      break;
    case '7':
      expect(heard, 'what 7 led to').toEqual([c.reading]);
      expect(pendingOf(h).state, 'the confirmation after 7').toBe('reading');
      expect(pendingOf(h).utteranceId, 'a reading in flight after 7').not.toBeNull();
      break;
    case '*':
      expect(heard, 'what star led to').toEqual(
        subject === 'draft' ? [SPEECH_PAUSED] : [SPEECH_PAUSED, KEPT_ON_PAUSE],
      );
      expect(h.view().paused(), 'speech paused').toBe(true);
      expect(h.callSession.gate.pending(), 'a confirmation pending after star').toBeNull();
      break;
    case '#':
      expect(heard, 'what the hash key led to').toEqual([
        subject === 'draft' ? CANCELLED : KEPT,
        itemLine('opened', firstItem.item, firstItem.quantity),
      ]);
      expect(h.inputMode(), 'the input after the hash key').toBe('menu');
      expect(h.callSession.gate.pending(), 'a confirmation pending after the hash key').toBeNull();
      break;
  }
  expect(requestSteps(h).slice(stepsBefore), 'requests sent or withdrawn').toEqual([]);
  expect(statuses(h), 'the requests').toEqual(statusesBefore);
}

/* ------------------------------------------------------------------------------------------ *
 * The states of a request that waits for its key
 * ------------------------------------------------------------------------------------------ */

interface WaitingState {
  /** As the test names say it. */
  readonly name: string;
  readonly subject: Subject;
  /** A staffed call brought to the state. */
  readonly reach: () => Promise<Reached>;
  /** What help and a spoken repeat say there. */
  readonly words: string;
  /** What the call says by itself once the line has been said, before the caller does anything. */
  readonly follows: (reading: string) => readonly string[];
  /** The keys the words name. */
  readonly keys: readonly NamedKey[];
}

const DRAFT_HEARD: WaitingState = {
  name: 'a readback heard to the end',
  subject: 'draft',
  reach: async () => {
    const c = await staffed();
    const reading = await readbackSent(c.h);
    await heardToTheEnd(c.h);
    return { ...c, reading };
  },
  words: DRAFT_ARMED,
  follows: () => [],
  keys: ['1', '2', '7', '*'],
};

const DRAFT_STOPPED_STATE: WaitingState = {
  name: 'a readback whose replays stopped after three interrupted readbacks',
  subject: 'draft',
  reach: async () => {
    const c = await staffed();
    const reading = await readbackSent(c.h);
    await stopReplays(c.h);
    return { ...c, reading };
  },
  words: DRAFT_STOPPED,
  follows: () => [],
  keys: ['2', '7', '*', '#'],
};

const DRAFT_CUT_INTO: WaitingState = {
  name: 'a readback the words cut into, waiting to be read again',
  subject: 'draft',
  reach: async () => {
    const c = await staffed();
    const reading = await readbackSent(c.h);
    return { ...c, reading };
  },
  words: DRAFT_READING,
  follows: (reading) => [reading],
  keys: ['2', '*'],
};

const DRAFT_WITHHELD: WaitingState = {
  name: 'a readback not read because the bill could not be checked, before the replays stopped',
  subject: 'draft',
  reach: async () => {
    const c = await staffed();
    const reading = await readbackSent(c.h);
    await heardToTheEnd(c.h);
    await readingWithheld(c.h);
    return { ...c, reading };
  },
  words: DRAFT_READING,
  follows: () => [READBACK_WITHHELD],
  keys: ['2', '*'],
};

const DRAFT_WITHHELD_AFTER_STOP: WaitingState = {
  name: 'a readback not read because the bill could not be checked, after the replays stopped',
  subject: 'draft',
  reach: async () => {
    const c = await staffed();
    const reading = await readbackSent(c.h);
    await stopReplays(c.h);
    await readingWithheld(c.h);
    return { ...c, reading };
  },
  words: DRAFT_READING,
  follows: () => [READBACK_WITHHELD],
  keys: ['2', '*'],
};

const OFFER_HEARD: WaitingState = {
  name: 'an offer to withdraw heard to the end',
  subject: 'withdrawal',
  reach: async () => {
    const c = await staffed();
    const reading = await offerSent(c.h);
    await heardToTheEnd(c.h);
    return { ...c, reading };
  },
  words: OFFER_ARMED,
  follows: () => [],
  keys: ['1', '2', '7', '*'],
};

const OFFER_STOPPED_STATE: WaitingState = {
  name: 'an offer to withdraw whose replays stopped after three interrupted readbacks',
  subject: 'withdrawal',
  reach: async () => {
    const c = await staffed();
    const reading = await offerSent(c.h);
    await stopReplays(c.h);
    return { ...c, reading };
  },
  words: OFFER_STOPPED,
  follows: () => [],
  keys: ['2', '7', '*', '#'],
};

const OFFER_CUT_INTO: WaitingState = {
  name: 'an offer to withdraw the words cut into, waiting to be read again',
  subject: 'withdrawal',
  reach: async () => {
    const c = await staffed();
    const reading = await offerSent(c.h);
    return { ...c, reading };
  },
  words: OFFER_READING,
  follows: (reading) => [reading],
  keys: ['2', '*'],
};

const OFFER_NO_LONGER_STANDS: WaitingState = {
  name: 'an offer to withdraw heard to the end, whose request the cashier approved before the call heard of it',
  subject: 'withdrawal',
  reach: async () => {
    const c = await callWithUnheardApproval();
    const reading = await offerSent(c.h);
    await heardToTheEnd(c.h);
    c.approveUnheard();
    return { ...c, reading };
  },
  words: OFFER_READING,
  follows: () => [],
  keys: ['2', '*'],
};

const STATES: readonly WaitingState[] = [
  DRAFT_HEARD,
  DRAFT_STOPPED_STATE,
  DRAFT_CUT_INTO,
  DRAFT_WITHHELD,
  DRAFT_WITHHELD_AFTER_STOP,
  OFFER_HEARD,
  OFFER_STOPPED_STATE,
  OFFER_CUT_INTO,
  OFFER_NO_LONGER_STANDS,
];

/* ------------------------------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------------------------------ */

// The cases are written out with plain loops, so that each test name holds a state's name in full.

describe('[T06][F03] help and a spoken repeat name the keys that act in the state the request is in when the line is sent', () => {
  for (const state of STATES) {
    for (const asking of ASKINGS) {
      it(`[T06][F03] ${state.name}: ${asking.asking} gets exactly the words for that state, nothing else is said for it, and it counts as worked out`, async () => {
        const c = await state.reach();
        const { h } = c;
        const steps = requestSteps(h);
        const statusesBefore = statuses(h);

        // Soft, so that the rest is checked as well: a wrong line still fails the test.
        expect
          .soft(await ask(c, asking), 'what the caller heard for the words')
          .toEqual([state.words]);
        expect(workedOut(h), 'the turn was reported as worked out').toBe(true);
        expect(h.trace, "the help dialog's repeat").not.toContain('help.repeat');

        await h.settle(AFTER_MS);
        expect(h.fresh(), 'what the call said by itself after the line').toEqual(
          state.follows(c.reading),
        );
        expect(requestSteps(h), 'requests sent or withdrawn').toEqual(steps);
        expect(statuses(h), 'the requests').toEqual(statusesBefore);
      });
    }
  }
});

describe('[T06][F03] each key the line names acts as the line says when it is pressed next', () => {
  for (const state of STATES) {
    for (const asking of ASKINGS) {
      for (const key of state.keys) {
        it(`[T06][F03] ${state.name}, then ${asking.asking}: ${KEY_NAMES[key]}, pressed next, ${WHAT_IT_DOES[state.subject][key]}`, async () => {
          const c = await state.reach();
          // Soft, so that the key is checked as well: a wrong line still fails the test.
          expect
            .soft(await ask(c, asking), 'what the caller heard for the words')
            .toEqual([state.words]);
          await expectKeyActs(c, state.subject, key);
        });
      }
    }
  }
});

describe('[T06][F03] a reading in flight when the line is sent: the line names only 2 and star', () => {
  it.each(ASKINGS)(
    '[T06][F03] the words cut into a readback and are answered while its replay plays: $asking gets only 2 and star, and 2 then cancels the request',
    async (asking) => {
      const c = await staffed();
      const reading = await readbackSent(c.h);
      c.resolver.hold();
      expect(await ask(c, asking), 'what was said while the answer was held').toEqual([]);
      expect(pendingOf(c.h).interruptions, 'interrupted readbacks').toBe(1);
      await c.h.settle(HOLD_WAIT_MS);
      expect(c.h.fresh(), 'the replay').toEqual([reading]);
      expect(pendingOf(c.h).utteranceId, 'a reading in flight').not.toBeNull();

      c.resolver.release();
      await c.h.settle();
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect.soft(c.h.fresh(), 'what the caller heard for the words').toEqual([DRAFT_READING]);
      expect(workedOut(c.h), 'the turn was reported as worked out').toBe(true);
      await expectKeyActs({ ...c, reading }, 'draft', '2');
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a readback heard to the end; the line waits behind the line for a 1 that did not count, and 7 queues a reading behind it before it is sent: $asking gets only 2 and star, then the readback is read, and 2 then cancels the request',
    async (asking) => {
      const c = await staffed();
      const reading = await readbackSent(c.h);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      c.h.press('7');
      expect(pendingOf(c.h).utteranceId, 'a reading queued').not.toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the key is checked as well: a wrong line still fails the test.
      expect
        .soft(c.h.fresh(), 'what the caller heard')
        .toEqual([keyResultText('held', 'draft'), DRAFT_READING, reading]);
      await expectKeyActs({ ...c, reading }, 'draft', '2');
    },
  );
});

describe('[T06][F03] the line is worded by the state the request is in when it is sent', () => {
  it.each(ASKINGS)(
    '[T06][F03] the words cut into a readback, which is read again and heard to the end before the answer comes: $asking gets the words for a request heard to the end, and the first 1 then sends it once',
    async (asking) => {
      const c = await staffed();
      const reading = await readbackSent(c.h);
      c.resolver.hold();
      expect(await ask(c, asking), 'what was said while the answer was held').toEqual([]);
      await c.h.settle(HOLD_WAIT_MS);
      expect(c.h.fresh(), 'the replay').toEqual([reading]);
      await heardToTheEnd(c.h);

      c.resolver.release();
      await c.h.settle();
      expect(c.h.fresh(), 'what the caller heard for the words').toEqual([DRAFT_ARMED]);
      await expectKeyActs({ ...c, reading }, 'draft', '1');
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] the words cut into a readback, and its replays stop before the answer comes: $asking gets the words for the replays having stopped',
    async (asking) => {
      const c = await staffed();
      await readbackSent(c.h);
      c.resolver.hold();
      expect(await ask(c, asking), 'what was said while the answer was held').toEqual([]);
      for (let round = 1; round < MAX_INTERRUPTED_READBACKS; round += 1) {
        await c.h.settle(HOLD_WAIT_MS);
        const replay = pendingOf(c.h).utteranceId;
        if (replay === null) throw new Error('expected the replay in flight');
        // The tracker reports the replay cut off: no new caller input, so the turn stays current.
        c.h.tracker.interrupt(replay);
      }
      expect(pendingOf(c.h).interruptions, 'interrupted readbacks').toBe(3);
      expect(pendingOf(c.h).utteranceId, 'a reading in flight').toBeNull();
      c.h.fresh();

      c.resolver.release();
      await c.h.settle();
      expect(c.h.fresh(), 'what the caller heard for the words').toEqual([DRAFT_STOPPED]);
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a readback heard to the end after two interrupted readbacks; the line waits behind the line for a 1 that did not count, and 7 and the caller cutting in stop the replays before it is sent: $asking gets the words for the replays having stopped, and the hash key then opens the keypad menu',
    async (asking) => {
      const c = await staffed();
      const reading = await readbackSent(c.h);
      await cutInto(c.h, MAX_INTERRUPTED_READBACKS - 1);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      c.h.press('7');
      c.h.interrupt();
      expect(pendingOf(c.h).interruptions, 'interrupted readbacks').toBe(3);
      expect(pendingOf(c.h).utteranceId, 'a reading in flight').toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the key is checked as well: a wrong line still fails the test.
      expect
        .soft(c.h.fresh(), 'what the caller heard')
        .toEqual([
          keyResultText('held', 'draft', { item: coffee(c.h).item, stage: 'stopped' }),
          DRAFT_STOPPED,
        ]);
      await expectKeyActs({ ...c, reading }, 'draft', '#');
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a readback heard to the end; the line waits behind the line for a 1 that did not count, and 2 cancels the request before it is sent: $asking names no key of that request and is the help of the linked call',
    async (asking) => {
      const c = await staffed();
      await readbackSent(c.h);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      c.h.press('2');
      expect(c.h.callSession.gate.pending(), 'a confirmation pending after 2').toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect.soft(c.h.fresh(), 'what the caller heard').toEqual([LINKED_HELP, CANCELLED]);
      expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a readback heard to the end; the line waits behind the line for a 1 that did not count, and the target line changes on the bill before it is sent: $asking names no key of that request and is the help of the linked call',
    async (asking) => {
      const c = await staffed();
      await readbackSent(c.h);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      c.h.fakes.register.setQuantity('COF-I', 3);
      expect(c.h.callSession.gate.pending(), 'a confirmation pending after the change').toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect.soft(c.h.fresh(), 'what the caller heard').toEqual([LINKED_HELP, COFFEE_CHANGED]);
      expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual([]);
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] an offer to withdraw heard to the end; the line waits behind the line for a 1 that did not count, and the cashier approves the request before it is sent: $asking names no key of the offer and is the help of the linked call',
    async (asking) => {
      const c = await staffed();
      await offerSent(c.h);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      approveHeard(c.h);
      expect(
        c.h.callSession.gate.pending(),
        'a confirmation pending after the approval',
      ).toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect
        .soft(c.h.fresh(), 'what the caller heard')
        .toEqual([LINKED_HELP, OFFER_STATUS_CHANGED]);
      expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual(['facade request.submit']);
      expect(statuses(c.h), 'the requests').toEqual(['APPROVED_PENDING']);
    },
  );

  it.each([
    { ...SPOKEN_HELP, expected: [LINKED_HELP], module: 'help.help' },
    { ...SPOKEN_REPEAT, expected: [COFFEE_CHANGED], module: 'help.repeat' },
  ])(
    '[T06][F03] the words cut into a readback, and the target line changes on the bill before the answer comes: with nothing waiting by then, $asking is answered as with no request waiting',
    async ({ resolution, words, expected, module }) => {
      const c = await staffed();
      await readbackSent(c.h);
      c.resolver.hold();
      expect(await say(c, resolution, words), 'what was said while the answer was held').toEqual(
        [],
      );
      c.h.fakes.register.setQuantity('COF-I', 3);
      await c.h.settle();
      expect(c.h.fresh(), 'what the change led to').toEqual([COFFEE_CHANGED]);
      expect(c.h.callSession.gate.pending(), 'a confirmation pending after the change').toBeNull();
      c.h.freshCalls();

      c.resolver.release();
      await c.h.settle();
      expect(c.h.fresh(), 'what the caller heard for the words').toEqual(expected);
      expect(c.h.freshCalls(), 'the dialog modules the answer reached').toEqual([module]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A gate that cannot be read as the line is sent
 * ------------------------------------------------------------------------------------------ */

/** Whether the conversation can read the gate while a line it queued is being sent. */
interface GateReads {
  failAsSent: boolean;
}

/**
 * The conversation over a view of the session whose gate cannot be read while a line the
 * conversation queued is being rendered for sending, as long as `reads.failAsSent` is set. The
 * gate itself, the speech queue and everything else are the call's own.
 */
function gateUnreadableAsSent(flow: CallFlow, reads: GateReads): CallFlow {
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
        if (reads.failAsSent && sending > 0) throw new Error('The gate cannot be read.');
        return session.gate.pending();
      },
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn) => {
        session.gate.understood(turn);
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

async function callWithGateUnreadableAsSent(): Promise<UnreadableCall> {
  const reads: GateReads = { failAsSent: false };
  const resolver = testResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateUnreadableAsSent(
        createConversationFlow(deps, { ...conversationParts(deps), resolver }),
        reads,
      ),
  });
  return { h, resolver, reads };
}

describe('[T06][F03] the gate cannot be read as the line is sent', () => {
  it.each([
    ...ASKINGS.map((asking) => ({
      ...asking,
      what: 'a readback heard to the end',
      reach: async (h: ConversationHarness): Promise<void> => {
        await readbackSent(h);
        await heardToTheEnd(h);
      },
      unread: DRAFT_READING,
      read: DRAFT_ARMED,
    })),
    ...ASKINGS.map((asking) => ({
      ...asking,
      what: 'an offer to withdraw heard to the end',
      reach: async (h: ConversationHarness): Promise<void> => {
        await offerSent(h);
        await heardToTheEnd(h);
      },
      unread: OFFER_READING,
      read: OFFER_ARMED,
    })),
  ])(
    '[T06][F03] $what: $asking gets the words for a request being read, and once the gate can be read again, the words for the state it is in',
    async ({ reach, resolution, words, unread, read }) => {
      const c = await callWithGateUnreadableAsSent();
      await reach(c.h);
      c.reads.failAsSent = true;
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect
        .soft(await say(c, resolution, words), 'with the gate unreadable as the line is sent')
        .toEqual([unread]);
      c.reads.failAsSent = false;
      expect(await say(c, resolution, words), 'with the gate readable again').toEqual([read]);
    },
  );

  it.each(ASKINGS)(
    '[T06][F03] a readback heard to the end; the line waits behind the line for a 1 that did not count, 2 cancels the request, and the gate cannot be read as the line is sent: $asking is the help of the linked call',
    async (asking) => {
      const c = await callWithGateUnreadableAsSent();
      await readbackSent(c.h);
      await heardToTheEnd(c.h);
      await heldOneQueued(c);
      expect(await ask(c, asking), 'what was sent by the time the line was queued').toEqual([]);
      c.h.press('2');
      c.reads.failAsSent = true;
      await c.h.settle(coalesceMs(c.h));
      c.reads.failAsSent = false;
      expect(c.h.fresh(), 'what the caller heard').toEqual([LINKED_HELP, CANCELLED]);
    },
  );
});

describe('[F03] the gate cannot be read as the line is sent', () => {
  it.each([
    { ...SPOKEN_HELP, tag: '[F03]', expected: (): string => LINKED_HELP },
    {
      ...SPOKEN_REPEAT,
      tag: '[T12][F03]',
      expected: (h: ConversationHarness): string => queryAnswer(h.fakes.query.view(), TOTAL_ASKED),
    },
  ])(
    '$tag nothing waits for a key and the gate cannot be read as the line is sent: $asking is answered as ever',
    async ({ resolution, words, expected }) => {
      const c = await callWithGateUnreadableAsSent();
      expect(await say(c, TOTAL, 'What is the total?'), 'the answer').toEqual([
        queryAnswer(c.h.fakes.query.view(), TOTAL_ASKED),
      ]);
      c.reads.failAsSent = true;
      const heard = await say(c, resolution, words);
      c.reads.failAsSent = false;
      expect(heard, 'what the caller heard for the words').toEqual([expected(c.h)]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A gate that cannot be read as the caller's words are routed
 * ------------------------------------------------------------------------------------------ */

/**
 * How the conversation can read the gate: at every read; at none; or only while a line it queued
 * is being sent, so that it cannot read the gate as the caller's words are routed but can read it
 * again by the time the line for them is sent.
 */
type GateReading = 'readable' | 'unreadable' | 'readableOnlyAsSent';

/** How the conversation can read the gate now. The test changes it as the call goes on. */
interface GateAccess {
  reading: GateReading;
}

/**
 * The conversation over a view of the session whose gate it can read only as `access.reading`
 * says. A line is being sent while the speech queue renders it. The gate itself, the speech queue
 * and everything else are the call's own.
 */
function gateReadAs(flow: CallFlow, access: GateAccess): CallFlow {
  let wrapped: FlowSession | null = null;
  let sending = 0;
  const readable = (): boolean =>
    access.reading === 'readable' || (access.reading === 'readableOnlyAsSent' && sending > 0);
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
        if (!readable()) throw new Error('The gate cannot be read.');
        return session.gate.pending();
      },
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn) => {
        session.gate.understood(turn);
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

interface GateAccessCall extends Call {
  readonly access: GateAccess;
}

async function callWithGateAccess(): Promise<GateAccessCall> {
  const access: GateAccess = { reading: 'readable' };
  const resolver = testResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateReadAs(createConversationFlow(deps, { ...conversationParts(deps), resolver }), access),
  });
  return { h, resolver, access };
}

/**
 * The caller asks for help or a repeat in speech, and the gate can be read only as `reading` says
 * from the moment the words arrive until the call has done what it does for them at once: the line
 * for them has been sent by then, unless it waits behind another line. Every read works again from
 * then on. What was said for the words.
 */
async function askWithGate(
  c: GateAccessCall,
  asking: Asking,
  reading: GateReading,
): Promise<string[]> {
  c.access.reading = reading;
  const heard = await ask(c, asking);
  c.access.reading = 'readable';
  return heard;
}

/** A state a request waits for its key in, in a call whose gate the test can make unreadable. */
interface StateWithGate {
  /** As the test names say it. */
  readonly name: string;
  readonly subject: Subject;
  /** Brings the call to the state; the words of the request's reading. */
  readonly reach: (h: ConversationHarness) => Promise<string>;
  /** What help and a spoken repeat say there, with the gate as the tests of the state make it. */
  readonly words: string;
  /** The keys the words name. */
  readonly keys: readonly NamedKey[];
}

/**
 * A request heard to the end, whose gate cannot be read from the moment the caller's words arrive
 * until the line for them has been sent: the line has the words for a request being read.
 */
const HEARD_GATE_UNREADABLE: readonly StateWithGate[] = [
  {
    name: DRAFT_HEARD.name,
    subject: 'draft',
    reach: async (h) => {
      const reading = await readbackSent(h);
      await heardToTheEnd(h);
      return reading;
    },
    words: DRAFT_READING,
    keys: ['2', '*'],
  },
  {
    name: OFFER_HEARD.name,
    subject: 'withdrawal',
    reach: async (h) => {
      const reading = await offerSent(h);
      await heardToTheEnd(h);
      return reading;
    },
    words: OFFER_READING,
    keys: ['2', '*'],
  },
];

/**
 * A request whose replays stopped, whose gate cannot be read as the caller's words are routed but
 * can be read again as the line for them is sent: the line has the words for that state. They name
 * no 1, so they do not depend on whether the turn of the words was reported to the gate.
 */
const STOPPED_GATE_READABLE_AS_SENT: readonly StateWithGate[] = [
  {
    name: DRAFT_STOPPED_STATE.name,
    subject: 'draft',
    reach: async (h) => {
      const reading = await readbackSent(h);
      await stopReplays(h);
      return reading;
    },
    words: DRAFT_STOPPED,
    keys: ['2', '7', '*', '#'],
  },
  {
    name: OFFER_STOPPED_STATE.name,
    subject: 'withdrawal',
    reach: async (h) => {
      const reading = await offerSent(h);
      await stopReplays(h);
      return reading;
    },
    words: OFFER_STOPPED,
    keys: ['2', '7', '*', '#'],
  },
];

/** The two ways the gate cannot be read as the words are routed, as the test names say them. */
const UNREADABLE_AS_ROUTED: readonly { readonly reading: GateReading; readonly how: string }[] = [
  {
    reading: 'unreadable',
    how: 'the gate cannot be read as the words are routed or as the line is sent',
  },
  {
    reading: 'readableOnlyAsSent',
    how: 'the gate cannot be read as the words are routed, but can be read as the line is sent',
  },
];

describe('[T06][F03] the gate cannot be read from the moment the words arrive until the line for them has been sent', () => {
  for (const state of HEARD_GATE_UNREADABLE) {
    for (const asking of ASKINGS) {
      it(`[T06][F03] ${state.name}: ${asking.asking} gets exactly the words for a request being read, nothing else is said for the words, and nothing is sent or withdrawn`, async () => {
        const c = await callWithGateAccess();
        await state.reach(c.h);
        const steps = requestSteps(c.h);
        const statusesBefore = statuses(c.h);

        // Soft, so that the rest is checked as well: a wrong line still fails the test.
        expect
          .soft(await askWithGate(c, asking, 'unreadable'), 'what the caller heard for the words')
          .toEqual([state.words]);
        await c.h.settle(AFTER_MS);
        expect(c.h.fresh(), 'what the call said by itself after the line').toEqual([]);
        expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual(steps);
        expect(statuses(c.h), 'the requests').toEqual(statusesBefore);
      });
    }
  }

  for (const state of HEARD_GATE_UNREADABLE) {
    for (const asking of ASKINGS) {
      for (const key of state.keys) {
        it(`[T06][F03] ${state.name}, then ${asking.asking} with the gate unreadable until the line has been sent: ${KEY_NAMES[key]}, pressed next, ${WHAT_IT_DOES[state.subject][key]}`, async () => {
          const c = await callWithGateAccess();
          const reading = await state.reach(c.h);
          // Soft, so that the key is checked as well: a wrong line still fails the test.
          expect
            .soft(await askWithGate(c, asking, 'unreadable'), 'what the caller heard for the words')
            .toEqual([state.words]);
          await expectKeyActs({ ...c, reading }, state.subject, key);
        });
      }
    }
  }
});

describe('[T06][F03] the gate cannot be read as the words are routed, but can be read again by the time the line is sent', () => {
  for (const state of STOPPED_GATE_READABLE_AS_SENT) {
    for (const asking of ASKINGS) {
      it(`[T06][F03] ${state.name}: ${asking.asking} gets exactly the words for that state, nothing else is said for the words, and nothing is sent or withdrawn`, async () => {
        const c = await callWithGateAccess();
        await state.reach(c.h);
        const steps = requestSteps(c.h);
        const statusesBefore = statuses(c.h);

        // Soft, so that the rest is checked as well: a wrong line still fails the test.
        expect
          .soft(
            await askWithGate(c, asking, 'readableOnlyAsSent'),
            'what the caller heard for the words',
          )
          .toEqual([state.words]);
        await c.h.settle(AFTER_MS);
        expect(c.h.fresh(), 'what the call said by itself after the line').toEqual([]);
        expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual(steps);
        expect(statuses(c.h), 'the requests').toEqual(statusesBefore);
      });
    }
  }

  for (const asking of ASKINGS) {
    it(`[T06][F03] a readback whose replays stopped; the line waits behind the line for a 1 that did not count, and 2 cancels the request after the words are routed and before the line is sent: ${asking.asking} names no key of that request and is the help of the linked call`, async () => {
      const c = await callWithGateAccess();
      await readbackSent(c.h);
      await stopReplays(c.h);
      c.h.fresh();
      c.h.press('1');
      await c.h.settle();
      expect(c.h.fresh(), 'what was sent by now').toEqual([]);
      expect(
        await askWithGate(c, asking, 'readableOnlyAsSent'),
        'what was sent by the time the line was queued',
      ).toEqual([]);
      c.h.press('2');
      expect(c.h.callSession.gate.pending(), 'a confirmation pending after 2').toBeNull();

      await c.h.settle(coalesceMs(c.h));
      // Soft, so that the rest is checked as well: a wrong line still fails the test.
      expect.soft(c.h.fresh(), 'what the caller heard').toEqual([LINKED_HELP, CANCELLED]);
      expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual([]);
    });
  }

  for (const state of STOPPED_GATE_READABLE_AS_SENT) {
    for (const asking of ASKINGS) {
      for (const key of state.keys) {
        it(`[T06][F03] ${state.name}, then ${asking.asking} with the gate unreadable as the words are routed: ${KEY_NAMES[key]}, pressed next, ${WHAT_IT_DOES[state.subject][key]}`, async () => {
          const c = await callWithGateAccess();
          const reading = await state.reach(c.h);
          // Soft, so that the key is checked as well: a wrong line still fails the test.
          expect
            .soft(
              await askWithGate(c, asking, 'readableOnlyAsSent'),
              'what the caller heard for the words',
            )
            .toEqual([state.words]);
          await expectKeyActs({ ...c, reading }, state.subject, key);
        });
      }
    }
  }
});

describe('[F03] nothing waits for a key as far as the call knows, and the gate cannot be read as the words are routed', () => {
  for (const { reading, how } of UNREADABLE_AS_ROUTED) {
    it(`[F03] ${how}: spoken help says the keys of the linked call`, async () => {
      const c = await callWithGateAccess();
      expect(
        await askWithGate(c, SPOKEN_HELP, reading),
        'what the caller heard for the words',
      ).toEqual([LINKED_HELP]);
    });

    it(`[T12][F03] ${how}: a spoken repeat after an answer says that answer again`, async () => {
      const c = await callWithGateAccess();
      const total = await say(c, TOTAL, 'What is the total?');
      expect(total, 'the answer').toEqual([queryAnswer(c.h.fakes.query.view(), TOTAL_ASKED)]);
      expect(
        await askWithGate(c, SPOKEN_REPEAT, reading),
        'what the caller heard for the words',
      ).toEqual(total);
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * A turn the gate could not be read for, while a request heard to the end waits
 * ------------------------------------------------------------------------------------------ */

/**
 * Help and a spoken repeat while a request heard to the end waits, in a turn that was not reported
 * to the gate as worked out, when a 1 would not count: 2, 7 and star.
 */
const DRAFT_ARMED_WITHOUT_ONE =
  'Press 2 to cancel it, 7 to hear the request again, or star to pause speech.';
const OFFER_ARMED_WITHOUT_ONE =
  'Press 2 to keep it, 7 to hear the offer again, or star to pause speech.';

/** The line for a 1 that did not count because the caller had just spoken, with what still waits. */
const DRAFT_HELD =
  'That 1 did not count, because you had just spoken. Nothing was sent. Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const OFFER_HELD =
  'That 1 did not count, because you had just spoken. Nothing was sent. The offer to withdraw your request for instant coffee is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';

/** A request heard to the end, in a call whose gate the test can make unreadable. */
interface HeardWithGate {
  /** As the test names say it. */
  readonly name: string;
  readonly subject: Subject;
  /** Brings the call to the state; the words of the request's reading. */
  readonly reach: (h: ConversationHarness) => Promise<string>;
  /** Help and a spoken repeat in a turn that was not reported. */
  readonly withoutOne: string;
  /** The keys those words name. */
  readonly keys: readonly NamedKey[];
  /** What the first 1 after such a turn gets. */
  readonly held: string;
  /** What a 1 that counts does, as the test names say it. */
  readonly does: string;
  /** The step through the request facade that a 1 that counts makes. */
  readonly step: string;
  /** The status of the request once a 1 that counts has acted on it. */
  readonly after: string;
}

const HEARD_IN_UNREPORTED_TURN: readonly HeardWithGate[] = [
  {
    name: DRAFT_HEARD.name,
    subject: 'draft',
    reach: async (h) => {
      const reading = await readbackSent(h);
      await heardToTheEnd(h);
      return reading;
    },
    withoutOne: DRAFT_ARMED_WITHOUT_ONE,
    keys: ['2', '7', '*'],
    held: DRAFT_HELD,
    does: 'sends',
    step: 'facade request.submit',
    after: 'QUEUED',
  },
  {
    name: OFFER_HEARD.name,
    subject: 'withdrawal',
    reach: async (h) => {
      const reading = await offerSent(h);
      await heardToTheEnd(h);
      return reading;
    },
    withoutOne: OFFER_ARMED_WITHOUT_ONE,
    keys: ['2', '7', '*'],
    held: OFFER_HELD,
    does: 'withdraws',
    step: 'facade request.withdraw',
    after: 'WITHDRAWN',
  },
];

/** The caller presses a key; what the caller heard until the call was quiet again. */
async function pressedAndHeard(h: ConversationHarness, key: string): Promise<string[]> {
  h.fresh();
  h.press(key);
  await h.settle(AFTER_MS);
  return h.fresh();
}

describe('[T06][F03] a request heard to the end, and the gate cannot be read as the words are routed but can be read as the line is sent: the turn is not reported, and the line names no 1', () => {
  for (const state of HEARD_IN_UNREPORTED_TURN) {
    for (const asking of ASKINGS) {
      it(`[T06][F03] ${state.name}: ${asking.asking} gets exactly the words for a request heard to the end without 1, nothing else is said for the words, and nothing is sent or withdrawn`, async () => {
        const c = await callWithGateAccess();
        await state.reach(c.h);
        const steps = requestSteps(c.h);
        const statusesBefore = statuses(c.h);

        // Soft, so that the rest is checked as well: a wrong line still fails the test.
        expect
          .soft(
            await askWithGate(c, asking, 'readableOnlyAsSent'),
            'what the caller heard for the words',
          )
          .toEqual([state.withoutOne]);
        expect(pendingOf(c.h).state, 'the request still waits, armed').toBe('armed');
        await c.h.settle(AFTER_MS);
        expect(c.h.fresh(), 'what the call said by itself after the line').toEqual([]);
        expect(requestSteps(c.h), 'requests sent or withdrawn').toEqual(steps);
        expect(statuses(c.h), 'the requests').toEqual(statusesBefore);
      });
    }
  }

  for (const state of HEARD_IN_UNREPORTED_TURN) {
    for (const asking of ASKINGS) {
      it(`[T06][F03] ${state.name}, then ${asking.asking} with the gate unreadable as the words are routed: the turn is not reported, the first 1 ${state.does} nothing and gets the line for a held 1, which names what still waits, and the next fresh 1 ${state.does} it once`, async () => {
        const c = await callWithGateAccess();
        await state.reach(c.h);
        // Soft, so that the rest is checked as well: a wrong line still fails the test.
        expect
          .soft(
            await askWithGate(c, asking, 'readableOnlyAsSent'),
            'what the caller heard for the words',
          )
          .toEqual([state.withoutOne]);
        expect(workedOut(c.h), 'the turn was reported as worked out').toBe(false);

        const steps = requestSteps(c.h);
        const statusesBefore = statuses(c.h);
        expect(await pressedAndHeard(c.h, '1'), 'what the first 1 led to').toEqual([state.held]);
        expect(requestSteps(c.h), 'sent or withdrawn by the first 1').toEqual(steps);
        expect(statuses(c.h), 'the requests after the first 1').toEqual(statusesBefore);
        expect(pendingOf(c.h).state, 'the request still waits, armed').toBe('armed');

        await pressedAndHeard(c.h, '1');
        expect(
          requestSteps(c.h).slice(steps.length),
          'sent or withdrawn by the next fresh 1',
        ).toEqual([state.step]);
        expect(statuses(c.h), 'the requests after the next fresh 1').toEqual([state.after]);
        expect(
          c.h.callSession.gate.pending(),
          'a confirmation pending after the next fresh 1',
        ).toBeNull();
      });
    }
  }

  for (const state of HEARD_IN_UNREPORTED_TURN) {
    for (const asking of ASKINGS) {
      for (const key of state.keys) {
        it(`[T06][F03] ${state.name}, then ${asking.asking} with the gate unreadable as the words are routed: ${KEY_NAMES[key]}, pressed next, ${WHAT_IT_DOES[state.subject][key]}`, async () => {
          const c = await callWithGateAccess();
          const reading = await state.reach(c.h);
          // Soft, so that the key is checked as well: a wrong line still fails the test.
          expect
            .soft(
              await askWithGate(c, asking, 'readableOnlyAsSent'),
              'what the caller heard for the words',
            )
            .toEqual([state.withoutOne]);
          await expectKeyActs({ ...c, reading }, state.subject, key);
        });
      }
    }
  }
});

/* ------------------------------------------------------------------------------------------ *
 * With nothing waiting for a key
 * ------------------------------------------------------------------------------------------ */

describe('[F03] with nothing waiting for a key, help and a spoken repeat are as before', () => {
  it('[F03] spoken help says the keys of the linked call, through the help dialog', async () => {
    const c = await staffed();
    c.h.freshCalls();
    expect(await ask(c, SPOKEN_HELP), 'what the caller heard for the words').toEqual([LINKED_HELP]);
    expect(c.h.freshCalls(), 'the dialog modules the words reached').toEqual([
      'resolver.resolve',
      'help.help',
    ]);
    expect(workedOut(c.h), 'the turn was reported as worked out').toBe(true);
  });

  it('[T12][F03] help by key says the keys of the linked call, through the help dialog', async () => {
    const c = await staffed();
    c.h.press('0');
    await c.h.settle();
    expect(c.h.fresh(), 'what 0 says').toEqual([LINKED_HELP]);
    expect(c.h.freshCalls(), 'the dialog modules 0 reached').toEqual(['help.help']);
  });

  it('[T12][F03] help by key while speech is paused says that star resumes speech', async () => {
    const c = await staffed();
    c.h.press('*');
    await c.h.settle();
    expect(c.h.fresh(), 'what star says').toEqual([SPEECH_PAUSED]);
    c.h.press('0');
    await c.h.settle();
    expect(c.h.fresh(), 'what 0 says').toEqual([
      LINKED_HELP.replace('star to pause speech', 'star to resume speech'),
    ]);
  });

  it('[T12][F03] a spoken repeat after an answer says that answer again, through the help dialog, as 7 does', async () => {
    const c = await staffed();
    const total = await say(c, TOTAL, 'What is the total?');
    expect(total, 'the answer').toEqual([queryAnswer(c.h.fakes.query.view(), TOTAL_ASKED)]);
    c.h.freshCalls();
    expect(await ask(c, SPOKEN_REPEAT), 'what the caller heard for the words').toEqual(total);
    expect(c.h.freshCalls(), 'the dialog modules the words reached').toEqual([
      'resolver.resolve',
      'help.repeat',
    ]);
    c.h.press('7');
    await c.h.settle();
    expect(c.h.fresh(), 'what 7 says').toEqual(total);
  });
});

describe('[T06][F03] with nothing waiting for a key, help and a spoken repeat are as before', () => {
  it('[T06][F03] once a request was cancelled, spoken help says the keys of the linked call and a spoken repeat says the last answer again', async () => {
    const c = await staffed();
    await readbackSent(c.h);
    await heardToTheEnd(c.h);
    c.h.fresh();
    c.h.press('2');
    await c.h.settle();
    expect(c.h.fresh(), 'what 2 led to').toEqual([CANCELLED]);
    expect(await ask(c, SPOKEN_HELP), 'what the caller heard for spoken help').toEqual([
      LINKED_HELP,
    ]);
    const total = await say(c, TOTAL, 'What is the total?');
    expect(await ask(c, SPOKEN_REPEAT), 'what the caller heard for a spoken repeat').toEqual(total);
  });
});
