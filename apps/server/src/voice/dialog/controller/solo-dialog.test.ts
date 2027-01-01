import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { SOLO_SIGNALS } from '../../../services/facade.js';
import type { FlowSession, SpeechPriority } from '../../session/index.js';
import {
  CHECKOUT_COMPLETED,
  RECEIPT_OUTSTANDING,
  laneEndedWords,
} from '../../templates/outcomes/index.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { DTMF_KEYS } from '../../twilio/types.js';
import { MENU_LEFT } from '../guided/index.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import type { OutcomeAnnouncement, OutcomeLine, OutcomeWords } from '../outcomes/types.js';
import type { SoloCall, SoloDialog } from '../solo/index.js';
import type { DialogDeps } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { createConversationFlow, type ConversationParts } from './index.js';
import {
  COFFEE,
  answerArrives,
  coalesceMs,
  hearToTheEnd,
  itemLineOf,
  offerWithdrawal,
  sendRemoval,
  stopReplays,
  wordsResolver,
} from './key-lines-support.js';
import { TOTAL_QUESTION } from './key-sentence-support.js';
import { BY_SEVEN, REPEATS, type Call } from './menu-repeat-support.js';
import {
  conversationHarness,
  partsWithoutReading,
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import {
  APPROVED_WAITING,
  NOTHING_WAITING,
  REVIEW_TOTAL_WAITS,
  SOLO_NOT_STARTED,
  SOLO_STARTED,
} from './words.js';

/*
 * What the conversation tells the solo dialog of a call (docs/FEATURES.md, F06, "Solo mode"; the
 * contract is `solo/index.ts`): that the solo demo started, each announcement once the call's own
 * lines for it are queued, each thing the caller did, and the end, after which it is told nothing
 * and its words are not said; how it queues the words that the dialog gives, and ends the call by
 * them; what 7 and a repeat asked for in speech say after those words; the time by which the lines
 * said have been spoken; the review total said again for 8 on a checkout already marked ready; and
 * that a staffed call, and a call still at the welcome, tell it nothing.
 *
 * The dialog of these tests is a stand-in that writes down every call into it, and can say words of
 * its own or throw; or one that does nothing (`SILENT`). What the call's own solo dialog does is
 * tested in its folder. The calls are those of the conversation tests: the sample basket (two
 * packets of instant coffee; rice, bread and tea, one each), the fake facades, and a real call
 * session. They read nothing of the bill by themselves, so that what the call says is its own lines
 * and those of the solo dialog.
 *
 * Shown elsewhere, with no second test here: 1 at the welcome starts the demo through the session
 * facade, once ("1 starts the solo demo through the session facade", welcome.test.ts), a call that
 * is linked already cannot start one ("a solo demo that does not start says so", welcome.test.ts),
 * and 8 and 9 on a staffed call reach no facade and say nothing ("8 and 9 on a staffed call are
 * ignored silently", keys.test.ts).
 */

const MARK = 'A line of the solo dialog.';
const CLOSING = 'The closing words of the solo dialog.';

const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
/** The review total is the call's own line: it says what to say, also after 8 and when 7 repeats it. */
const READY_1140 = `Your basket is marked ready for checkout. ${TOTAL_1140} Say repeat to hear it again.`;
const SENDING = 'Sending your request.';
const RECEIVED = 'The simulated cashier received your request and is checking it.';
const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';

/* ------------------------------------------------------------------------------------------ *
 * The stand-in
 * ------------------------------------------------------------------------------------------ */

interface Recorder {
  readonly dialog: SoloDialog;
  /** Every call into the dialog, oldest first: `heard` with the kind of its announcement. */
  readonly calls: readonly string[];
  /** The calls since the previous `fresh`. */
  fresh(): string[];
  /** What `heard` was handed, oldest first. */
  readonly announcements: readonly OutcomeAnnouncement[];
  /** What `started` was handed. */
  call(): SoloCall;
}

/** A dialog that writes down each call into it, then does what the test gives for that method. */
function recorder(does: Partial<SoloDialog> = {}): Recorder {
  const calls: string[] = [];
  const announcements: OutcomeAnnouncement[] = [];
  let given: SoloCall | null = null;
  let seen = 0;
  return {
    dialog: {
      started(call) {
        calls.push('started');
        given = call;
        does.started?.(call);
      },
      heard(announcement) {
        calls.push(`heard ${announcement.kind}`);
        announcements.push(announcement);
        does.heard?.(announcement);
      },
      input() {
        calls.push('input');
        does.input?.();
      },
      stop() {
        calls.push('stop');
        does.stop?.();
      },
      // Not written down: these tests are not about the quiet after the review total.
      reviewTotalSaid: (): void => undefined,
    },
    calls,
    fresh() {
      const recent = calls.slice(seen);
      seen = calls.length;
      return recent;
    },
    announcements,
    call() {
      if (given === null) throw new Error('expected the solo dialog started');
      return given;
    },
  };
}

/** A dialog that does nothing. */
const SILENT: SoloDialog = Object.freeze({
  started: (): void => undefined,
  heard: (): void => undefined,
  reviewTotalSaid: (): void => undefined,
  input: (): void => undefined,
  stop: (): void => undefined,
});

type Change = (real: ConversationParts, deps: DialogDeps) => Partial<ConversationParts>;

/** The harness's options for a conversation with this solo dialog. */
function withSolo(
  solo: SoloDialog,
  change: Change = () => ({}),
): Pick<ConversationHarnessOptions, 'flow'> {
  return {
    flow: (deps) => {
      const real = partsWithoutReading(deps);
      return createConversationFlow(deps, { ...real, ...change(real, deps), solo });
    },
  };
}

interface Recorded {
  readonly h: ConversationHarness;
  readonly solo: Recorder;
}

/** The linked call of a solo demo, its first line said and its start told. */
async function recordedCall(
  does: Partial<SoloDialog> = {},
  change?: Change,
  options: Pick<ConversationHarnessOptions, 'track'> = {},
): Promise<Recorded> {
  const solo = recorder(does);
  const h = await soloCall({ ...options, ...withSolo(solo.dialog, change) });
  expect(solo.fresh(), 'what the start of the demo tells').toEqual(['started']);
  return { h, solo };
}

/* ------------------------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------------------------ */

const line = (priority: SpeechPriority, words: string): OutcomeLine => ({
  priority,
  render: () => words,
});

const stay = (...lines: OutcomeLine[]): OutcomeWords => ({ lines, then: 'stay' });
const end = (...lines: OutcomeLine[]): OutcomeWords => ({ lines, then: 'end' });

/** Words whose lines are not the list the contract asks for. */
const unreadable = (lines: unknown, then: OutcomeWords['then']): OutcomeWords =>
  ({ lines, then }) as OutcomeWords;

function announce(h: ConversationHarness, announcement: OutcomeAnnouncement): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
}

function openRequest(h: ConversationHarness): Request {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected a request open');
  return open;
}

/** The simulated cashier approves the open request, which alone is not said. */
function approve(h: ConversationHarness): Request {
  const request = openRequest(h);
  const now = h.scheduler.now();
  return h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  });
}

/** The register takes the coffee off the bill, and the approved request is verified on that write. */
function verify(h: ConversationHarness): void {
  const request = openRequest(h);
  const removed = h.fakes.register.setQuantity(COFFEE, 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
  });
}

/** Everything sent so far was heard to the end. */
function heardAll(h: ConversationHarness): void {
  for (const sent of h.tracker.sent()) h.tracker.finish(sent.id);
}

/** A solo call with the removal of instant coffee sent, its lines and calls forgotten. */
async function callWithRequest(does: Partial<SoloDialog> = {}): Promise<Recorded> {
  const c = await recordedCall(does);
  await sendRemovalOfFirstItem(c.h);
  heardAll(c.h);
  c.h.fresh();
  c.solo.fresh();
  return c;
}

/** How the conversation logged the solo dialog's failures. */
function soloFailures(h: ConversationHarness): Record<string, unknown>[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed' && record.step === 'solo');
}

function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** Fails unless the call was ended once, and the end is the last message sent. */
function endedOnce(h: ConversationHarness): void {
  expect(
    h.types().filter((type) => type === 'end'),
    'the end of the call',
  ).toHaveLength(1);
  expect(h.types().at(-1), 'the last message').toBe('end');
}

