import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  MAX_INTERRUPTED_READBACKS,
  type CallFlow,
  type Confirmation,
  type FlowSession,
  type PendingAnswerResult,
  type SpeechTurn,
} from '../../session/index.js';
import { READ_AGAIN_REASONS, type ReadAgainReason } from '../../session/types.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import {
  GUARD_MS,
  conversationHarness,
  type ConversationHarness,
} from '../controller/test-support.js';
import type { DraftDialog } from '../types.js';
import { KEYS_AFTER_FAILED_ANSWERS, createDraftDialog } from './index.js';

/*
 * What the draft dialog does with the consent gate's report of a spoken answer, and how it words the
 * question of a confirmation from then on (docs/FEATURES.md, F05 and section 6.5; docs/TEST_PLAN.md,
 * T06). The report is never consent: a request is sent or withdrawn from `consented` alone.
 *
 * The dialog runs on the real call session and consent gate, on a call linked to the sample basket
 * (two packets of instant coffee). In place of the conversation a small flow hands it the gate's
 * reports; what is done with the caller's other words is the test's to say.
 */

const REMOVAL =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const REMOVAL_WITH_KEYS =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const OFFER_WITH_KEYS =
  'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.';
/** The dialog by itself says how to hear the status in words: the key form is the conversation's. */
const STATUS_CHANGED =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';
const HOW_MANY = 'How many should remain?';

interface Rig {
  readonly h: ConversationHarness;
  readonly dialog: DraftDialog;
  /** The gate's reports of spoken answers, oldest first. */
  readonly answers: readonly PendingAnswerResult[];
  /** What the call does with words that are no answer. Default: nothing, and they stay open. */
  onSpeech: (turn: SpeechTurn, session: FlowSession) => void;
  session(): FlowSession;
  pending(): Confirmation;
  /** Lets the question be heard to its end, with the guard window. */
  hear(): Promise<void>;
  /** The caller says this, a second from now. What the call says for it. */
  says(words: string): Promise<readonly string[]>;
  /** How often a send or a withdrawal was asked for. */
  acted(): number;
  /** The cashier approves the open request, and the call has not heard of it yet. */
  approve(): void;
}

async function rig(): Promise<Rig> {
  let dialog: DraftDialog | null = null;
  let view: FlowSession | null = null;
  let approved: Request | null = null;
  const answers: PendingAnswerResult[] = [];
  const h = conversationHarness({
    start: 'linked',
    spokenOnBasket: true,
    flow: (deps): CallFlow => {
      const { facades } = deps;
      const open = (): Request | null => approved ?? facades.request.open();
      const draft = createDraftDialog({
        ...deps,
        facades: { ...facades, request: { ...facades.request, open } },
      });
      dialog = draft;
      return {
        prompts: sessionPrompts,
        started: (session) => {
          view = session;
        },
        key: () => undefined,
        digitsCollected: () => undefined,
        speech: (turn, session) => {
          r.onSpeech(turn, session);
        },
        consented: (confirmation, session) => {
          draft.consented(confirmation, session);
        },
        confirmationEnded: (confirmation, reason, session) => {
          draft.confirmationEnded(confirmation, reason, session);
        },
        gateKey: (result, pending, session) => {
          draft.gateKey(result, pending, session);
        },
        gateAnswer: (result, pending, session) => {
          answers.push(result);
          draft.gateAnswer?.(result, pending, session);
        },
        ended: () => undefined,
      };
    },
  });
  const session = (): FlowSession => {
    if (view === null) throw new Error('The call has not started.');
    return view;
  };
  if (dialog === null) throw new Error('The dialog was not built.');
  const r: Rig = {
    h,
    dialog,
    answers,
    onSpeech: () => undefined,
    session,
    pending() {
      const pending = h.callSession.gate.pending();
      if (pending === null) throw new Error('Nothing is pending.');
      return pending;
    },
    hear: () => h.armReadback(),
    async says(words) {
      expect(h.fresh(), 'lines that the test did not read').toEqual([]);
      await h.utter(words);
      await h.settle();
      return h.fresh();
    },
    acted: () => h.fakes.calls.filter(({ method }) => /submit|withdraw/u.test(method)).length,
    approve() {
      const open = h.fakes.request.open();
      if (open === null) throw new Error('No request is open.');
      approved = { ...open, status: 'APPROVED_PENDING', version: open.version + 1 };
      expect(r.pending().subject.kind, 'what still waits').toBe('withdrawal');
    },
  };
  await h.settle();
  return r;
}

