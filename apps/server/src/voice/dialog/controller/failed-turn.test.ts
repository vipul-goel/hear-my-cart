import type { Request } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BasketView, CallMessage, LineFacts } from '../../../services/facade.js';
import type {
  CallFlow,
  FlowConsentGate,
  FlowSession,
  SpeechQueue,
  Turn,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import type * as KeypadModule from '../keypad/index.js';
import type { DialogDeps, ResolveInput, Resolution, Resolver } from '../types.js';
import { conversationParts, createConversationFlow, type ConversationParts } from './index.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * Speech after a readback heard to the end, when a step fails on the caller's words (docs/TRD.md,
 * section 9.4; docs/EDGE_CASES.md, EC-CONS-25). While the call is still working out what the caller
 * said, a 1 sends nothing. Words a step failed on are never worked out, so the wait lasts until the
 * first 1, for which the call says that nothing was sent and asks the question again; a fresh 1
 * sends once that was heard to its end. A failure counts only for the turn it happened in: when
 * another input fails while the model answers, the turn's answer still ends the wait, and the
 * question comes again after it.
 *
 * Each call is a staffed call on the sample basket. The keypad menu drafts the removal of the first
 * item and its readback is heard to the end; then the caller speaks and one step fails. The resolver
 * answers as each test says, with no model.
 */

/** How many of the next reads of a key table fail. */
const keyTables = vi.hoisted(() => ({ failing: 0 }));

vi.mock('../keypad/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof KeypadModule>();
  const table: typeof real.keypad.table = (context, mode) => {
    if (keyTables.failing > 0) {
      keyTables.failing -= 1;
      throw new Error('This key table cannot be read.');
    }
    return real.keypad.table(context, mode);
  };
  return { ...real, keypad: Object.freeze({ ...real.keypad, table }) };
});

afterEach(() => {
  keyTables.failing = 0;
});

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;
/** How long a slow resolver takes to answer. */
const MODEL_MS = 1_000;
/** What the caller says once the readback has been heard. Only the resolver hears it. */
const WORDS = 'Actually, wait.';
/** The line for a 1 that did not count while a request waits. */
const NOT_COUNTED = 'Nothing was sent yet. Let me ask again.';
/** The question of the removal of the first item, instant coffee, as the gate reads it. */
const QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?';

const TOTAL: Resolution = Object.freeze({
  kind: 'query',
  question: Object.freeze({ field: 'total' }),
});

/** A resolver that answers each utterance as the test says, with no model. */
interface StepResolver extends Resolver {
  /** How the next utterance is answered. It may also throw at once. */
  answer: (input: ResolveInput) => Promise<Resolution>;
  /** How many utterances it was given. */
  calls(): number;
}

function stepResolver(): StepResolver {
  let calls = 0;
  const resolver: StepResolver = {
    answer: () => Promise.resolve(TOTAL),
    calls: () => calls,
    resolve(input) {
      calls += 1;
      return resolver.answer(input);
    },
    reset: () => undefined,
  };
  return resolver;
}

/** A resolution the resolver gives `ms` after it was asked, on the call's clock. */
function later(h: ConversationHarness, ms: number, resolution: Resolution): Promise<Resolution> {
  return new Promise((resolve) => {
    h.scheduler.schedule(ms, () => {
      resolve(resolution);
    });
  });
}

/** A failure the resolver gives `ms` after it was asked, on the call's clock. */
function laterFailure(h: ConversationHarness, ms: number): Promise<Resolution> {
  return new Promise((_resolve, reject) => {
    h.scheduler.schedule(ms, () => {
      reject(new Error('The resolver failed on these words.'));
    });
  });
}

function brokenStep(): never {
  throw new Error('This step is broken.');
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: StepResolver;
}

/** A staffed call with the step resolver, and with the modules `change` gives in place of the real ones. */
async function callWith(
  change: (real: ConversationParts) => Partial<ConversationParts> = () => ({}),
): Promise<Call> {
  const resolver = stepResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, ...change(real), resolver }) });
  return { h, resolver };
}