function totalNow(h: ConversationHarness): string {
  return queryAnswer(h.fakes.query.view(), { field: 'total' });
}

/* ------------------------------------------------------------------------------------------ *
 * The start, and the calls that tell nothing
 * ------------------------------------------------------------------------------------------ */

describe('[F06] the start of a solo demo, as the solo dialog is told it', () => {
  it('[F06] 1 at the welcome: started once, after the solo start line is queued, with the view of the session that the other dialogs are handed; words it says at once follow that line', async () => {
    let handed: FlowSession | null = null;
    let queuedBefore: readonly string[] = [];
    const solo = recorder({
      started: ({ say }) => {
        queuedBefore = h.queued.map(({ priority }) => priority);
        say(stay(line('answer', MARK)));
      },
    });
    const h = conversationHarness(
      withSolo(solo.dialog, (real) => ({
        alerts: {
          ...real.alerts,
          start: (session) => {
            handed = session;
            real.alerts.start(session);
          },
        },
      })),
    );
    await h.settle();
    expect(solo.calls, 'before a mode is chosen').toEqual([]);
    h.press('1');
    await h.settle();
    expect(solo.calls).toEqual(['started']);
    expect(queuedBefore, 'queued as the dialog is told: the welcome, the first line').toEqual([
      'answer',
      'answer',
    ]);
    expect(h.said()).toEqual([welcome(), SOLO_STARTED, MARK]);
    expect(handed).not.toBeNull();
    expect(solo.call().session === handed, 'the view every dialog is handed').toBe(true);

    // A second 1 is a key of the demo, and starts nothing.
    h.press('1');
    await h.settle(5_000);
    expect(solo.calls).toEqual(['started', 'input']);
  });

  it('[F06] a call whose facades already hold its own demo goes on with it: started once', async () => {
    const solo = recorder();
    const h = conversationHarness({ start: 'solo', ...withSolo(solo.dialog) });
    await h.settle();
    h.press('1');
    await h.settle();
    expect(h.said()).toEqual([welcome(), SOLO_STARTED]);
    expect(solo.calls).toEqual(['started']);
  });

  it('[F01][F06] a demo that is unavailable: startSolo is asked once, the call says that the demo could not start and the choices again, and the solo dialog is told nothing to the end of the call', async () => {
    const solo = recorder();
    let asked = 0;
    const h = conversationHarness({
      flow: (deps) => {
        const { session } = deps.facades;
        const facades = {
          ...deps.facades,
          session: {
            ...session,
            startSolo: () => {
              asked += 1;
              return { ok: false, error: 'unavailable' } as const;
            },
          },
        };
        const held = { ...deps, facades };
        return createConversationFlow(held, { ...partsWithoutReading(held), solo: solo.dialog });
      },
    });
    await h.settle();
    h.fresh();
    h.press('1');
    await h.settle();
    expect(asked).toBe(1);
    expect(h.fresh()).toEqual([SOLO_NOT_STARTED, welcomeChoices()]);
    expect(SOLO_NOT_STARTED).toBe('The solo demo could not start on this call.');
    expect(h.inputMode()).toBe('menu');
    h.press('589');
    h.speak('What is my total?');
    await h.settle();
    h.hangUp();
    await h.settle();
    expect(solo.calls).toEqual([]);
  });
});