/** Acts as the conversation does, inside a turn. */
function act(r: Rig, action: (session: FlowSession) => void): void {
  let ran = false;
  r.h.callSession.turns.begin().act(() => {
    action(r.session());
    ran = true;
  });
  if (!ran) throw new Error('The action did not run.');
}

/** A removal of the coffee is read back. */
async function drafted(r: Rig): Promise<void> {
  const coffee = r.h.fakes.register.line('COF-I');
  if (coffee === null) throw new Error('No coffee is on the bill.');
  act(r, (session) => {
    r.dialog.propose({ lineId: coffee.lineId, proposal: { kind: 'remove' } }, session);
  });
  await r.h.settle();
}

/** That removal was sent, and an offer to withdraw it is read. */
async function offered(r: Rig): Promise<void> {
  await drafted(r);
  await r.hear();
  r.h.press('1');
  await r.h.settle();
  const open = r.h.fakes.request.open();
  if (open === null) throw new Error('No request is open.');
  r.h.fresh();
  act(r, (session) => {
    r.dialog.offerWithdrawal(open, session);
  });
  await r.h.settle();
}

interface Waits {
  readonly what: string;
  readonly open: (r: Rig) => Promise<void>;
  readonly question: string;
  /** The question as it is read once its keys are due. */
  readonly withKeys: string;
  readonly notCounted: string;
  readonly tooEarly: string;
  /** How many sends and withdrawals it took to bring the call here. */
  readonly before: number;
}

const DRAFT: Waits = {
  what: 'a draft',
  open: drafted,
  question: REMOVAL,
  withKeys: REMOVAL_WITH_KEYS,
  notCounted: sessionPrompts.answerNotCounted('draft'),
  tooEarly: sessionPrompts.answerTooEarly('draft'),
  before: 0,
};
const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  open: offered,
  question: OFFER,
  withKeys: OFFER_WITH_KEYS,
  notCounted: sessionPrompts.answerNotCounted('withdrawal'),
  tooEarly: sessionPrompts.answerTooEarly('withdrawal'),
  before: 1,
};
const BOTH = [DRAFT, WITHDRAWAL];

async function opened(waits: Waits): Promise<Rig> {
  const r = await rig();
  await waits.open(r);
  expect(r.h.fresh()).toEqual([waits.question]);
  return r;
}

/** Tells the dialog and then the gate what came of the words, as the conversation does. */
function comesTo(reason: ReadAgainReason) {
  return ({ dialog }: Rig): Rig['onSpeech'] =>
    (turn, session) => {
      dialog.asking?.again(reason, session);
      session.gate.understood(turn.turn, reason);
    };
}

describe('[T06] a spoken answer is reported to the draft dialog, and is never consent there', () => {
  it.each(BOTH)(
    '[T06] $what: a report of an answer sends and withdraws nothing, whatever it says',
    async (waits) => {
      const r = await opened(waits);
      await r.hear();
      const pending = r.pending();
      const results: readonly PendingAnswerResult[] = [
        'unclear',
        'cancelled',
        'consented',
        'not-armed',
        'uncertain',
        'began-early',
        'start-unknown',
        'held',
        'not-last-said',
        'stale',
      ];
      for (const result of results) {
        r.dialog.gateAnswer?.(result, pending, r.session());
        r.dialog.gateAnswer?.(result, { ...pending, state: 'consumed' }, r.session());
        r.dialog.gateAnswer?.(result, null, r.session());
      }
      await r.h.settle(GUARD_MS);
      expect(r.acted()).toBe(waits.before);
      expect(r.h.fresh(), 'nothing is said for a report').toEqual([]);
      expect(r.h.callSession.gate.pending()?.id).toBe(pending.id);
      expect(r.dialog.failures?.count).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06] $what: the yes that counts is acted on in `consented`, once',
    async (waits) => {
      const r = await opened(waits);
      await r.hear();
      await r.says('Yes.');
      expect(r.answers).toEqual(['consented']);
      expect(r.acted()).toBe(waits.before + 1);
      const latest = r.h.fakes.request.latest();
      expect(latest?.status).toBe(waits === DRAFT ? 'QUEUED' : 'WITHDRAWN');
      expect(requestStatusAnswer(latest, r.h.fakes.query.view())).not.toBe('');
      await r.says('Yes.');
      expect(r.acted()).toBe(waits.before + 1);
    },
  );
});