/** What a test breaks, each for one use, in the session and the view as the conversation sees them. */
interface Faults {
  /** The next utterance the conversation queues: the speech queue throws instead. */
  say: boolean;
  /** The next act of a speech turn: it throws and runs nothing. */
  act: boolean;
  /** The next read of the view: the conversation gets a view that cannot be read. */
  view: boolean;
}

/** A view that cannot be read: asking whether it is available throws. */
const UNREADABLE_VIEW = {
  get available(): boolean {
    throw new Error('This view cannot be read.');
  },
} as unknown as BasketView;

/** The dependencies with a view that fails once while `faults.view` is set. */
function breakableView(deps: DialogDeps, faults: Faults): DialogDeps {
  const { query } = deps.facades;
  return {
    ...deps,
    facades: {
      ...deps.facades,
      query: {
        view: () => {
          if (!faults.view) return query.view();
          faults.view = false;
          return UNREADABLE_VIEW;
        },
        onNotice: (listener) => query.onNotice(listener),
        close: () => {
          query.close();
        },
      },
    },
  };
}

/**
 * The flow over a session whose speech queue fails once while `faults.say` is set. Each speech turn
 * reaches the flow as a stand-in for the session's turn, whose act throws once while `faults.act` is
 * set: the session's own turns catch whatever their action throws, so they never do. The gate is
 * always told about the session's own turn, so the hold it ends is the call's real one.
 */