describe('[F06][T02] a call that is not in a solo demo tells the solo dialog nothing', () => {
  it('[F06][T02] a staffed call linked to its lane: every key, speech, a request sent and followed to its end, Ready, an edit, the end of the lane and the end of the call', async () => {
    const solo = recorder();
    const h = await staffedCall(withSolo(solo.dialog));
    for (const key of DTMF_KEYS) h.press(key);
    await h.settle(60_000);
    h.hangUp();
    expect(solo.calls, 'after every key').toEqual([]);

    const followed = await staffedCall(withSolo(solo.dialog));
    followed.press('89');
    followed.speak('What is my total?');
    await followed.settle(5_000);
    await sendRemovalOfFirstItem(followed);
    const { requestId } = openRequest(followed);
    announce(followed, { kind: 'receiptOutstanding', requestId });
    announce(followed, { kind: 'closeBlocked', requestId, action: 'ready' });
    followed.fakes.requests.update(requestId, { status: 'DELIVERED' });
    approve(followed);
    announce(followed, { kind: 'approvedWaiting', requestId });
    verify(followed);
    announce(followed, { kind: 'basketReady' });
    announce(followed, { kind: 'reviewWithdrawn' });
    await followed.settle(5_000);
    followed.fakes.pairing.endLink('laneReset');
    await followed.settle(5_000);
    endedOnce(followed);
    followed.hangUp();
    await followed.settle();
    expect(solo.calls).toEqual([]);
  });

  it('[F06][T02] a staffed call not linked yet: a code that is refused, a partial code cleared after its idle time, the hash key, speech, and the end of the call', async () => {
    const solo = recorder();
    const h = conversationHarness(withSolo(solo.dialog));
    await h.settle();
    h.press('2');
    await h.settle();
    expect(h.inputMode()).toBe('codeDigits');
    h.press('123456');
    await h.settle();
    h.press('12');
    await h.settle(60_000);
    h.press('#');
    h.speak('What is my total?');
    await h.settle(5_000);
    h.hangUp();
    await h.settle();
    expect(solo.calls).toEqual([]);
  });

  it('[F06][T02] a call still at the welcome: keys, speech, an announcement, the goodbye and the end of the call', async () => {
    const solo = recorder();
    const h = conversationHarness(withSolo(solo.dialog));
    await h.settle();
    h.press('03589*#');
    h.speak('What is my total?');
    announce(h, { kind: 'basketReady' });
    await h.settle(600_000);
    endedOnce(h);
    h.hangUp();
    await h.settle();
    expect(solo.calls).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Announcements
 * ------------------------------------------------------------------------------------------ */

interface Announced {
  readonly name: string;
  readonly kind: OutcomeAnnouncement['kind'];
  /** The call's own lines for it, in order, at `priority`. */
  readonly words: readonly string[];
  readonly priority: SpeechPriority;
  /** Brought about on a solo call with the removal of instant coffee sent. */
  readonly happens: (h: ConversationHarness) => void;
  /** What the call needs first, which is told and said before. */
  readonly first?: (h: ConversationHarness) => void;
}

const ANNOUNCED: readonly Announced[] = [
  {
    name: 'a request received',
    kind: 'requestStatus',
    words: [RECEIVED],
    priority: 'outcome',
    happens: (h) => {
      h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
    },
  },
  {
    name: 'a request approved, which has no line',
    kind: 'requestStatus',
    words: [],
    priority: 'outcome',
    happens: approve,
  },
  {
    name: 'a request verified, held for its write',
    kind: 'requestStatus',
    words: [COFFEE_GONE],
    priority: 'outcome',
    first: approve,
    happens: verify,
  },
  {
    name: 'a receipt still awaited',
    kind: 'receiptOutstanding',
    words: [RECEIPT_OUTSTANDING],
    priority: 'outcome',
    happens: (h) => {
      announce(h, { kind: 'receiptOutstanding', requestId: openRequest(h).requestId });
    },
  },
  {
    name: 'an approval not confirmed yet',
    kind: 'approvedWaiting',
    words: [APPROVED_WAITING],
    priority: 'outcome',
    first: approve,
    happens: (h) => {
      announce(h, { kind: 'approvedWaiting', requestId: openRequest(h).requestId });
    },
  },
  {
    name: 'a refused Ready',
    kind: 'closeBlocked',
    words: [
      'Your basket cannot be marked ready yet, because your request for instant coffee is still open. You can ask for its status.',
    ],
    priority: 'outcome',
    happens: (h) => {
      announce(h, { kind: 'closeBlocked', requestId: openRequest(h).requestId, action: 'ready' });
    },
  },
  {
    name: 'the review total',
    kind: 'basketReady',
    words: [READY_1140],
    priority: 'answer',
    happens: (h) => {
      h.fakes.register.setState('READY');
      announce(h, { kind: 'basketReady' });
    },
  },
  {
    name: 'an earlier review total withdrawn',
    kind: 'reviewWithdrawn',
    words: [
      `Your basket changed after it was marked ready, so the earlier review total no longer stands. ${TOTAL_1140}`,
    ],
    priority: 'outcome',
    happens: (h) => {
      announce(h, { kind: 'reviewWithdrawn' });
    },
  },
];

describe('[F06] the announcements of a solo call, as the solo dialog is told them', () => {
  it.each(ANNOUNCED)(
    '[F06] $name: told once, as it was announced, after the call’s own lines for it are queued, so words the dialog says at the same priority follow them',
    async ({ kind, words, priority, happens, first }) => {
      let marks = false;
      const c = await callWithRequest({
        heard: () => {
          if (marks) c.solo.call().say(stay(line(priority, MARK)));
        },
      });
      const { h, solo } = c;
      first?.(h);
      await h.settle(5_000);
      expect(h.fresh(), 'what is said first').toEqual([]);
      solo.fresh();
      marks = true;
      const heardBefore = solo.announcements.length;
      const queuedBefore = h.queued.length;
      happens(h);
      expect(solo.fresh()).toEqual([`heard ${kind}`]);
      expect(h.queued.slice(queuedBefore), 'its lines, then the dialog’s').toHaveLength(
        words.length + 1,
      );
      await h.settle(5_000);
      expect(h.fresh()).toEqual([...words, MARK]);
      expect(solo.fresh(), 'told again later').toEqual([]);
      const [told] = solo.announcements.slice(heardBefore);
      if (told?.kind === 'requestStatus') {
        expect(told.request).toEqual(h.fakes.request.latest());
      }
    },
  );

  it('[F06] a request sent: its status is told once', async () => {
    const { h, solo } = await recordedCall();
    await sendRemovalOfFirstItem(h);
    expect(solo.calls.filter((call) => call.startsWith('heard'))).toEqual(['heard requestStatus']);
    expect(solo.announcements).toEqual([
      { kind: 'requestStatus', request: h.fakes.request.latest() },
    ]);
  });

  it('[F06] a checkout completed is told once; the call ends with its own words, and an answer the dialog then says is not said after them', async () => {
    const c = await recordedCall({
      heard: () => {
        c.solo.call().say(stay(line('answer', MARK)));
      },
    });
    announce(c.h, { kind: 'checkoutCompleted' });
    await c.h.settle(5_000);
    expect(c.solo.fresh()).toEqual(['heard checkoutCompleted']);
    expect(c.h.fresh()).toEqual([CHECKOUT_COMPLETED]);
    endedOnce(c.h);
  });

  it('[F06] the two announcements about pairing are not told, and change nothing', async () => {
    const { h, solo } = await recordedCall();
    for (const kind of ['pairingLinked', 'pairingNotCompleted'] as const) {
      h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind } });
    }
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    expect(solo.fresh()).toEqual([]);
    h.press('3');
    expect(solo.fresh(), 'the call is still in its demo').toEqual(['input']);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The end
 * ------------------------------------------------------------------------------------------ */

describe('[F06] the end of a solo call, as the solo dialog is told it', () => {
  it('[F06] the call is over: stop, once, and nothing after it', async () => {
    const { h, solo } = await recordedCall();
    h.hangUp();
    await h.settle();
    expect(solo.fresh()).toEqual(['stop']);
    h.flow.ended('socket', h.view());
    await h.settle(60_000);
    expect(solo.fresh(), 'the end reported again').toEqual([]);
  });

  it('[F06] the basket is gone: stop, also with no words about it, and not again as the call ends', async () => {
    const { h, solo } = await recordedCall();
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    expect(solo.fresh()).toEqual(['stop']);
    h.hangUp();
    await h.settle(60_000);
    expect(solo.fresh()).toEqual([]);
  });

  it('[F06][F08] the basket is gone with a request open: after stop, the request’s end, other announcements, a key, a digit entry, a gate key, speech and the end of the call tell nothing', async () => {
    const { h, solo } = await callWithRequest();
    h.speak('What is my total?');
    await h.settle(5_000);
    const [turn] = h.turns;
    if (turn === undefined) throw new Error('expected a turn');
    solo.fresh();
    const { requestId } = openRequest(h);
    announce(h, { kind: 'laneEnded', reason: 'laneReset' });
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    expect(solo.fresh()).toEqual(['stop']);
    h.fakes.requests.update(requestId, { status: 'EXPIRED' });
    announce(h, { kind: 'basketReady' });
    announce(h, { kind: 'laneEnded', reason: 'sessionEnded' });
    // The session takes no key once the call is ending, so these reach the flow itself.
    h.flow.key('3', h.view());
    h.flow.key('8', h.view());
    h.flow.digitsCollected({ mode: 'quantityDigits', digits: '1' }, h.view());
    h.flow.gateKey?.('discarded', null, h.view());
    h.flow.speech(turn, h.view());
    await h.settle(5_000);
    endedOnce(h);
    h.hangUp();
    await h.settle(60_000);
    expect(solo.fresh(), 'after stop').toEqual([]);
  });

  it.each([
    { name: 'stays', words: () => stay(line('safety', MARK), line('outcome', MARK)) },
    { name: 'ends the call', words: () => end(line('answer', CLOSING)) },
    { name: 'cannot be read', words: () => unreadable(null, 'end') },
  ])(
    '[F06] the basket is gone and the call goes on: what the dialog then says, at once and from a timer, and that $name, is not queued, does not end the call, and is no failed step',
    async ({ words }) => {
      const { h, solo } = await recordedCall();
      const { say } = solo.call();
      h.scheduler.schedule(10_000, () => {
        say(words());
      });
      h.fakes.pairing.deliver({ kind: 'link', link: null });
      const queued = h.queued.length;
      say(words());
      await h.settle(60_000);
      expect(h.queued).toHaveLength(queued);
      expect(h.fresh()).toEqual([]);
      expect(h.types()).not.toContain('end');
      expect(failedSteps(h)).toEqual([]);
    },
  );

  describe.each([
    {
      name: 'the basket is gone',
      happens: (h: ConversationHarness) => {
        h.fakes.pairing.deliver({ kind: 'link', link: null });
      },
      own: [],
      ends: false,
    },
    {
      name: 'the lane ends',
      happens: (h: ConversationHarness) => {
        announce(h, { kind: 'laneEnded', reason: 'laneReset' });
      },
      own: [laneEndedWords('laneReset')],
      ends: true,
    },
    {
      name: 'the caller hangs up',
      happens: (h: ConversationHarness) => {
        h.hangUp();
      },
      own: [],
      ends: false,
    },
  ])('[F06][F08] inside stop, when $name', ({ happens, own, ends }) => {
    it.each([
      { name: 'returns', throws: false },
      { name: 'throws', throws: true },
    ])(
      '[F06][F08] words said there, and an end asked there, are not queued and change nothing; a stop that then $name is called once, to the end of the call',
      async ({ throws }) => {
        const c = await recordedCall({
          stop: () => {
            const { say } = c.solo.call();
            say(stay(line('safety', MARK), line('outcome', MARK), line('answer', MARK)));
            say(end(line('outcome', CLOSING)));
            if (throws) broken();
          },
        });
        const { h, solo } = c;
        const before = h.queued.length;
        happens(h);
        expect(h.queued, 'the call’s own lines alone').toHaveLength(before + own.length);
        await h.settle(60_000);
        expect(h.fresh()).toEqual(own);
        if (ends) endedOnce(h);
        else expect(h.types()).not.toContain('end');
        h.hangUp();
        await h.settle(60_000);
        expect(solo.fresh()).toEqual(['stop']);
        failedWithFixedWords(h, throws ? 1 : 0);
      },
    );
  });

  it.each([
    { name: 'its words are said', fails: false },
    { name: 'its words fail', fails: true },
  ])(
    '[F06][F08] the end of the lane, when $name, is not told as an announcement: it stops the dialog, and the call ends',
    async ({ fails }) => {
      const { h, solo } = await recordedCall({}, (_real, deps) => {
        if (!fails) return {};
        const request = {
          ...deps.facades.request,
          open: () => {
            throw new Error('The request cannot be read.');
          },
        };
        const facades = { ...deps.facades, request };
        return { outcomes: createOutcomesDialog({ ...deps, facades }) };
      });
      announce(h, { kind: 'laneEnded', reason: 'laneReset' });
      expect(solo.fresh()).toEqual(['stop']);
      await h.settle(5_000);
      expect(h.fresh()).toEqual(fails ? [] : [laneEndedWords('laneReset')]);
      endedOnce(h);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * What the caller does
 * ------------------------------------------------------------------------------------------ */

describe('[F06] what the caller does in a solo demo is told once', () => {
  it.each([...DTMF_KEYS])(
    '[F06] the key %s in the linked call, whether or not it has an action there',
    async (key) => {
      const { h, solo } = await recordedCall();
      h.press(key);
      expect(solo.calls.filter((call) => call === 'input')).toHaveLength(1);
      await h.settle(5_000);
      expect(solo.calls.filter((call) => call === 'input')).toHaveLength(1);
    },
  );

  it('[F06] a key with no action whose prompt is not due again, so that nothing is said for it', async () => {
    const { h, solo } = await recordedCall();
    h.press('1');
    await h.settle();
    h.fresh();
    solo.fresh();
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(solo.fresh()).toEqual(['input']);
  });

  it('[F06] a key ignored silently: the session hands the call none in a solo demo, so it is handed to the flow itself', async () => {
    const { h, solo } = await recordedCall();
    h.press('#12');
    await h.settle();
    h.fresh();
    solo.fresh();
    h.flow.key('5', h.view());
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(solo.fresh()).toEqual(['input']);
  });

  it('[F06] 8 is told before the review total it brings about', async () => {
    const { h, solo } = await recordedCall();
    h.press('8');
    expect(solo.fresh()).toEqual(['input', 'heard basketReady']);
  });

  it('[F06] a quantity entry: each digit and a star that clears them are told once each, and so is the hash key that completes it, not twice', async () => {
    const { h, solo } = await recordedCall();
    h.press('#11');
    expect(solo.fresh(), 'the keys that lead to the entry').toEqual(['input', 'input', 'input']);
    expect(h.inputMode()).toBe('quantityDigits');
    h.press('12*1');
    expect(solo.fresh(), 'an entry that is not complete').toEqual([
      'input',
      'input',
      'input',
      'input',
    ]);
    h.press('#');
    expect(solo.fresh(), 'the entry complete').toEqual(['input']);
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
  });

  it('[F06] keys the consent gate takes before the readback was heard: 1, 7 and a digit that does nothing, each once, then 2, which cancels', async () => {
    const { h, solo } = await recordedCall();
    h.press('#12');
    await h.settle();
    solo.fresh();
    for (const key of ['1', '7', '5', '2']) {
      h.press(key);
      await h.settle();
      expect(solo.fresh(), key).toEqual(['input']);
    }
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[F06] keys the consent gate takes once the readback was heard: 7, a digit that does nothing, and the 1 that sends, told once the gate has acted on it', async () => {
    let sentAsTold: number | null = null;
    const c = await recordedCall({
      input: () => {
        sentAsTold = c.h.fakes.requests.sent().length;
      },
    });
    const { h, solo } = c;
    h.press('#12');
    await h.armReadback();
    solo.fresh();
    h.press('7');
    expect(solo.fresh(), '7').toEqual(['input']);
    await h.armReadback();
    h.press('5');
    expect(solo.fresh(), '5').toEqual(['input']);
    expect(sentAsTold).toBe(0);
    h.press('1');
    expect(solo.fresh(), '1').toEqual(['heard requestStatus', 'input']);
    expect(sentAsTold).toBe(1);
  });

  it('[F06] a 1 that the gate holds, as the call has not worked out what the caller said: told once, and nothing is sent', async () => {
    const resolver = wordsResolver();
    const { h, solo } = await recordedCall({}, () => ({ resolver }));
    h.press('#12');
    await h.armReadback();
    h.speak('Well, let me think.');
    await h.settle();
    solo.fresh();
    h.press('1');
    expect(solo.fresh()).toEqual(['input']);
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[F06] a key that has the readback read again, as it cannot be told whether it was heard: told once', async () => {
    const { h, solo } = await recordedCall({}, undefined, {
      track: (scripted) => ({ ...scripted, answer: () => 'unknown' }),
    });
    h.press('#12');
    await h.settle();
    solo.fresh();
    h.press('1');
    await h.settle();
    expect(solo.fresh()).toEqual(['input']);
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[F06] 1 and 2 on an offer to withdraw: each told once', async () => {
    for (const key of ['1', '2']) {
      const { h, solo } = await recordedCall();
      await sendRemoval(h);
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      solo.fresh();
      h.press(key);
      await h.settle();
      expect(
        solo.fresh().filter((call) => call === 'input'),
        key,
      ).toHaveLength(1);
      expect(h.fakes.request.latest()?.status, key).toBe(key === '1' ? 'WITHDRAWN' : 'QUEUED');
    }
  });

  it('[F06] a key the gate leaves to the call while a confirmation waits: star, and the hash key once the replays have stopped, each told once', async () => {
    const paused = await recordedCall();
    paused.h.press('#12');
    await paused.h.settle();
    paused.solo.fresh();
    paused.h.press('*');
    await paused.h.settle();
    expect(paused.solo.fresh(), 'star').toEqual(['input']);
    expect(paused.h.callSession.gate.pending()).toBeNull();

    const { h, solo } = await recordedCall();
    h.press('#12');
    await h.settle();
    const [readback] = h.fresh();
    if (readback === undefined) throw new Error('expected the readback');
    await stopReplays(h, () => readback);
    solo.fresh();
    h.press('#');
    await h.settle();
    expect(solo.fresh(), 'the hash key').toEqual(['input']);
    expect(h.inputMode()).toBe('menu');
  });

  it('[F06] a turn of speech: told once as it arrives, and not again as its answer comes; so is speech in the keypad menu', async () => {
    const resolver = wordsResolver();
    const { h, solo } = await recordedCall({}, () => ({ resolver }));
    resolver.next = TOTAL_QUESTION;
    h.speak('What is my total?');
    expect(solo.fresh()).toEqual(['input']);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([TOTAL_1140]);
    expect(solo.fresh(), 'as the answer comes').toEqual([]);

    h.press('#');
    await h.settle();
    solo.fresh();
    h.speak('What is my total?');
    await h.settle(5_000);
    expect(solo.fresh(), 'in the menu').toEqual(['input']);
  });
});

describe('[F06] what the solo dialog is not told as something the caller did', () => {
  it('[F06] a partial entry cleared after its idle time: no entry of a solo demo is, so the report is handed to the flow itself', async () => {
    const { h, solo } = await recordedCall();
    expect('digitsCleared' in h.flow, 'the flow takes the report').toBe(true);
    h.flow.digitsCleared?.(h.view());
    await h.settle();
    expect(solo.fresh()).toEqual([]);
  });

  it('[F06] a change at the register, an announcement, and a readback whose time runs out', async () => {
    const { h, solo } = await recordedCall();
    h.fakes.register.scan('BRD');
    announce(h, { kind: 'basketReady' });
    expect(solo.fresh()).toEqual(['heard basketReady']);
    h.press('#12');
    await h.settle();
    solo.fresh();
    await h.settle(60_000);
    expect(h.callSession.gate.pending(), 'the time of the readback ran out').toBeNull();
    expect(solo.fresh()).toEqual([]);
  });

  it('[F06] keys, a digit entry, the gate’s keys and speech once the call is over', async () => {
    const { h, solo } = await recordedCall();
    h.speak('What is my total?');
    await h.settle(5_000);
    const [turn] = h.turns;
    if (turn === undefined) throw new Error('expected a turn');
    h.hangUp();
    solo.fresh();
    h.press('3');
    h.speak('What is my total?');
    // Also when they reach the flow itself.
    h.flow.key('3', h.view());
    h.flow.digitsCollected({ mode: 'quantityDigits', digits: '1' }, h.view());
    h.flow.gateKey?.('discarded', null, h.view());
    h.flow.speech(turn, h.view());
    announce(h, { kind: 'basketReady' });
    await h.settle(5_000);
    expect(solo.fresh()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The words the dialog gives
 * ------------------------------------------------------------------------------------------ */

describe('[F06] the words of the solo dialog', () => {
  it('[F06] lines are queued in the order given, each at its priority and with its key and what it states, and sent in the order of the queue', async () => {
    const { h, solo } = await recordedCall();
    const before = h.queued.length;
    const states = () => [{ field: 'total' }] as const;
    solo
      .call()
      .say(
        stay(
          line('answer', 'First answer.'),
          { ...line('outcome', 'An outcome.'), coalesceKey: 'one-write' },
          { ...line('answer', 'Second answer.'), states },
          line('alert', 'An alert.'),
        ),
      );
    const queued = h.queued.slice(before);
    expect(queued.map(({ priority }) => priority)).toEqual([
      'answer',
      'outcome',
      'answer',
      'alert',
    ]);
    expect(queued[1]?.coalesceKey).toBe('one-write');
    expect(queued[2]?.states?.()).toEqual([{ field: 'total' }]);
    await h.settle(coalesceMs(h));
    expect(h.fresh()).toEqual(['An outcome.', 'First answer.', 'Second answer.', 'An alert.']);
    expect(h.types()).not.toContain('end');
  });

  it('[F06] said from a timer, a line is worded as it is sent, from the bill then, and 7 says it again from the bill as it is later', async () => {
    const { h, solo } = await recordedCall();
    const { say } = solo.call();
    const total: OutcomeLine = {
      priority: 'answer',
      render: (_keyed, view) => queryAnswer(view(), { field: 'total' }),
    };
    h.scheduler.schedule(10_000, () => {
      say(stay(total));
      // After the line is queued, and before it is sent.
      h.fakes.register.scan('BRD');
    });
    await h.settle(9_999);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([totalNow(h)]);
    expect(totalNow(h)).not.toBe(TOTAL_1140);
    heardAll(h);
    h.fakes.register.setQuantity(COFFEE, 0);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([totalNow(h)]);
  });

  it.each(['linked', 'status'] as const)(
    '[F06] a line for the place "%s" has its sentence that names a key while the call is there, and not once the keypad menu was opened before it is sent, also when the menu was left again',
    async (place) => {
      const keyed: OutcomeLine = {
        priority: 'outcome',
        place,
        render: (key) => (key ? 'A fact. Press 8 for a review total.' : 'A fact.'),
      };
      const { h, solo } = await recordedCall();
      const { say } = solo.call();
      say(stay(keyed));
      await h.settle();
      expect(h.fresh(), 'in its place').toEqual(['A fact. Press 8 for a review total.']);

      say(stay(keyed));
      h.press('#');
      await h.settle();
      expect(h.fresh(), 'in the menu').toEqual(['A fact.', itemLineOf(h, 'opened', COFFEE)]);
      h.press('0');
      await h.settle();
      expect(h.fresh()).toEqual([MENU_LEFT]);

      say(stay(keyed));
      h.press('#0');
      await h.settle();
      expect(h.fresh()[0], 'out of the menu again').toBe('A fact.');
    },
  );

  it('[F06] a line for the place "paused" loses its sentence that names a key once speech is on again before it is sent', async () => {
    const keyed: OutcomeLine = {
      priority: 'outcome',
      place: 'paused',
      render: (key) => (key ? 'A fact. Press star to resume.' : 'A fact.'),
    };
    const { h, solo } = await recordedCall();
    h.press('*');
    await h.settle();
    h.fresh();
    solo.call().say(stay(keyed));
    await h.settle();
    expect(h.fresh()).toEqual(['A fact. Press star to resume.']);
    solo.call().say(stay(keyed));
    h.press('*');
    await h.settle();
    expect(h.fresh()[0]).toBe('A fact.');
  });

  it('[F06] a line said from inside an announcement or an input takes its place once that has been handled: the hash key opens the menu, so a line for the linked call has no sentence that names a key', async () => {
    const keyed: OutcomeLine = {
      priority: 'outcome',
      place: 'linked',
      render: (key) => (key ? 'A fact. Press 8 for a review total.' : 'A fact.'),
    };
    const say = (): void => {
      c.solo.call().say(stay(keyed));
    };
    const c = await recordedCall({ heard: say, input: say });
    announce(c.h, { kind: 'reviewWithdrawn' });
    await c.h.settle();
    expect(c.h.fresh().at(-1)).toBe('A fact. Press 8 for a review total.');
    c.h.press('#');
    await c.h.settle();
    expect(c.h.fresh()[0]).toBe('A fact.');
  });

  it('[F06] words that end the call, from a timer: they are said, then the call ends, and no line queued later is said', async () => {
    const { h, solo } = await recordedCall();
    const { say } = solo.call();
    h.scheduler.schedule(10_000, () => {
      say(end(line('answer', MARK), line('answer', CLOSING)));
      h.press('307');
      say(stay(line('answer', 'A later answer.'), line('alert', 'A later alert.')));
    });
    await h.settle(9_999);
    expect(h.fresh()).toEqual([]);
    expect(h.types()).not.toContain('end');
    await h.settle(1);
    expect(h.fresh()).toEqual([MARK, CLOSING]);
    endedOnce(h);

    // Once the end was sent, nothing more is, whatever its priority.
    say(stay(line('safety', 'A later safety line.'), line('outcome', 'A later outcome.')));
    say(end(line('answer', CLOSING)));
    h.press('3');
    await h.settle(60_000);
    expect(h.fresh()).toEqual([]);
    endedOnce(h);
  });

  it('[F06] an end with no words ends the call', async () => {
    const { h, solo } = await recordedCall();
    solo.call().say(end());
    await h.settle();
    expect(h.fresh()).toEqual([]);
    endedOnce(h);
  });

  it('[F06] words that end the call, given for an announcement, follow the call’s own line for it', async () => {
    const c = await recordedCall({
      heard: () => {
        c.solo.call().say(end(line('answer', CLOSING)));
      },
    });
    c.h.press('8');
    await c.h.settle();
    expect(c.h.fresh()).toEqual([READY_1140, CLOSING]);
    endedOnce(c.h);
  });

  it('[F06] a timer that fires once the call is over: its words are not queued, the call is not ended, and nothing failed', async () => {
    const { h, solo } = await recordedCall();
    const { say } = solo.call();
    h.scheduler.schedule(10_000, () => {
      say(end(line('answer', CLOSING)));
    });
    h.hangUp();
    const queued = h.queued.length;
    await h.settle(10_000);
    expect(h.queued).toHaveLength(queued);
    expect(h.fresh()).toEqual([]);
    expect(h.types()).not.toContain('end');
    expect(failedSteps(h)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A dialog that throws
 * ------------------------------------------------------------------------------------------ */

const FAULT = 'The words of a fault that no log line may hold.';

function broken(): never {
  throw new Error(FAULT);
}

/** Fails unless the dialog's failures were logged, this many, with fixed words and nothing else. */
function failedWithFixedWords(h: ConversationHarness, times: number): void {
  const logged = soloFailures(h);
  expect(logged, 'the failed steps of the solo dialog').toHaveLength(times);
  expect(failedSteps(h), 'no other step failed').toHaveLength(times);
  for (const record of logged) {
    expect(record.msg).toBe('the conversation failed at a step');
    const own = Object.keys(record).filter((key) => !['level', 'time', 'call'].includes(key));
    expect(own.sort()).toEqual(['event', 'msg', 'step']);
  }
  expect(h.capture.textWithoutLoggerNumbers()).not.toContain(FAULT);
}

describe('[F06] a solo dialog that throws', () => {
  it('[F06] at the start: the first line is said, and the demo goes on, told and heard as ever', async () => {
    const { h, solo } = await recordedCall({ started: broken });
    expect(h.said()).toEqual([welcome(), SOLO_STARTED]);
    failedWithFixedWords(h, 1);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
    expect(solo.fresh()).toEqual(['input']);
  });

  it('[F06] at each input: keys, a digit entry and the 1 that sends still act', async () => {
    const { h } = await recordedCall({ input: broken });
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
    h.press('#111#');
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state).toBe('armed');
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()).toMatchObject([{ status: 'QUEUED', proposedQuantity: 1 }]);
    expect(h.fresh().at(-1)).toBe(SENDING);
    // 3, the three keys to the entry, its one digit, the entry, and 1.
    failedWithFixedWords(h, 7);
  });

  it('[F06][T06] at a turn of speech while a readback waits for its key: the turn is worked out and reported to the gate, so the question comes again after the answer, and a 1 sends once that was heard', async () => {
    const resolver = wordsResolver();
    const { h } = await recordedCall({ input: broken }, () => ({ resolver }));
    h.press('#12');
    await h.armReadback();
    h.fresh();
    resolver.next = TOTAL_QUESTION;
    h.speak('What is my total?');
    await answerArrives();
    await h.settle();
    expect(h.fresh()).toEqual([
      TOTAL_1140,
      'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    ]);
    expect(h.understood).toEqual(h.turns.map(({ turn }) => turn));
    expect(h.turns).toHaveLength(1);
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent(), 'before the question was heard again').toHaveLength(0);
    await h.armReadback();
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()).toHaveLength(1);

    // So is a turn the call answers at once.
    h.press('#');
    h.speak('What is my total?');
    await h.settle();
    expect(h.understood).toHaveLength(2);
  });

  it('[F06] at an announcement: the call’s own lines for it are said, and a turn of speech in hand is still reported to the gate', async () => {
    const resolver = wordsResolver();
    const { h } = await recordedCall({ heard: broken }, () => ({ resolver }));
    resolver.next = TOTAL_QUESTION;
    h.speak('What is my total?');
    announce(h, { kind: 'reviewWithdrawn' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([
      `Your basket changed after it was marked ready, so the earlier review total no longer stands. ${TOTAL_1140}`,
      TOTAL_1140,
    ]);
    expect(h.understood).toEqual(h.turns.map(({ turn }) => turn));
    failedWithFixedWords(h, 1);
  });

  it('[F06][F08] at stop: the lane’s end is said and ends the call, alerts stop and the resolver forgets; stop is not called again, and the end of the call still closes the query facade', async () => {
    const stopped: string[] = [];
    const { h, solo } = await recordedCall({ stop: broken }, (real) => ({
      alerts: {
        ...real.alerts,
        stop: () => {
          stopped.push('alerts');
          real.alerts.stop();
        },
      },
      resolver: {
        ...real.resolver,
        reset: () => {
          stopped.push('resolver');
          real.resolver.reset();
        },
      },
    }));
    announce(h, { kind: 'laneEnded', reason: 'laneReset' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([laneEndedWords('laneReset')]);
    endedOnce(h);
    expect(stopped).toEqual(['alerts', 'resolver']);
    h.hangUp();
    await h.settle();
    expect(stopped).toEqual(['alerts', 'resolver', 'alerts', 'resolver']);
    expect(h.fakes.closed).toBe(true);
    expect(h.noticeListeners()).toBe(0);
    expect(solo.fresh()).toEqual(['stop']);
    failedWithFixedWords(h, 1);
  });

  it('[F06] at stop, as the call ends with its basket still there: called once, alerts and the query facade still close', async () => {
    const { h, solo } = await recordedCall({ stop: broken });
    h.hangUp();
    await h.settle();
    expect(solo.fresh()).toEqual(['stop']);
    expect(h.fakes.closed).toBe(true);
    expect(h.noticeListeners()).toBe(0);
    failedWithFixedWords(h, 1);
  });
});

describe('[F06] words of the solo dialog that cannot be read', () => {
  const UNREADABLE: readonly { readonly name: string; readonly words: () => OutcomeWords }[] = [
    { name: 'no words', words: () => null as unknown as OutcomeWords },
    { name: 'no list', words: () => unreadable(null, 'stay') },
    { name: 'no list, then the end', words: () => unreadable({}, 'end') },
    { name: 'an empty entry', words: () => unreadable([null], 'stay') },
    {
      name: 'a list that throws',
      words: () => ({
        get lines(): readonly OutcomeLine[] {
          return broken();
        },
        then: 'stay',
      }),
    },
  ];

  it.each(UNREADABLE)(
    '[F06] $name, said at once, from a timer and from inside an announcement: say does not throw, each is one failed step with fixed words, and the call goes on',
    async ({ words }) => {
      let threw = 0;
      const sayIt = (): void => {
        try {
          c.solo.call().say(words());
        } catch {
          threw += 1;
        }
      };
      const c = await recordedCall({ heard: sayIt });
      const { h } = c;
      sayIt();
      failedWithFixedWords(h, 1);
      h.scheduler.schedule(10_000, sayIt);
      await h.settle(10_000);
      failedWithFixedWords(h, 2);
      h.press('8');
      await h.settle();
      failedWithFixedWords(h, 3);
      expect(h.fresh(), 'the call’s own line for the announcement').toEqual([READY_1140]);
      h.press('3');
      await h.settle();
      expect(h.fresh()).toEqual([TOTAL_1140]);
      expect(h.types()).not.toContain('end');
      expect(threw, 'throws of say').toBe(0);
    },
  );

  it('[F06] a line whose render throws as it is sent, from a timer: it is not said, the line after it is, the failure is logged with fixed words, and the call goes on', async () => {
    const { h, solo } = await recordedCall();
    const { say } = solo.call();
    h.scheduler.schedule(10_000, () => {
      say(stay({ priority: 'answer', render: broken }, line('answer', MARK)));
    });
    await h.settle(10_000);
    expect(h.fresh()).toEqual([MARK]);
    const warned = h.capture.records().filter(({ level }) => Number(level) >= 40);
    expect(warned).toHaveLength(1);
    expect(warned).toMatchObject([
      { event: 'speechRenderFailed', priority: 'answer', msg: 'speech was not rendered' },
    ]);
    expect(h.capture.textWithoutLoggerNumbers()).not.toContain(FAULT);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
    expect(h.types()).not.toContain('end');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * 7, and a repeat asked for in speech, after words of the dialog
 * ------------------------------------------------------------------------------------------ */

const ASK_ANOTHER = "Ask about another item, or say, I'm finished.";

interface RepeatCall extends Call, Recorded {
  readonly h: ConversationHarness;
}

/**
 * A solo call with a resolver the test drives, whose last answer is the total, said for 3, and
 * whose removal of instant coffee is sent: "Sending your request." was said last.
 */
async function callForRepeats(does: Partial<SoloDialog>): Promise<RepeatCall> {
  const resolver = wordsResolver();
  const { h, solo } = await recordedCall(does, () => ({ resolver }));
  h.press('3');
  await h.settle();
  expect(h.fresh()).toEqual([TOTAL_1140]);
  await sendRemovalOfFirstItem(h);
  expect(h.fresh().at(-1)).toBe(SENDING);
  heardAll(h);
  solo.fresh();
  return { h, solo, resolver, mode: 'solo' };
}

describe('[F06][F08] a repeat after words of the solo dialog', () => {
  const asked = REPEATS.flatMap((repeat) =>
    (['answer', 'outcome'] as const).map((priority) => ({ ...repeat, priority })),
  );

  it.each(asked)(
    '[F06][F08] a whole solo call, its request sent, received, reviewed with 9 and verified, and the line after a resolved request said as an $priority: $by gives the request’s status, and gives it again',
    async ({ priority, ...repeat }) => {
      const c = await callForRepeats({
        heard: (announcement) => {
          if (announcement.kind !== 'requestStatus') return;
          if (announcement.request.status !== 'VERIFIED') return;
          c.solo.call().say(stay(line(priority, ASK_ANOTHER)));
        },
      });
      const { h } = c;
      h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
      await h.settle(2_000);
      expect(h.fresh()).toEqual([RECEIVED]);
      h.press('9');
      approve(h);
      verify(h);
      await h.settle(5_000);
      expect(h.fresh()).toEqual([COFFEE_GONE, ASK_ANOTHER]);
      heardAll(h);
      expect(await repeat.ask(c), 'the first repeat').toEqual([COFFEE_GONE]);
      heardAll(h);
      expect(await repeat.ask(c), 'the next').toEqual([COFFEE_GONE]);
    },
  );

  const OF_REQUEST = ['requestStatus', 'receiptOutstanding', 'approvedWaiting'];

  it.each(ANNOUNCED)(
    '[F06][F08] a line said for $name: 7 gives the request’s status when that is its outcome, and else the line again',
    async ({ kind, words, first, happens }) => {
      let marks = false;
      const c = await callForRepeats({
        heard: () => {
          if (marks) c.solo.call().say(stay(line('answer', MARK)));
        },
      });
      const { h } = c;
      first?.(h);
      await h.settle(5_000);
      h.fresh();
      marks = true;
      happens(h);
      marks = false;
      await h.settle(5_000);
      expect([...h.fresh()].sort()).toEqual([...words, MARK].sort());
      heardAll(h);
      const request = h.fakes.request.latest();
      if (request === null) throw new Error('expected a request');
      const status = requestStatusAnswer(request, h.fakes.query.view());
      expect(status).not.toBe('');
      expect(await BY_SEVEN.ask(c)).toEqual([OF_REQUEST.includes(kind) ? status : MARK]);
    },
  );

  it.each(REPEATS)(
    '[F06][F08] $by after a line said once the request was resolved: from the review total, from a timer and from an input, an answer is said again itself',
    async (repeat) => {
      const once = { heard: false, input: false };
      const sayOnce = (from: 'heard' | 'input', words: string): void => {
        if (!once[from]) return;
        once[from] = false;
        c.solo.call().say(stay(line('answer', words)));
      };
      const c = await callForRepeats({
        heard: ({ kind }) => {
          if (kind === 'basketReady') sayOnce('heard', 'Said for the review total.');
          else if (kind === 'requestStatus') c.solo.call().say(stay(line('outcome', ASK_ANOTHER)));
        },
        input: () => {
          sayOnce('input', 'Said for an input.');
        },
      });
      const { h } = c;
      approve(h);
      verify(h);
      await h.settle(5_000);
      expect(h.fresh().at(-1)).toBe(ASK_ANOTHER);
      heardAll(h);

      h.scheduler.schedule(1_000, () => {
        c.solo.call().say(stay(line('answer', 'Said from a timer.')));
      });
      await h.settle(1_000);
      expect(h.fresh()).toEqual(['Said from a timer.']);
      heardAll(h);
      expect(await repeat.ask(c), 'after the timer').toEqual(['Said from a timer.']);

      h.scheduler.schedule(1_000, () => {
        c.solo.call().say(stay(line('outcome', 'No answer, from a timer.')));
      });
      await h.settle(1_000);
      expect(h.fresh()).toEqual(['No answer, from a timer.']);
      heardAll(h);
      expect(await repeat.ask(c), 'a line that is no answer leaves the last answer').toEqual([
        'Said from a timer.',
      ]);

      // The prompt for a key with no action is said for 1, and is not due again for 2.
      h.press('1');
      await h.settle();
      h.fresh();
      heardAll(h);
      once.input = true;
      h.press('2');
      await h.settle();
      expect(h.fresh()).toEqual(['Said for an input.']);
      heardAll(h);
      expect(await repeat.ask(c), 'after the input').toEqual(['Said for an input.']);

      once.heard = true;
      h.press('8');
      await h.settle();
      expect(h.fresh().at(-1)).toBe('Said for the review total.');
      heardAll(h);
      expect(await repeat.ask(c), 'after the review total').toEqual(['Said for the review total.']);
    },
  );

  it('[F06] 7 after a line said as the demo starts says that line again', async () => {
    const { h } = await recordedCall({
      started: ({ say }) => {
        say(stay(line('answer', MARK)));
      },
    });
    heardAll(h);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([MARK]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The time by which the lines said have been spoken
 * ------------------------------------------------------------------------------------------ */

describe('[F06] when the lines said so far have been spoken, as the solo dialog can ask', () => {
  it('[F06] the estimate of each line from its words, one after the other, from no earlier than it was sent; a line waiting does not count, a quiet starts from the clock again, and a line cut off counts whole', async () => {
    let atStart: number | null = null;
    const solo = recorder({
      started: ({ spokenBy }) => {
        atStart = spokenBy();
      },
    });
    const h = await soloCall(withSolo(solo.dialog));
    const { spokenBy, say } = solo.call();
    const began = h.scheduler.now();
    const welcomed = began + estimatedSpeakingMs(welcome());
    expect(atStart, 'the first line waits as the demo starts').toBe(welcomed);
    let by = welcomed + estimatedSpeakingMs(SOLO_STARTED);
    expect(spokenBy(), 'the first line sent').toBe(by);

    await h.settle(2_000);
    expect(spokenBy(), 'as time goes by').toBe(by);
    h.press('3');
    expect(spokenBy(), 'the total waits').toBe(by);
    await h.settle();
    by += estimatedSpeakingMs(TOTAL_1140);
    expect(spokenBy(), 'the total sent while the line before it is spoken').toBe(by);
    h.interrupt();
    await h.settle();
    expect(spokenBy(), 'cut off').toBe(by);

    await h.settle(600_000);
    expect(spokenBy(), 'in the quiet after it').toBe(by);
    h.press('3');
    await h.settle();
    by = h.scheduler.now() + estimatedSpeakingMs(TOTAL_1140);
    expect(spokenBy(), 'after a quiet').toBe(by);

    say(stay(line('answer', MARK), line('outcome', CLOSING)));
    expect(spokenBy(), 'lines of the dialog wait').toBe(by);
    await h.settle();
    by += estimatedSpeakingMs(MARK) + estimatedSpeakingMs(CLOSING);
    expect(spokenBy(), 'lines of the dialog sent').toBe(by);

    say(stay({ priority: 'answer', render: broken }, line('answer', '')));
    await h.settle();
    expect(spokenBy(), 'lines that gave no words').toBe(by);
  });

  it('[F06] the readback of a draft is left out, as it is first read and as 7 has it read again; the lines before it count, and so does the line after it', async () => {
    const { h, solo } = await recordedCall();
    const { spokenBy } = solo.call();
    await h.settle(600_000);
    let by = h.scheduler.now();
    for (const key of ['#', '1']) {
      h.press(key);
      await h.settle();
      const [said, ...more] = h.fresh();
      if (said === undefined) throw new Error('expected a line of the keypad menu');
      expect(more).toEqual([]);
      by += estimatedSpeakingMs(said);
      expect(spokenBy(), 'a line of the keypad menu').toBe(by);
    }
    h.press('2');
    await h.settle();
    const readback = h.fresh();
    expect(readback).toHaveLength(1);
    expect(h.callSession.gate.pending()?.subject.kind, 'the draft waits for its key').toBe('draft');
    expect(spokenBy(), 'the readback read').toBe(by);
    await h.armReadback();
    h.press('7');
    await h.settle();
    expect(h.fresh(), 'read again').toEqual(readback);
    expect(spokenBy(), 'the readback read again').toBe(by);
    await h.armReadback();
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([SENDING]);
    expect(spokenBy(), 'the line after it').toBe(
      Math.max(by, h.scheduler.now()) + estimatedSpeakingMs(SENDING),
    );
  });

  it('[F06] a closing quiet counted from the review total: a timer set as it is announced finds the total and the dialog’s own line not yet spoken, waits on, and ends the call a quiet after both; 8 again starts it afresh', async () => {
    const QUIET = 10_000;
    const repeatOffer = 'An offer of the solo dialog.';
    let timer: { cancel(): void } | null = null;
    let waitedOn = 0;
    const wait = (ms: number): void => {
      timer?.cancel();
      timer = c.h.scheduler.schedule(ms, () => {
        const left = c.solo.call().spokenBy() + QUIET - c.h.scheduler.now();
        if (left > 0) {
          waitedOn += 1;
          wait(left);
          return;
        }
        c.solo.call().say(end(line('answer', CLOSING)));
      });
    };
    const c = await recordedCall({
      heard: ({ kind }) => {
        if (kind !== 'basketReady') return;
        c.solo.call().say(stay(line('answer', repeatOffer)));
        wait(QUIET);
      },
    });
    const { h, solo } = c;
    await h.settle(60_000);
    const both = estimatedSpeakingMs(READY_1140) + estimatedSpeakingMs(repeatOffer);

    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140, repeatOffer]);
    expect(solo.call().spokenBy()).toBe(h.scheduler.now() + both);
    await h.settle(both + QUIET - 1);
    expect(waitedOn).toBeGreaterThan(0);

    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140, repeatOffer]);
    await h.settle(both + QUIET - 1);
    expect(h.fresh(), 'just before the quiet is over').toEqual([]);
    expect(h.types()).not.toContain('end');
    await h.settle(1);
    expect(h.fresh()).toEqual([CLOSING]);
    endedOnce(h);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A dialog that says nothing
 * ------------------------------------------------------------------------------------------ */

/**
 * A whole solo call: the total by key and in speech, the removal of instant coffee sent from the
 * keypad menu, received, reviewed with 9 and verified, its status, 9 with nothing waiting, the
 * review total and its repeat, the quiet after it, and the end of the call. Everything it said.
 */
async function wholeCall(options: ConversationHarnessOptions): Promise<{
  readonly said: string[];
  readonly types: string[];
  readonly queued: SpeechPriority[];
}> {
  const h = conversationHarness(options);
  await h.settle();
  h.press('1');
  await h.settle(2_000);
  h.press('3');
  await h.settle(2_000);
  heardAll(h);
  await sendRemovalOfFirstItem(h);
  heardAll(h);
  h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
  await h.settle(2_000);
  h.press('9');
  approve(h);
  verify(h);
  await h.settle(5_000);
  heardAll(h);
  h.press('6');
  await h.settle(2_000);
  h.press('9');
  await h.settle(2_000);
  h.press('8');
  await h.settle(2_000);
  h.press('7');
  await h.settle(60_000);
  h.hangUp();
  await h.settle();
  return {
    said: h.said(),
    types: h.types(),
    queued: h.queued.map(({ priority }) => priority),
  };
}

describe('[F06] a solo dialog that says nothing changes nothing', () => {
  it('[F06] a whole solo call says its own lines, word for word, and does not end by itself, with a dialog that does nothing and with one that only listens', async () => {
    const READY_660 =
      'Your basket is marked ready for checkout. Your current total is six hundred sixty rupees. Say repeat to hear it again.';
    const silent = await wholeCall(withSolo(SILENT));
    expect(silent.said).toEqual([
      welcome(),
      SOLO_STARTED,
      TOTAL_1140,
      'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
      SENDING,
      RECEIVED,
      COFFEE_GONE,
      COFFEE_GONE,
      NOTHING_WAITING,
      READY_660,
      READY_660,
    ]);
    expect(silent.types, 'the call does not end by itself').not.toContain('end');

    const listening = recorder();
    expect(await wholeCall(withSolo(listening.dialog)), 'one that listens').toEqual(silent);
    expect(listening.calls.at(0)).toBe('started');
    expect(listening.calls.at(-1)).toBe('stop');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * 8 and 9
 * ------------------------------------------------------------------------------------------ */

describe('[F06] 8 and 9 in a solo demo', () => {
  it('[F06] 9 advances the simulated cashier and 8 asks for the review total, each through the session facade once; the solo dialog is told of each only as something the caller did', async () => {
    // The third signal is given by no key: the solo dialog scans with it.
    expect([...SOLO_SIGNALS].sort()).toEqual(['advance', 'reviewTotal', 'scanNext']);
    const { h, solo } = await callWithRequest();
    const made = h.fakes.calls.length;
    h.press('9');
    expect(h.fakes.calls.slice(made)).toMatchObject([
      { method: 'session.soloSignal', signal: 'advance', result: { ok: true } },
    ]);
    expect(solo.fresh(), '9').toEqual(['input']);
    h.press('8');
    expect(h.fakes.calls.slice(made + 1)).toMatchObject([
      {
        method: 'session.soloSignal',
        signal: 'reviewTotal',
        result: { ok: false, error: 'requestOpen' },
      },
    ]);
    expect(solo.fresh(), '8').toEqual(['input']);
  });

  it('[F06][T12] 8 on a checkout already marked ready, with a solo dialog that does nothing: the review total again, word for word, each time, and 7 says it again', async () => {
    const h = await soloCall(withSolo(SILENT));
    for (const key of ['8', '8', '7', '8', '7']) {
      h.press(key);
      await h.settle(5_000);
      expect(h.fresh(), key).toEqual([READY_1140]);
      heardAll(h);
    }
    expect(h.types()).not.toContain('end');
    expect(failedSteps(h)).toEqual([]);
  });

  it('[F06] 8 on a checkout already marked ready: input is told first, then basketReady once the review total is queued, so a line said for it follows; the log line has fixed words', async () => {
    const queuedAs: number[] = [];
    const c = await recordedCall({
      input: () => {
        queuedAs.push(c.h.queued.length);
      },
      heard: () => {
        queuedAs.push(c.h.queued.length);
        c.solo.call().say(stay(line('answer', MARK)));
      },
    });
    const { h, solo } = c;
    h.press('8');
    await h.settle();
    expect(solo.fresh()).toEqual(['input', 'heard basketReady']);
    expect(h.fresh()).toEqual([READY_1140, MARK]);
    const queued = h.queued.length;
    queuedAs.length = 0;
    const logged = h.capture.records().length;

    h.press('8');
    expect(solo.fresh()).toEqual(['input', 'heard basketReady']);
    expect(queuedAs, 'queued at the input, and at the announcement').toEqual([queued, queued + 1]);
    expect(h.queued.slice(queued)).toMatchObject([{ priority: 'answer' }, { priority: 'answer' }]);
    expect(h.queued[queued]?.states?.(), 'what the total states').toBeDefined();
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140, MARK]);
    expect(solo.announcements).toEqual([{ kind: 'basketReady' }, { kind: 'basketReady' }]);
    const refused = h.capture
      .records()
      .slice(logged)
      .filter(({ event }) => event === 'soloSignalRefused');
    expect(refused).toHaveLength(1);
    expect(refused).toMatchObject([
      { reason: 'alreadyReady', msg: 'the simulated cashier did nothing' },
    ]);
    const own = Object.keys(refused[0] ?? {}).filter(
      (key) => !['level', 'time', 'call'].includes(key),
    );
    expect(own.sort()).toEqual(['event', 'msg', 'reason']);
  });

  it('[F06] the sentence that names 7 is left out of the review total said again where it is left out of the first: once the keypad menu was opened before it is sent', async () => {
    const { h } = await recordedCall();
    const alone = `Your basket is marked ready for checkout. ${TOTAL_1140}`;
    for (const time of ['the first', 'again']) {
      h.press('8#');
      await h.settle();
      expect(h.fresh(), time).toEqual([alone, itemLineOf(h, 'opened', COFFEE)]);
      h.press('0');
      await h.settle();
      expect(h.fresh()).toEqual([MENU_LEFT]);
    }
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
  });

  it('[F06] 8 on a checkout marked ready while a request is open says that the request is open, and tells the solo dialog of no review total', async () => {
    const { h, solo } = await recordedCall();
    h.press('8');
    await sendRemovalOfFirstItem(h);
    h.fresh();
    solo.fresh();
    expect(h.fakes.query.view()).toMatchObject({ state: 'READY' });
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([REVIEW_TOTAL_WAITS]);
    expect(solo.fresh()).toEqual(['input']);
  });

  it('[F06] 8 on a checkout already marked ready, when the solo dialog throws: the review total is said, one failed step is logged, and the call goes on', async () => {
    let fails = false;
    const { h } = await recordedCall({
      heard: () => {
        if (fails) broken();
      },
    });
    h.press('8');
    await h.settle();
    h.fresh();
    fails = true;
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    failedWithFixedWords(h, 1);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
  });

  it('[F06] 8 on a checkout already marked ready, when the outcomes dialog throws: one failed step is logged with fixed words, and the call goes on', async () => {
    let fails = false;
    const { h, solo } = await recordedCall({}, (real, deps) => {
      const outcomes = real.outcomes ?? createOutcomesDialog(deps);
      return {
        outcomes: {
          heard: (announcement) => (fails ? broken() : outcomes.heard(announcement)),
        },
      };
    });
    h.press('8');
    await h.settle();
    h.fresh();
    solo.fresh();
    fails = true;
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(solo.fresh(), 'no review total is queued').toEqual(['input']);
    expect(failedSteps(h)).toEqual(['soloSignal']);
    expect(h.capture.textWithoutLoggerNumbers()).not.toContain(FAULT);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
  });

  it('[F06] in the keypad menu 8 and 9 send no signal, and are told as something the caller did', async () => {
    const { h, solo } = await recordedCall();
    h.press('#');
    await h.settle();
    solo.fresh();
    const made = h.fakes.calls.length;
    h.press('89');
    await h.settle();
    expect(h.fakes.calls.slice(made)).toEqual([]);
    expect(solo.fresh()).toEqual(['input', 'input']);
  });
});