describe('[T06] the question names its keys once two answers in a row have come to nothing', () => {
  it('[T06] two, and no other number', () => {
    expect(KEYS_AFTER_FAILED_ANSWERS).toBe(2);
  });

  it.each(BOTH)('[T06] $what: answers that the gate did not count', async (waits) => {
    const r = await opened(waits);
    expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.question]);
    expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.withKeys]);
    expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.withKeys]);
    expect(r.answers).toEqual(['not-armed', 'not-armed', 'not-armed']);
  });

  it.each(BOTH)('[T06] $what: words that asked for nothing', async (waits) => {
    const r = await opened(waits);
    r.onSpeech = comesTo('unclear')(r);
    expect(await r.says('Tell me a story.')).toEqual([waits.question]);
    expect(await r.says('Tell me a story.')).toEqual([waits.withKeys]);
  });

  it.each(BOTH)('[T06] $what: one of each', async (waits) => {
    const r = await opened(waits);
    r.onSpeech = comesTo('unclear')(r);
    expect(await r.says('Tell me a story.')).toEqual([waits.question]);
    expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.withKeys]);
  });

  /** The ways in which an answer comes to nothing, and what the call says for each before the question. */
  const FAILURES: readonly {
    readonly kind: string;
    readonly happens: (r: Rig) => Promise<readonly string[]>;
    readonly before: (waits: Waits) => readonly string[];
  }[] = [
    {
      kind: 'a yes that came too early',
      happens: (r) => r.says('Yes.'),
      before: ({ tooEarly }) => [tooEarly],
    },
    {
      kind: 'a 1 that was held',
      happens: async (r) => {
        await r.hear();
        r.onSpeech = () => undefined;
        expect(await r.says('Tea.'), 'the words stay open').toEqual([]);
        r.h.press('1');
        await r.h.settle();
        return r.h.fresh();
      },
      before: ({ notCounted }) => [notCounted],
    },
    {
      kind: 'words that asked for nothing',
      happens: (r) => {
        r.onSpeech = comesTo('unclear')(r);
        return r.says('Tell me a story.');
      },
      before: () => [],
    },
  ];
  const PAIRS = BOTH.flatMap((waits) =>
    FAILURES.flatMap((first) =>
      FAILURES.map((second) => ({ what: waits.what, waits, first, second })),
    ),
  );

  it.each(PAIRS)(
    '[T06] $what: $first.kind, then $second.kind: the second brings the keys, and sends and withdraws nothing',
    async ({ waits, first, second }) => {
      const r = await opened(waits);
      expect(await first.happens(r)).toEqual([...first.before(waits), waits.question]);
      expect(await second.happens(r)).toEqual([...second.before(waits), waits.withKeys]);
      expect(r.acted()).toBe(waits.before);
    },
  );

  it.each(PAIRS)(
    '[T06] $what: $first.kind, a turn that the call answered, then $second.kind: the count began again, and only one more brings the keys',
    async ({ waits, first, second }) => {
      const r = await opened(waits);
      await first.happens(r);
      r.onSpeech = comesTo('answered')(r);
      expect(await r.says('What is my total?')).toEqual([waits.question]);
      expect(await second.happens(r)).toEqual([...second.before(waits), waits.question]);
      expect(await first.happens(r)).toEqual([...first.before(waits), waits.withKeys]);
      expect(r.acted()).toBe(waits.before);
    },
  );

  it.each(BOTH)(
    '[T06] $what: a turn that the call answered leaves the keys that the caller asked for, until a question about the bill is answered',
    async (waits) => {
      const r = await opened(waits);
      r.onSpeech = comesTo('asked')(r);
      expect(await r.says('Which keys?')).toEqual([waits.withKeys]);
      r.onSpeech = comesTo('answered')(r);
      expect(await r.says('What is the status?')).toEqual([waits.withKeys]);
      r.onSpeech = (turn, session) => {
        r.dialog.asking?.answered();
        comesTo('answered')(r)(turn, session);
      };
      expect(await r.says('What is my total?')).toEqual([waits.question]);
    },
  );

  it.each(BOTH)(
    '[T06] $what: at once when the caller asks for the keys, and until a question about the bill is answered',
    async (waits) => {
      const r = await opened(waits);
      r.onSpeech = comesTo('asked')(r);
      expect(await r.says('Which keys?')).toEqual([waits.withKeys]);
      await r.hear();
      r.onSpeech = comesTo('repeat')(r);
      expect(await r.says('Say it again.')).toEqual([waits.withKeys]);
      await r.hear();
      r.dialog.asking?.answered();
      expect(await r.says('Say it again.')).toEqual([waits.question]);
      // The count began again too: this is the first that came to nothing.
      expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.question]);
    },
  );

  it.each(BOTH)('[T06] $what: to ask for it again is no answer that failed', async (waits) => {
    const r = await opened(waits);
    r.onSpeech = comesTo('repeat')(r);
    for (let time = 0; time < 3; time += 1) {
      await r.hear();
      expect(await r.says('Say it again.')).toEqual([waits.question]);
    }
    expect(await r.says('Yes.')).toEqual([waits.tooEarly, waits.question]);
  });

  it('[T06] the next request starts with none, and what is told of one is not kept for another', async () => {
    const r = await opened(DRAFT);
    await r.says('Yes.');
    await r.says('Yes.');
    await drafted(r);
    expect(r.h.fresh(), 'the new request').toEqual([REMOVAL]);
    expect(await r.says('Yes.')).toEqual([DRAFT.tooEarly, REMOVAL]);
  });

  it.each(PAIRS)(
    '[T06] $what: $first.kind, then $second.kind: it says how many in a row there were, as often as it is asked, and none again after a turn that the call answered',
    async ({ waits, first, second }) => {
      const r = await opened(waits);
      const count = (): number | undefined => r.dialog.asking?.failedInARow?.();
      expect(count()).toBe(0);
      await first.happens(r);
      expect([count(), count()]).toEqual([1, 1]);
      await second.happens(r);
      expect(count()).toBe(2);
      r.onSpeech = comesTo('repeat')(r);
      await r.says('Say it again.');
      expect(count(), 'to ask for the question is no failure, and no answer').toBe(2);
      r.onSpeech = comesTo('answered')(r);
      await r.says('What is my total?');
      expect(count()).toBe(0);
      expect(r.acted()).toBe(waits.before);
    },
  );

  it('[T06] it says that none failed with nothing waiting, once what waited has ended, and for the next request', async () => {
    const r = await rig();
    const count = (): number | undefined => r.dialog.asking?.failedInARow?.();
    expect(count(), 'nothing waits').toBe(0);
    await drafted(r);
    r.h.fresh();
    await r.says('Yes.');
    expect(count()).toBe(1);
    await drafted(r);
    r.h.fresh();
    expect(count(), 'another request').toBe(0);
    await r.says('Yes.');
    expect(count()).toBe(1);
    await r.says('No.');
    expect(count(), 'cancelled').toBe(0);
    expect(r.dialog.failures?.count).toBe(0);
  });

  /** Tells the dialog that these words came to nothing after two questions back, and then the gate. */
  const offersTheKeypad =
    ({ dialog }: Rig): Rig['onSpeech'] =>
    (turn, session) => {
      dialog.asking?.again('unclear', session, KEYS_AFTER_FAILED_ANSWERS);
      session.gate.understood(turn.turn, 'unclear');
    };

  it.each(BOTH)(
    '[T06] $what: the offer of the keypad after two questions back makes the row two long at least, and one longer when it was that long already, and the question after it comes with its keys',
    async (waits) => {
      for (const { before, after } of [
        { before: 0, after: 2 },
        { before: 1, after: 2 },
        { before: 2, after: 3 },
        { before: 3, after: 4 },
      ]) {
        const r = await opened(waits);
        const count = (): number | undefined => r.dialog.asking?.failedInARow?.();
        for (let failed = 0; failed < before; failed += 1) await r.says('Yes.');
        expect(count(), 'before it').toBe(before);
        r.onSpeech = offersTheKeypad(r);
        expect(await r.says('The coffee.')).toEqual([waits.withKeys]);
        expect(count(), `after it, from ${String(before)}`).toBe(after);
        r.onSpeech = comesTo('unclear')(r);
        expect(await r.says('Tell me a story.')).toEqual([waits.withKeys]);
        expect(count(), 'the next one counts as one more').toBe(after + 1);
        expect(r.acted()).toBe(waits.before);
      }
    },
  );

  it.each(BOTH)(
    '[T06] $what: only words that came to nothing go by the least number they are told with',
    async (waits) => {
      for (const reason of READ_AGAIN_REASONS.filter((each) => each !== 'unclear')) {
        const r = await opened(waits);
        r.dialog.asking?.again(reason, r.session(), KEYS_AFTER_FAILED_ANSWERS);
        expect(r.dialog.asking?.failedInARow?.(), reason).toBe(0);
      }
    },
  );

  it.each(PAIRS)(
    '[T06] $what: $first.kind, a question back, then $second.kind: the count began again, and only one more brings the keys',
    async ({ waits, first, second }) => {
      const r = await opened(waits);
      const count = (): number | undefined => r.dialog.asking?.failedInARow?.();
      await first.happens(r);
      expect(count()).toBe(1);
      r.dialog.asking?.askedBack?.();
      expect(count()).toBe(0);
      await r.h.settle();
      expect(r.h.fresh(), 'it has nothing read').toEqual([]);
      expect(await second.happens(r)).toEqual([...second.before(waits), waits.question]);
      expect(count()).toBe(1);
      expect(await first.happens(r)).toEqual([...first.before(waits), waits.withKeys]);
      expect(r.acted()).toBe(waits.before);
    },
  );

  it.each(BOTH)(
    '[T06] $what: neither a question back nor the offer of the keypad changes whether the caller has asked for the keys',
    async (waits) => {
      const asked = await opened(waits);
      asked.onSpeech = comesTo('asked')(asked);
      expect(await asked.says('Which keys?')).toEqual([waits.withKeys]);
      asked.dialog.asking?.askedBack?.();
      asked.onSpeech = comesTo('repeat')(asked);
      await asked.hear();
      expect(await asked.says('Say it again.')).toEqual([waits.withKeys]);

      const offeredKeypad = await opened(waits);
      offeredKeypad.onSpeech = offersTheKeypad(offeredKeypad);
      expect(await offeredKeypad.says('The coffee.')).toEqual([waits.withKeys]);
      offeredKeypad.dialog.asking?.askedBack?.();
      offeredKeypad.onSpeech = comesTo('repeat')(offeredKeypad);
      await offeredKeypad.hear();
      expect(await offeredKeypad.says('Say it again.'), 'the keys were not asked for').toEqual([
        waits.question,
      ]);
    },
  );

  it('[T06] a question back ends no offer to withdraw, also when its request was approved meanwhile', async () => {
    const r = await opened(WITHDRAWAL);
    await r.hear();
    r.approve();
    r.dialog.asking?.askedBack?.();
    await r.h.settle();
    expect(r.h.fresh()).toEqual([]);
    expect(r.pending().subject.kind).toBe('withdrawal');
    expect(r.acted()).toBe(1);
  });

  it('[T06] with nothing waiting, telling it does nothing', async () => {
    const r = await rig();
    r.dialog.asking?.again('unclear', r.session(), KEYS_AFTER_FAILED_ANSWERS);
    r.dialog.asking?.askedBack?.();
    r.dialog.asking?.again('asked', r.session());
    r.dialog.asking?.answered();
    await drafted(r);
    expect(r.h.fresh()).toEqual([REMOVAL]);
    expect(r.dialog.failures?.count).toBe(0);
  });
});