function breakableSession(flow: CallFlow, faults: Faults): CallFlow {
  const sessionTurns = new WeakMap<Turn, Turn>();
  let wrapped: FlowSession | null = null;

  const standIn = (turn: Turn): Turn => {
    const stand: Turn = Object.freeze({
      id: turn.id,
      signal: turn.signal,
      isCurrent: () => turn.isCurrent(),
      act(action: () => void): boolean {
        if (!faults.act) return turn.act(action);
        faults.act = false;
        throw new Error('This turn cannot act.');
      },
    });
    sessionTurns.set(stand, turn);
    return stand;
  };

  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const speech: SpeechQueue = Object.freeze({
      say(utterance: Utterance): UtteranceId {
        if (!faults.say) return session.speech.say(utterance);
        faults.say = false;
        throw new Error('The speech queue cannot take this.');
      },
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
    });
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => session.gate.begin(request),
      pending: () => session.gate.pending(),
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn, then) => {
        session.gate.understood(sessionTurns.get(turn) ?? turn, then);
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
      flow.speech(Object.freeze({ ...spoken, turn: standIn(spoken.turn) }), view(session));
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

/** A staffed call with the step resolver, over a session and a view the test can break. */
async function callWithFaults(): Promise<Call & { readonly faults: Faults }> {
  const faults: Faults = { say: false, act: false, view: false };
  const resolver = stepResolver();
  const h = await staffedCall({
    flow: (deps) =>
      breakableSession(
        createConversationFlow(breakableView(deps, faults), {
          ...conversationParts(deps),
          resolver,
        }),
        faults,
      ),
  });
  return { h, resolver, faults };
}

/** The keypad menu drafts the removal of the first item, and its readback is heard to the end. */
async function removalArmed(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.armReadback();
  const pending = h.callSession.gate.pending();
  expect(pending?.subject.kind, 'a draft waits for its key').toBe('draft');
  expect(pending?.state, 'its readback was heard to the end').toBe('armed');
  h.fresh();
}

/** How many requests the call has sent through the request facade. */
function submits(h: ConversationHarness): number {
  return h.fakes.calls.filter((call) => call.method === 'request.submit').length;
}

/** The steps the conversation logged as failed, oldest first. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

function firstLine(h: ConversationHarness): LineFacts {
  const view = h.fakes.query.view();
  const [line] = view.available ? view.lines : [];
  if (line === undefined) throw new Error('expected a line on the bill');
  return line;
}

/**
 * A 1 before the question that was just asked again has been heard to its end sends nothing; the
 * first 1 after it sends exactly one request.
 */
async function expectSentOnceHeard(h: ConversationHarness): Promise<void> {
  expect(h.callSession.gate.pending()?.state, 'the question is being read').toBe('reading');
  h.press('1');
  await h.settle(TURN_MS);
  expect(submits(h), 'requests sent before the question was heard').toBe(0);
  await h.armReadback();
  h.press('1');
  await h.settle(TURN_MS);
  expect(submits(h), 'requests sent by the 1 after it').toBe(1);
}

/**
 * The first 1 sends nothing, and the caller is told so and hears the question again; only a 1 after
 * that was heard sends, exactly one request. The words reached the conversation and were never
 * reported as worked out.
 */
async function expectHeldThenSentOnce(h: ConversationHarness): Promise<void> {
  expect(h.turns, 'the words reached the conversation').toHaveLength(1);
  h.fresh();
  h.press('1');
  await h.settle(TURN_MS);
  expect(submits(h), 'requests sent by the first 1').toBe(0);
  expect(h.fresh(), 'what the caller hears for the first 1').toEqual([NOT_COUNTED, QUESTION]);
  await expectSentOnceHeard(h);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
  expect(h.understood, 'the turns reported as worked out').toEqual([]);
}

/** Each module step the conversation runs inside its guard, and the words that lead to it. */
const GUARDED_STEPS: readonly {
  readonly module: string;
  readonly step: string;
  readonly change: (real: ConversationParts) => Partial<ConversationParts>;
  readonly resolution: (h: ConversationHarness) => Resolution;
}[] = [
  {
    module: "the alerts dialog's setting",
    step: 'alerts',
    change: (real) => ({ alerts: { ...real.alerts, set: brokenStep } }),
    resolution: () => ({ kind: 'alerts', repeats: true }),
  },
  {
    module: "the alerts dialog's watch",
    step: 'watch',
    change: (real) => ({ alerts: { ...real.alerts, watch: brokenStep } }),
    resolution: (h) => ({ kind: 'watch', lineId: firstLine(h).lineId }),
  },
];

/** A request status whose request cannot be read: the conversation fails on it. */
const UNREADABLE_STATUS = {
  kind: 'announcement',
  announcement: {
    kind: 'requestStatus',
    get request(): Request {
      throw new Error('This request cannot be read.');
    },
  },
} as unknown as CallMessage;

describe('[T06] words a step failed on do not end the wait after a readback', () => {
  it('[T06] the resolver throws at once: the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request', async () => {
    const { h, resolver } = await callWith();
    await removalArmed(h);
    resolver.answer = () => {
      throw new Error('The resolver cannot take these words.');
    };
    h.speak(WORDS);
    await h.settle(TURN_MS);
    expect(resolver.calls(), 'the resolver was asked').toBe(1);
    expect(failedSteps(h), 'the steps that failed').toEqual(['resolve']);
    await expectHeldThenSentOnce(h);
  });

  it('[T06] the resolver rejects: the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request', async () => {
    const { h, resolver } = await callWith();
    await removalArmed(h);
    resolver.answer = () => Promise.reject(new Error('The resolver failed on these words.'));
    h.speak(WORDS);
    await h.settle(TURN_MS);
    expect(resolver.calls(), 'the resolver was asked').toBe(1);
    expect(failedSteps(h), 'the steps that failed').toEqual(['resolve']);
    await expectHeldThenSentOnce(h);
  });

  it('[T06] routing throws (help asked for, and the key table it reads outside any guard fails): the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request', async () => {
    const { h, resolver } = await callWith();
    await removalArmed(h);
    resolver.answer = () => {
      keyTables.failing = 1;
      return Promise.resolve<Resolution>({ kind: 'help' });
    };
    h.speak(WORDS);
    await h.settle(TURN_MS);
    expect(keyTables.failing, 'the key table failed').toBe(0);
    expect(failedSteps(h), 'the steps that failed').toEqual(['route']);
    expect(h.fresh(), 'what the caller hears for the words').toEqual([]);
    await expectHeldThenSentOnce(h);
  });

  it.each(GUARDED_STEPS)(
    '[T06] $module throws inside its guard: the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request',
    async ({ step, change, resolution }) => {
      const { h, resolver } = await callWith(change);
      await removalArmed(h);
      const answer = resolution(h);
      resolver.answer = () => Promise.resolve(answer);
      h.speak(WORDS);
      await h.settle(TURN_MS);
      expect(failedSteps(h), 'the steps that failed').toEqual([step]);
      await expectHeldThenSentOnce(h);
    },
  );

  it("[T06] the speech queue throws on the turn's answer: the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request", async () => {
    const { h, resolver, faults } = await callWithFaults();
    await removalArmed(h);
    resolver.answer = () => {
      faults.say = true;
      return Promise.resolve(TOTAL);
    };
    h.speak(WORDS);
    await h.settle(TURN_MS);
    expect(faults.say, 'the speech queue threw').toBe(false);
    expect(failedSteps(h), 'the steps that failed').toEqual(['say']);
    expect(h.fresh(), 'what the caller hears for the words').toEqual([]);
    await expectHeldThenSentOnce(h);
  });

  it('[T06] routing the speech throws before the resolver is asked (the view cannot be read): the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request', async () => {
    const { h, resolver, faults } = await callWithFaults();
    await removalArmed(h);
    faults.view = true;
    h.speak(WORDS);
    expect(faults.view, 'the view could not be read').toBe(false);
    await h.settle(TURN_MS);
    expect(resolver.calls(), 'the resolver was asked').toBe(0);
    expect(failedSteps(h), 'the steps that failed').toEqual(['speech']);
    await expectHeldThenSentOnce(h);
  });

  it("[T06] the turn's act throws when the answer comes: the first 1 sends nothing and has the question asked again, and only a 1 after that was heard sends one request", async () => {
    const { h, resolver, faults } = await callWithFaults();
    await removalArmed(h);
    resolver.answer = () => {
      faults.act = true;
      return Promise.resolve(TOTAL);
    };
    h.speak(WORDS);
    await h.settle(TURN_MS);
    expect(faults.act, 'the act threw').toBe(false);
    expect(failedSteps(h), 'the steps that failed').toEqual(['turn']);
    expect(h.fresh(), 'what the caller hears for the words').toEqual([]);
    await expectHeldThenSentOnce(h);
  });
});

describe('[T06] a failure counts only for the turn it happened in', () => {
  it('[T06] a message the call fails on while the model answers does not count for the turn: the answer is said, the turn is worked out, and a fresh 1 sends one request once the question that follows was heard', async () => {
    const { h, resolver } = await callWith();
    await removalArmed(h);
    resolver.answer = () => later(h, MODEL_MS, TOTAL);
    h.speak(WORDS);
    await h.settle(MODEL_MS / 2);
    h.fakes.pairing.deliver(UNREADABLE_STATUS);
    expect(failedSteps(h), 'the message failed while the model answered').toEqual(['message']);
    await h.settle(TURN_MS);
    expect(h.fresh(), 'the answer, and the question').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      QUESTION,
    ]);
    expect(failedSteps(h), 'the steps that failed').toEqual(['message']);
    expect(h.turns, 'the words reached the conversation').toHaveLength(1);
    expect(h.understood, 'the turns reported as worked out').toEqual(
      h.turns.map((spoken) => spoken.turn),
    );
    await expectSentOnceHeard(h);
    expect(h.fresh(), 'what the caller hears for the keys').not.toContain(NOT_COUNTED);
  });

  it('[T06] an earlier turn whose answer fails while the model answers a later one does not count for the later one: its answer is said, it is worked out, and a fresh 1 sends one request once the question that follows was heard', async () => {
    const { h, resolver } = await callWith();
    await removalArmed(h);
    resolver.answer = () => laterFailure(h, 2 * MODEL_MS);
    h.speak(WORDS);
    await h.settle(MODEL_MS / 2);
    resolver.answer = () => later(h, 3 * MODEL_MS, TOTAL);
    h.speak('What is the total?');
    await h.settle(TURN_MS);
    expect(failedSteps(h), 'the steps that failed').toEqual(['resolve']);
    expect(h.fresh(), 'the answer, and the question').toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
      QUESTION,
    ]);
    const [earlier, latest] = h.turns;
    if (earlier === undefined || latest === undefined) throw new Error('expected two turns');
    // The earlier turn is no longer current when its answer fails, so it is reported all the same;
    // the gate ignores it.
    expect(h.understood, 'the turns reported as worked out').toEqual([earlier.turn, latest.turn]);
    await expectSentOnceHeard(h);
    expect(h.fresh(), 'what the caller hears for the keys').not.toContain(NOT_COUNTED);
  });
});