describe('[T06] a no after a question that the call asked back names the request that is gone', () => {
  /** The call asks something back, once the question was heard to its end. */
  function askBack(r: Rig): void {
    r.session().speech.say({ priority: 'answer', render: () => HOW_MANY, asksBack: true });
  }

  it('[T06] a draft', async () => {
    const r = await opened(DRAFT);
    await r.hear();
    askBack(r);
    await r.h.settle();
    expect(r.h.fresh()).toEqual([HOW_MANY]);
    expect(await r.says('No.')).toEqual([
      'Your request for instant coffee was cancelled. Nothing was sent.',
    ]);
    expect(r.answers).toEqual(['cancelled']);
    expect(r.h.callSession.gate.pending()).toBeNull();
    expect(r.acted()).toBe(0);
  });

  it('[T06] an offer to withdraw keeps the words of a 2: the request stays, and is not gone', async () => {
    const r = await opened(WITHDRAWAL);
    await r.hear();
    askBack(r);
    await r.h.settle();
    r.h.fresh();
    expect(await r.says('No.')).toEqual(['Your request was not withdrawn and is still open.']);
    expect(r.acted()).toBe(1);
  });

  it('[T06] with no such question last, and for a 2 in any case, the line names none', async () => {
    const plain = await opened(DRAFT);
    expect(await plain.says('No.')).toEqual(['Request cancelled. Nothing was sent.']);

    const byKey = await opened(DRAFT);
    await byKey.hear();
    askBack(byKey);
    await byKey.h.settle();
    byKey.h.fresh();
    byKey.h.press('2');
    await byKey.h.settle();
    expect(byKey.h.fresh()).toEqual(['Request cancelled. Nothing was sent.']);
  });
});

describe('[T06] an offer whose request was approved, before the call heard of it, ends at an answer', () => {
  it.each([
    { state: 'heard to its end', ready: (r: Rig) => r.hear() },
    { state: 'being read', ready: () => Promise.resolve() },
    {
      state: 'interrupted three times',
      ready: async (r: Rig) => {
        for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
          r.h.interrupt();
          await r.h.settle(6_000);
        }
        r.h.fresh();
      },
    },
  ])('[T06] a yes, $state: it is not withdrawn, and says why', async ({ ready }) => {
    const r = await opened(WITHDRAWAL);
    await ready(r);
    r.approve();
    expect(await r.says('Yes.')).toEqual([STATUS_CHANGED]);
    expect(r.h.callSession.gate.pending()).toBeNull();
    expect(r.acted()).toBe(1);
  });

  it.each(READ_AGAIN_REASONS)(
    '[T06] words that have the question read again (%s) end it instead',
    async (reason) => {
      const r = await opened(WITHDRAWAL);
      await r.hear();
      r.approve();
      r.onSpeech = comesTo(reason)(r);
      expect(await r.says('Say it again.')).toEqual([STATUS_CHANGED]);
      expect(r.h.callSession.gate.pending()).toBeNull();
      expect(r.acted()).toBe(1);
    },
  );

  it('[T06] a no keeps the words of a 2', async () => {
    const r = await opened(WITHDRAWAL);
    await r.hear();
    r.approve();
    expect(await r.says('No.')).toEqual(['Your request was not withdrawn and is still open.']);
    expect(r.answers).toEqual(['cancelled']);
    expect(r.acted()).toBe(1);
  });
});
