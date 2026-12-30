import {
  CallHandleSchema,
  CallSidSchema,
  PLAYBACK_TRACKERS,
  type Request,
  type Sku,
} from '@hear-my-cart/contracts';
import type { Result } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacadeCall,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type { DraftFacts, DraftRefusal, VoiceFacades } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type Confirmation,
  type ConsumedKeyResult,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '../../session/index.js';
import { sessionPrompts } from '../../templates/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import type { DraftDialog } from '../types.js';
import { createDraftDialog } from './index.js';
import { READBACK_WITHHELD, READBACK_WITHHELD_WORDS } from './spoken.js';

/*
 * No readback of a draft while the call cannot check the bill. A readback states facts of the
 * bill, so while the call's view of the bill is not available (its source is stale, or its events
 * have a gap) no reading of a draft is said, however the reading starts. The caller hears one
 * fixed line in its place, which says in words how to go on, and the same line again for any key the
 * consent gate does not act on meanwhile, then with the keys as well, since it answers a key. Once
 * the bill can be checked again and the request still waits unread, such a key hears that it did not
 * count, and how to hear the request. The draft and its confirmation stay, and once
 * the view is available again a reading is said in full and the gate arms after it as always.
 *
 * The draft dialog runs on the real call session and consent gate, with a fake port, the fake
 * scheduler and the fake facades of one call over the sample basket (instant coffee two, rice one,
 * bread one, tea one). A small flow routes the gate's reports to the dialog, as the controller
 * does; the test acts as the controller, the caller and the register. Time moves only through the
 * scheduler.
 */

/* ------------------------------------------------------------------------------------------ *
 * The strict keypad check of every log line
 * ------------------------------------------------------------------------------------------ */

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

/* ------------------------------------------------------------------------------------------ *
 * What the call says
 * ------------------------------------------------------------------------------------------ */

/** Said in place of a reading while the bill cannot be checked, word for word: it names no key. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The line for a key the gate did not act on meanwhile: the same, with the keys. */
const WITHHELD_FOR_KEY =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

const COFFEE_TO_ONE =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
const RICE_REMOVAL =
  'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const TEA_PRICE_REVIEW =
  'Tea, 250 g box. Ask the cashier for a price review of this item? Please say yes to send it, or no to cancel it.';
const RICE_DISCOUNT_REVIEW =
  'Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it.';
const COFFEE_OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

const UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
const STOPPED_LINE =
  'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
/** Said ahead of a new request read back in place of the one about the coffee. */
const COFFEE_GONE = 'Your request for instant coffee was cancelled. Nothing was sent.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
const COFFEE_CHANGED =
  'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.';
const INTERRUPTED = 'The message was interrupted, so that key did not count. Nothing was sent.';
/** For a key after a reading lost before it was sent: it gives no reason and names no key. */
const NOT_COUNTED = 'That key did not count. Nothing was sent.';
const STOPPED_KEY =
  'That key did not count. Nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
/** STOPPED_KEY as it is worded while the bill cannot be checked. */
const STOPPED_KEY_WITHHELD =
  'That key did not count. Nothing was sent. Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';

const toOne: Proposal = { kind: 'setQuantity', quantity: 1 };

/** The keys the gate takes without acting on them while the last reading was not read. */
const UNACTED_KEYS = ['1', '3', '4', '5', '6', '8', '9', '0', '#'] as const;

/** Long enough for a line about a key to be sent: past its coalescing window. */
const LINE_MS = 1_000;

/** Long enough for everything said about a key to be sent. */
const TURN_MS = 5_000;

/* ------------------------------------------------------------------------------------------ *
 * The rig
 * ------------------------------------------------------------------------------------------ */

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
}

function fakePort(): FakePort {
  const sent: OutboundRelayMessage[] = [];
  let open = true;
  return {
    sent,
    get open() {
      return open;
    },
    send(message) {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    close() {
      open = false;
    },
  };
}

function config(): AppConfig {
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected a configuration');
  return loaded.config;
}

type CallOf<M extends FakeFacadeCall['method']> = Extract<FakeFacadeCall, { readonly method: M }>;

/** The playback trackers the call can run with: every one the server can be configured with. */
type TrackerName = 'scripted' | (typeof PLAYBACK_TRACKERS)[number];

const TRACKERS: readonly TrackerName[] = ['scripted', ...PLAYBACK_TRACKERS];

interface RigOptions {
  /** The tracker the session asks. Default: the scripted one, which the test drives. */
  readonly tracker?: TrackerName;
  /** How the call starts. Default: linked to a staffed lane's basket. */
  readonly start?: 'linked' | 'solo';
  /** Changes what the dialog is given, to make one facade answer as a test needs. */
  readonly wrap?: (fakes: FakeFacades) => VoiceFacades;
}

interface Rig {
  readonly session: CallSession;
  readonly fakes: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly config: AppConfig;
  /** Every consent the session reported to the flow, oldest first. */
  readonly consents: Confirmation[];
  /** What the gate did with every key it consumed, oldest first. */
  readonly keyResults: ConsumedKeyResult[];
  /** The keys the gate left to the call, oldest first. */
  readonly flowKeys: string[];
  /** Every spoken line, in order. */
  spoken(): string[];
  press(keys: string): void;
  speak(text: string): void;
  interrupt(): void;
  /** Lets due timers run, then moves time on by `ms`. */
  settle(ms?: number): Promise<void>;
  /** Runs an action as the controller does: inside a turn of the session. */
  act<T>(action: (session: FlowSession) => T): T;
  /** Proposes a change of an item's line on the bill, as the controller does. */
  propose(sku: Sku, proposal: Proposal): Result<DraftFacts, DraftRefusal>;
  offer(request: Request): void;
  /** Declares that the line sent last with this text finished playing. */
  finish(text: string): void;
  /** Finishes the line and lets the guard window pass: the confirmation is armed. */
  arm(text: string): Promise<void>;
  /** Makes the call's view of the bill unavailable for a reason, or available again. */
  view(reason: 'stale' | 'gap' | null): void;
  pending(): Confirmation | null;
  calls<M extends FakeFacadeCall['method']>(method: M): CallOf<M>[];
}

function rig(options: RigOptions = {}): Rig {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('withheldcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const settings = config();
  const scripted = createScriptedPlaybackTracker();
  const name = options.tracker ?? 'scripted';
  const tracker: PlaybackTracker =
    name === 'scripted' ? scripted : createPlaybackTracker(name, { clock: scheduler, logger });
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: settings.timing.modelTimeoutMs,
  });
  const fakes = createFakeFacades({ clock: scheduler, call: handle, start: options.start });
  const dialog: DraftDialog = createDraftDialog({
    call: handle,
    config: settings,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades: options.wrap?.(fakes) ?? fakes,
  });

  const consents: Confirmation[] = [];
  const keyResults: ConsumedKeyResult[] = [];
  const flowKeys: string[] = [];
  let flowSession: FlowSession | null = null;
  const flow: CallFlow = {
    prompts: sessionPrompts,
    started(session) {
      flowSession = session;
    },
    key(key) {
      flowKeys.push(key);
    },
    digitsCollected() {
      // No digit entry is under test.
    },
    speech() {
      // The call is still working out these words: no answer is under test.
    },
    consented(confirmation, session) {
      consents.push(confirmation);
      dialog.consented(confirmation, session);
    },
    confirmationEnded(confirmation, reason, session) {
      dialog.confirmationEnded(confirmation, reason, session);
    },
    gateKey(result, pending, session) {
      keyResults.push(result);
      dialog.gateKey(result, pending, session);
    },
    ended() {
      // Nothing to say once the call is over.
    },
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'd'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: settings.timing,
    tracker,
    flow,
  });

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    session.onMessage(message);
  };
  const flowView = (): FlowSession => {
    if (flowSession === null) throw new Error('the call has not started');
    return flowSession;
  };
  const settle = async (ms = 0): Promise<void> => {
    await scheduler.advanceByAsync(0);
    if (ms > 0) await scheduler.advanceByAsync(ms);
  };
  const act = <T>(action: (target: FlowSession) => T): T => {
    const results: T[] = [];
    session.turns.begin().act(() => {
      results.push(action(flowView()));
    });
    if (results.length !== 1) throw new Error('the action did not run');
    return results[0] as T;
  };
  const finish = (text: string): void => {
    const utterance = scripted
      .sent()
      .filter((sent) => sent.text === text)
      .at(-1);
    if (utterance === undefined) throw new Error('that line was not sent');
    scripted.finish(utterance.id);
  };

  const r: Rig = {
    session,
    fakes,
    scheduler,
    tracker: scripted,
    config: settings,
    consents,
    keyResults,
    flowKeys,
    spoken: () => port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    press(keys) {
      for (const digit of keys) deliver({ type: 'dtmf', digit });
    },
    speak(text) {
      deliver({ type: 'prompt', voicePrompt: text, last: true });
    },
    interrupt() {
      deliver({ type: 'interrupt' });
    },
    settle,
    act,
    propose(sku, proposal) {
      const line = fakes.register.line(sku);
      if (line === null) throw new Error(`expected ${sku} on the bill`);
      return act((target) => dialog.propose({ lineId: line.lineId, proposal }, target));
    },
    offer(request) {
      act((target) => {
        dialog.offerWithdrawal(request, target);
      });
    },
    finish,
    async arm(text) {
      finish(text);
      await settle(settings.timing.consentGuardMs);
      expect(session.gate.pending()?.state).toBe('armed');
    },
    view(reason) {
      fakes.register.setAvailability(reason);
    },
    pending: () => session.gate.pending(),
    calls: <M extends FakeFacadeCall['method']>(method: M): CallOf<M>[] =>
      fakes.calls.filter((call): call is CallOf<M> => call.method === method),
  };
  session.start();
  return r;
}

/** How long the gate waits after the caller cut in before it reads the request again. */
function replayWaitMs(r: Rig): number {
  return Math.max(REPLAY_HOLD_LIMIT_MS, r.config.timing.alertQuietMs);
}

function draftOf(result: Result<DraftFacts, DraftRefusal>): DraftFacts {
  if (!result.ok) throw new Error(`expected a draft, not ${result.error}`);
  return result.value;
}

/**
 * The caller asks to make the coffee one, and the view of the bill becomes unavailable before the
 * readback is sent: the line takes the reading's place. Returns the draft.
 */
async function coffeeWithheld(r: Rig, reason: 'stale' | 'gap' = 'stale'): Promise<DraftFacts> {
  await r.settle();
  const facts = draftOf(r.propose('COF-I', toOne));
  r.view(reason);
  await r.settle();
  expect(r.spoken(), 'the first reading').toEqual([WITHHELD]);
  return facts;
}

/**
 * On a call linked to a staffed lane, the caller asks to make the coffee one and hears the readback
 * to the end; then the view of the bill becomes unavailable, and 7 gets the line in place of the
 * reading it started. Returns the rig.
 */
async function coffeeHeardThenWithheld(): Promise<Rig> {
  const r = rig();
  await r.settle();
  r.propose('COF-I', toOne);
  await r.settle();
  await r.arm(COFFEE_TO_ONE);
  r.view('stale');
  await r.settle();
  r.press('7');
  await r.settle();
  expect(r.spoken(), 'the readback, then 7').toEqual([COFFEE_TO_ONE, WITHHELD]);
  expect(r.keyResults).toEqual(['repeating']);
  expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
  return r;
}

/**
 * After the line in place of the first reading, three readings in a row are lost before they were
 * sent: the caller speaks over the line; then, each time, a 5 just before the wait ends holds back
 * the reading the wait starts, and the caller speaks again before that reading is sent. Nothing
 * has been read since the line, so no message was interrupted: the count of interrupted readbacks
 * stays at zero, and the line for each 5 is the line again with its keys, said as it is sent, after
 * the reading it held back was lost.
 */
async function lostThreeTimes(r: Rig): Promise<void> {
  await coffeeWithheld(r);
  r.interrupt();
  for (let lost = 1; lost <= MAX_INTERRUPTED_READBACKS; lost += 1) {
    await r.settle(replayWaitMs(r) - 200);
    r.press('5');
    await r.settle(200);
    expect(r.pending()?.utteranceId, 'the reading the wait started').not.toBeNull();
    r.interrupt();
    expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
  }
  await r.settle(LINE_MS);
  expect(r.keyResults).toEqual(['discarded', 'discarded', 'discarded']);
  expect(r.spoken(), 'never that a message was interrupted').toEqual([
    WITHHELD,
    WITHHELD_FOR_KEY,
    WITHHELD_FOR_KEY,
    WITHHELD_FOR_KEY,
  ]);
}

/** Fails unless exactly one request was sent, and it is the coffee from two to one. */
function expectCoffeeSentOnce(r: Rig): void {
  expect(r.consents, 'consents').toHaveLength(1);
  expect(r.calls('request.submit'), 'requests sent').toHaveLength(1);
  const sent = r.fakes.requests.sent();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    lineId: r.fakes.register.line('COF-I')?.lineId,
    kind: 'setQuantity',
    proposedQuantity: 1,
  });
}

/** A change other than a quantity, and its readback on a call that can check the bill. */
interface OtherChange {
  readonly what: string;
  readonly sku: Sku;
  readonly proposal: Proposal;
  readonly readback: string;
}

const OTHER_CHANGES: readonly OtherChange[] = [
  { what: 'a removal', sku: 'RIC', proposal: { kind: 'remove' }, readback: RICE_REMOVAL },
  {
    what: 'a price review',
    sku: 'TEA',
    proposal: { kind: 'priceReview' },
    readback: TEA_PRICE_REVIEW,
  },
  {
    what: 'a discount review',
    sku: 'RIC',
    proposal: { kind: 'discountReview' },
    readback: RICE_DISCOUNT_REVIEW,
  },
];

/** One way a confirmation ends, what the call says for it, and how the draft is discarded. */
interface Ending {
  readonly name: string;
  readonly end: (r: Rig) => void | Promise<void>;
  readonly said: readonly string[];
  readonly discarded: readonly string[];
}

const ENDINGS: readonly Ending[] = [
  {
    name: '2',
    end: (r) => {
      r.press('2');
    },
    said: [CANCELLED],
    discarded: ['cancelled'],
  },
  {
    name: 'a pause',
    end: (r) => {
      r.act((session) => {
        session.gate.end('paused');
      });
    },
    said: [],
    discarded: ['paused'],
  },
  {
    name: 'a change to its line, told once the view is whole',
    end: async (r) => {
      r.fakes.register.setQuantity('COF-I', 3);
      await r.settle(TURN_MS);
      expect(r.pending(), 'the confirmation while the bill cannot be checked').not.toBeNull();
      r.view(null);
    },
    said: [COFFEE_CHANGED],
    discarded: ['targetChanged'],
  },
  {
    name: 'a new draft',
    end: (r) => {
      r.view(null);
      r.propose('RIC', { kind: 'remove' });
    },
    said: [COFFEE_GONE, RICE_REMOVAL],
    discarded: [],
  },
  {
    name: 'the end of the lane',
    end: (r) => {
      r.fakes.pairing.endLink('laneReset');
    },
    said: [],
    discarded: [],
  },
  {
    name: 'the end of the call',
    end: (r) => {
      r.act((session) => {
        session.end();
      });
    },
    said: [],
    discarded: [],
  },
];

/* ------------------------------------------------------------------------------------------ *
 * The line in place of a reading
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the line said in place of a reading while the bill cannot be checked', () => {
  it('[T13] the line is the one the dialog gives the gate for a reading it cannot read', () => {
    expect(READBACK_WITHHELD_WORDS).toBe(WITHHELD);
    expect(READBACK_WITHHELD, 'with its keys').toBe(WITHHELD_FOR_KEY);
  });

  it('[T13] [T06] the line is not a reading: heard to the end and past the guard window it arms nothing, a 1 after it sends nothing and gets the line again, and the draft and its confirmation stay', async () => {
    const r = rig();
    const facts = await coffeeWithheld(r);
    const waiting = r.pending();
    expect(waiting).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

    r.finish(WITHHELD);
    await r.settle(r.config.timing.consentGuardMs);
    expect(r.pending()?.state, 'the line heard to the end arms nothing').toBe('reading');
    r.press('1');
    await r.settle(TURN_MS);
    expect(r.keyResults).toEqual(['discarded']);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.spoken()).toEqual([WITHHELD, WITHHELD_FOR_KEY]);

    // The line again after that 1 arms nothing either.
    r.finish(WITHHELD_FOR_KEY);
    await r.settle(r.config.timing.consentGuardMs);
    r.press('1');
    await r.settle(TURN_MS);
    expect(r.consents).toEqual([]);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.pending()?.id, 'the confirmation stays').toBe(waiting?.id);
    expect(r.fakes.draft.current()?.draft.draftId, 'the draft stays').toBe(facts.draft.draftId);
  });

  it('[T13] [T06] the line is said once for each reading it replaces, the first reading, 7 and the replay after the caller cut in, as that reading, and nothing else is said in the time between: no silence and no repeat', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    const first = r.pending()?.utteranceId;
    r.view('gap');
    await r.settle();
    expect(r.spoken()).toEqual([WITHHELD]);
    expect(r.tracker.sent().map((utterance) => utterance.id)).toEqual([first]);
    await r.settle(TURN_MS * 3);
    expect(r.spoken(), 'time alone says nothing more').toEqual([WITHHELD]);

    r.press('7');
    const second = r.pending()?.utteranceId;
    await r.settle(TURN_MS);
    expect(r.spoken()).toEqual([WITHHELD, WITHHELD]);
    expect(r.tracker.sent().map((utterance) => utterance.id)).toEqual([first, second]);

    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken()).toEqual([WITHHELD, WITHHELD, WITHHELD]);
    expect(r.keyResults).toEqual(['repeating']);
  });

  it('[T13] [T06] when it cannot be told whether a reading finished, a key gets the line that playback could not be confirmed, and the reading after it is replaced by the line once the bill cannot be checked; from then on a key gets the line, never that line about playback', async () => {
    const r = rig({ tracker: 'fail-closed' });
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    r.view('stale');
    await r.settle();
    r.press('5');
    await r.settle(TURN_MS);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, UNCERTAIN, WITHHELD]);
    r.press('5');
    await r.settle(TURN_MS);
    expect(r.keyResults).toEqual(['reprompted', 'discarded']);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, UNCERTAIN, WITHHELD, WITHHELD_FOR_KEY]);
  });

  it.each(OTHER_CHANGES)(
    '[T13] [T06] $what is withheld the same way: the line takes the place of its first reading and of 7, and once the bill can be checked 7 reads it in full',
    async ({ sku, proposal, readback }) => {
      const r = rig();
      await r.settle();
      r.propose(sku, proposal);
      r.view('stale');
      await r.settle();
      r.press('7');
      await r.settle(TURN_MS);
      expect(r.spoken()).toEqual([WITHHELD, WITHHELD]);
      r.view(null);
      await r.settle();
      r.press('7');
      await r.settle();
      expect(r.spoken()).toEqual([WITHHELD, WITHHELD, readback]);
      await r.arm(readback);
      r.press('1');
      await r.settle(TURN_MS);
      expect(r.calls('request.submit')).toHaveLength(1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Lines still waiting
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a line about the request that is still waiting is dropped when a later reading starts or the request ends', () => {
  it('[T13] [T06] a line about a key still waiting when 7 starts a reading is never said after that reading: once the bill can be checked only the readback is said, and while it cannot only the line for the reading 7 started', async () => {
    const r = rig();
    await coffeeWithheld(r);
    r.press('5');
    await r.settle();
    r.view(null);
    r.press('7');
    await r.settle(TURN_MS);
    expect(r.keyResults).toEqual(['discarded', 'repeating']);
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);

    const still = rig();
    await coffeeWithheld(still);
    still.press('5');
    await still.settle();
    still.press('7');
    await still.settle(TURN_MS);
    expect(still.spoken()).toEqual([WITHHELD, WITHHELD]);
  });

  it('[T13] [T06] a line about a key still waiting when the request ends is never said: only the line that ends it, after 2 and after the end of its time, and only which request is gone and the new readback after a new draft', async () => {
    const cancelled = rig();
    await coffeeWithheld(cancelled);
    cancelled.press('5');
    await cancelled.settle();
    cancelled.press('2');
    await cancelled.settle(TURN_MS);
    expect(cancelled.spoken()).toEqual([WITHHELD, CANCELLED]);

    const expired = rig();
    const facts = await coffeeWithheld(expired);
    await expired.settle(facts.draft.expiresAt - expired.scheduler.now() - 100);
    expired.press('5');
    await expired.settle(TURN_MS);
    expect(expired.spoken()).toEqual([WITHHELD, TIMED_OUT]);

    const replaced = rig();
    await coffeeWithheld(replaced);
    replaced.view(null);
    await replaced.settle();
    replaced.press('5');
    await replaced.settle();
    replaced.propose('RIC', { kind: 'remove' });
    await replaced.settle(TURN_MS);
    expect(replaced.spoken()).toEqual([WITHHELD, COFFEE_GONE, RICE_REMOVAL]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A later reading that starts and is lost before it is sent
 * ------------------------------------------------------------------------------------------ */

describe('[T13] once a later reading has started, a key gets the line only if that reading was not read either', () => {
  it('[T13] [T06] a 1, then 7 with the caller speaking before the reading 7 started is sent: the line for the 1 is never said, and the reading lost is not counted, since nothing was read since the line said in place of the reading before it; the next 1 gets the line again, a 7 after it reads again and gets the line, and once the bill can be checked 7 reads the request in full and one fresh 1 sends it', async () => {
    const r = await coffeeHeardThenWithheld();
    const mark = r.spoken().length;

    r.press('1');
    await r.settle(200);
    r.press('7');
    // The caller speaks before the reading 7 started is sent: that reading is lost, and no message
    // was interrupted.
    r.interrupt();
    expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    await r.settle(LINE_MS);
    expect(r.spoken().slice(mark), 'nothing for the 1, and no reading').toEqual([]);

    r.press('1');
    await r.settle(LINE_MS);
    expect(r.spoken().slice(mark), 'the line again, never that a message was interrupted').toEqual([
      WITHHELD_FOR_KEY,
    ]);
    r.press('7');
    await r.settle(LINE_MS);
    expect(r.keyResults.slice(1)).toEqual(['discarded', 'repeating', 'discarded', 'repeating']);
    expect(r.spoken().slice(mark), 'the 7 reads again, and gets the line').toEqual([
      WITHHELD_FOR_KEY,
      WITHHELD,
    ]);

    // That 7 ended the wait after the caller spoke: nothing more is said by itself.
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(mark)).toEqual([WITHHELD_FOR_KEY, WITHHELD]);
    r.press('7');
    await r.settle();
    expect(r.keyResults.at(-1)).toBe('repeating');
    expect(r.spoken().slice(mark)).toEqual([WITHHELD_FOR_KEY, WITHHELD, WITHHELD]);
    expect(r.spoken(), 'never the line that a key did not count').not.toContain(NOT_COUNTED);

    r.view(null);
    await r.settle();
    r.press('7');
    await r.settle();
    expect(r.spoken().slice(mark)).toEqual([WITHHELD_FOR_KEY, WITHHELD, WITHHELD, COFFEE_TO_ONE]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });

  it('[T13] [T06] a 1, then 7, then the caller speaking 200 ms later: the line still waiting for the 1 is dropped at the 7, so the reading 7 started goes out at once, in the words of the line while the bill cannot be checked; the next 1 gets the line again, and 7 then tries the reading again, as the line says', async () => {
    const r = await coffeeHeardThenWithheld();
    const mark = r.spoken().length;

    r.press('1');
    await r.settle(200);
    r.press('7');
    await r.settle();
    expect(r.spoken().slice(mark), 'the reading 7 started, not held back').toEqual([WITHHELD]);
    await r.settle(200);
    r.interrupt();
    await r.settle(LINE_MS);
    expect(r.spoken().slice(mark), 'nothing for the 1').toEqual([WITHHELD]);
    expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

    r.press('1');
    await r.settle(LINE_MS);
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD_FOR_KEY]);
    r.press('7');
    await r.settle();
    expect(r.keyResults.slice(1)).toEqual(['discarded', 'repeating', 'discarded', 'repeating']);
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD_FOR_KEY, WITHHELD]);
  });

  it('[T13] [T06] after the caller spoke over the line, a 1 just before the wait ends, then the reading the wait starts lost to the caller’s speech before it is sent: the reading lost is not counted, since nothing was read since the line said in place of the first reading, so the line for the 1 is the line again; the next 1 gets the line again, a 7 after it reads again and gets the line, and once the bill can be checked 7 reads the request in full and one fresh 1 sends it', async () => {
    const r = rig();
    await coffeeWithheld(r);
    r.interrupt();
    expect(r.pending()?.interruptions, 'speech over the line').toBe(0);
    await r.settle(replayWaitMs(r) - 200);
    r.press('1');
    await r.settle(200);
    // The wait has ended: the gate started a reading, which waits behind the line for the 1.
    expect(r.pending()?.utteranceId).not.toBeNull();
    expect(r.spoken()).toEqual([WITHHELD]);
    // The caller speaks before that reading is sent: it is lost, and no message was interrupted.
    r.interrupt();
    expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    await r.settle(LINE_MS);
    const forKeys = [WITHHELD_FOR_KEY, WITHHELD_FOR_KEY];
    expect(r.spoken(), 'the line for the 1, and no reading').toEqual([WITHHELD, WITHHELD_FOR_KEY]);

    r.press('1');
    await r.settle(LINE_MS);
    expect(r.spoken(), 'the line again, never that a message was interrupted').toEqual([
      WITHHELD,
      ...forKeys,
    ]);
    r.press('7');
    await r.settle(LINE_MS);
    expect(r.keyResults).toEqual(['discarded', 'discarded', 'repeating']);
    expect(r.spoken(), 'the 7 reads again, and gets the line').toEqual([
      WITHHELD,
      ...forKeys,
      WITHHELD,
    ]);

    // That 7 ended the wait after the caller spoke: nothing more is said by itself.
    await r.settle(replayWaitMs(r));
    expect(r.spoken()).toEqual([WITHHELD, ...forKeys, WITHHELD]);
    r.press('7');
    await r.settle();
    expect(r.keyResults.at(-1)).toBe('repeating');
    expect(r.spoken()).toEqual([WITHHELD, ...forKeys, WITHHELD, WITHHELD]);
    expect(r.spoken(), 'never the line that a key did not count').not.toContain(NOT_COUNTED);

    r.view(null);
    await r.settle();
    r.press('7');
    await r.settle();
    expect(r.spoken()).toEqual([WITHHELD, ...forKeys, WITHHELD, WITHHELD, COFFEE_TO_ONE]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });

  it('[T13] [T06] a re-prompt also drops the line still waiting for an earlier key: the line that playback could not be confirmed and the reading after it go out at once, and nothing is said for that key', async () => {
    const r = rig({ tracker: 'fail-closed' });
    await coffeeWithheld(r);
    r.interrupt();
    await r.settle(replayWaitMs(r) - 200);
    r.press('1');
    await r.settle(200);
    expect(r.pending()?.utteranceId).not.toBeNull();
    r.press('5');
    await r.settle();
    expect(r.keyResults).toEqual(['discarded', 'reprompted']);
    expect(r.spoken()).toEqual([WITHHELD, UNCERTAIN, WITHHELD]);
    await r.settle(LINE_MS);
    expect(r.spoken(), 'nothing for the 1').toEqual([WITHHELD, UNCERTAIN, WITHHELD]);
  });

  it('[T13] [T06] readings lost before they were sent, with nothing read since the line, do not count toward the limit: after three such losses the replays have not stopped, so a key still gets the line, the hash key is not left to the call, 7 reads again and gets the line, and 2 cancels as always', async () => {
    const r = rig();
    await lostThreeTimes(r);
    r.press('5');
    await r.settle(LINE_MS);
    const forKeys = Array.from({ length: 4 }, () => WITHHELD_FOR_KEY);
    expect(r.spoken()).toEqual([WITHHELD, ...forKeys]);
    r.press('#');
    await r.settle();
    expect(r.flowKeys, 'the hash key is not left to the call').toEqual([]);
    r.press('7');
    await r.settle();
    expect(r.keyResults.slice(-3)).toEqual(['discarded', 'discarded', 'repeating']);
    // The line for the hash key was still waiting when 7 read again: it is not said after that.
    expect(r.spoken(), '7 tries the reading again, which still is not read').toEqual([
      WITHHELD,
      ...forKeys,
      WITHHELD,
    ]);
    expect(r.spoken(), 'never the line for a key after the replays stopped').not.toContain(
      STOPPED_KEY,
    );
    expect(
      r.spoken(),
      'never the line for a key after the replays stopped, as worded while the bill cannot be checked',
    ).not.toContain(STOPPED_KEY_WITHHELD);

    const cancelled = rig();
    await lostThreeTimes(cancelled);
    cancelled.press('5');
    await cancelled.settle(LINE_MS);
    cancelled.press('2');
    await cancelled.settle(TURN_MS);
    expect(cancelled.spoken()).toEqual([WITHHELD, ...forKeys, CANCELLED]);
    expect(cancelled.pending()).toBeNull();
    expect(cancelled.calls('request.submit')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Keys while the last reading was not read
 * ------------------------------------------------------------------------------------------ */

describe('[T13] keys while the last reading was not read', () => {
  it.each(TRACKERS)(
    '[T13] [T06] with the %s tracker, 7 tries the reading again: the line again while the bill cannot be checked, and the readback in full once it can',
    async (tracker) => {
      const r = rig({ tracker });
      await coffeeWithheld(r);
      r.press('7');
      await r.settle(TURN_MS);
      expect(r.spoken()).toEqual([WITHHELD, WITHHELD]);
      r.view(null);
      await r.settle();
      r.press('7');
      await r.settle(TURN_MS);
      expect(r.keyResults).toEqual(['repeating', 'repeating']);
      expect(r.spoken()).toEqual([WITHHELD, WITHHELD, COFFEE_TO_ONE]);
    },
  );

  it.each(TRACKERS)(
    '[T13] [T06] with the %s tracker, a 1 and every other digit the gate does not act on get the line again, one line for each key, never the line for an early key or an interrupted message, nor that playback could not be confirmed, and nothing is sent',
    async (tracker) => {
      const r = rig({ tracker });
      await coffeeWithheld(r);
      for (const key of UNACTED_KEYS) {
        r.press(key);
        await r.settle(LINE_MS);
      }
      expect(r.keyResults).toEqual(UNACTED_KEYS.map(() => 'discarded'));
      expect(r.spoken()).toEqual([WITHHELD, ...UNACTED_KEYS.map(() => WITHHELD_FOR_KEY)]);
      expect(r.calls('request.submit')).toEqual([]);
      expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    },
  );

  it('[T13] [T06] a burst of keys while the last reading was not read gets the line once', async () => {
    const r = rig();
    await coffeeWithheld(r);
    r.press('159');
    await r.settle(TURN_MS);
    expect(r.keyResults).toEqual(['discarded', 'discarded', 'discarded']);
    expect(r.spoken()).toEqual([WITHHELD, WITHHELD_FOR_KEY]);
  });

  it('[T13] [T06] after the replays stopped and 7 got the line, a key the gate does not act on gets the line, not the line for a key after the replays stopped, and the hash key is left to the call as after any stop', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      r.interrupt();
      await r.settle(replayWaitMs(r));
    }
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_TO_ONE, COFFEE_TO_ONE, STOPPED_LINE]);
    const mark = r.spoken().length;

    r.view('stale');
    await r.settle();
    r.press('7');
    await r.settle(TURN_MS);
    r.press('5');
    await r.settle(TURN_MS);
    expect(r.keyResults).toEqual(['repeating', 'discarded']);
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD_FOR_KEY]);
    r.press('#');
    await r.settle(TURN_MS);
    expect(r.flowKeys).toEqual(['#']);
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD_FOR_KEY]);
  });

  it('[T06] once a reading has been said in full, keys get the usual lines again: a key after that reading was cut off gets the line for an interrupted message', async () => {
    const r = rig();
    await coffeeWithheld(r);
    r.view(null);
    await r.settle();
    r.press('7');
    await r.settle();
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);
    r.interrupt();
    r.press('5');
    await r.settle(LINE_MS);
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE, INTERRUPTED]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Keys once the bill can be checked again, the request still unread
 * ------------------------------------------------------------------------------------------ */

/** For a key while the request still waits unread, though the bill can be checked: word for word. */
const UNREAD_KEY =
  'That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.';
/** The same while speech is paused. */
const UNREAD_KEY_PAUSED =
  'That key did not count. Nothing was sent. Press 7 to hear the request again, or 2 to cancel it.';
/** WITHHELD while speech is paused. */
const WITHHELD_PAUSED =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';

function setPaused(r: Rig, paused: boolean): void {
  r.act((session) => {
    session.setPaused(paused);
  });
}

/** The same as `coffeeWithheld` with speech paused before the caller asks, by key. */
async function coffeeWithheldPaused(r: Rig): Promise<void> {
  setPaused(r, true);
  r.propose('COF-I', toOne);
  r.view('stale');
  await r.settle();
  expect(r.spoken(), 'the first reading').toEqual([WITHHELD_PAUSED]);
}

/** The request waits unread and the bill can be checked again; nothing is said for that. */
async function unreadAndCheckable(r: Rig): Promise<Confirmation | null> {
  await coffeeWithheld(r);
  r.view(null);
  await r.settle();
  expect(r.spoken(), 'the view alone says nothing').toEqual([WITHHELD]);
  return r.pending();
}

/** Fails unless the request still waits unread, as it did, with nothing sent for any key. */
function expectStillUnread(r: Rig, waiting: Confirmation | null): void {
  expect(r.pending()).toMatchObject({
    id: waiting?.id,
    state: 'reading',
    utteranceId: null,
    interruptions: 0,
  });
  expect(r.consents).toEqual([]);
  expect(r.calls('request.submit')).toEqual([]);
  expect(r.calls('draft.discard')).toEqual([]);
}

describe('[T06] a key while a request waits unread, once the bill can be checked again', () => {
  it.each(TRACKERS)(
    '[T06] with the %s tracker, every key but 2 and 7 hears that it did not count and how to hear the request, never that the bill cannot be checked; nothing is read or sent for it',
    async (tracker) => {
      const r = rig({ tracker });
      const waiting = await unreadAndCheckable(r);
      for (const key of UNACTED_KEYS) {
        r.press(key);
        await r.settle(LINE_MS);
      }
      expect(r.spoken()).toEqual([WITHHELD, ...UNACTED_KEYS.map(() => UNREAD_KEY)]);
      expect(r.keyResults).toEqual(UNACTED_KEYS.map(() => 'discarded'));
      expectStillUnread(r, waiting);
    },
  );

  it('[T06] with speech paused the line has the keys alone, by the pause as it is sent and not as the key came; a pause in between ends the request, and the key gets no line', async () => {
    const r = rig();
    await coffeeWithheldPaused(r);
    r.view(null);
    await r.settle();
    const waiting = r.pending();
    r.press('5');
    await r.settle(LINE_MS);
    expect(r.spoken().slice(1)).toEqual([UNREAD_KEY_PAUSED]);
    r.press('5');
    await r.settle(200);
    setPaused(r, false);
    await r.settle(LINE_MS);
    expect(r.spoken().slice(2), 'resumed in between').toEqual([UNREAD_KEY]);
    expectStillUnread(r, waiting);
    r.press('5');
    await r.settle(200);
    setPaused(r, true);
    await r.settle(TURN_MS);
    expect(r.spoken().slice(3), 'paused in between').toEqual([]);
    expect(r.pending()).toBeNull();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] the bill as the line is sent decides: lost between the key and the line, it is the line in place of a reading; back between them, the line that the key did not count', async () => {
    for (const paused of [false, true]) {
      const lost = rig();
      await (paused ? coffeeWithheldPaused(lost) : coffeeWithheld(lost));
      lost.view(null);
      await lost.settle();
      const first = lost.pending();
      lost.press('1');
      await lost.settle(200);
      lost.view('gap');
      await lost.settle(LINE_MS);
      expect(lost.spoken().slice(1)).toEqual([paused ? WITHHELD_PAUSED : WITHHELD_FOR_KEY]);
      expectStillUnread(lost, first);

      const back = rig();
      await (paused ? coffeeWithheldPaused(back) : coffeeWithheld(back));
      const second = back.pending();
      back.press('1');
      await back.settle(200);
      back.view(null);
      await back.settle(LINE_MS);
      expect(back.spoken().slice(1)).toEqual([paused ? UNREAD_KEY_PAUSED : UNREAD_KEY]);
      expectStillUnread(back, second);
    }
  });

  it('[T06] a burst of keys gets the line once', async () => {
    const r = rig();
    const waiting = await unreadAndCheckable(r);
    r.press('159');
    await r.settle(TURN_MS);
    expect(r.spoken()).toEqual([WITHHELD, UNREAD_KEY]);
    expectStillUnread(r, waiting);
  });

  it('[T06] the line still waiting is dropped when a 7 reads the request, and when a 2 cancels it', async () => {
    const read = rig();
    await unreadAndCheckable(read);
    read.press('5');
    await read.settle(200);
    read.press('7');
    await read.settle(TURN_MS);
    expect(read.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);

    const cancelled = rig();
    await unreadAndCheckable(cancelled);
    cancelled.press('5');
    await cancelled.settle(200);
    cancelled.press('2');
    await cancelled.settle(TURN_MS);
    expect(cancelled.spoken()).toEqual([WITHHELD, CANCELLED]);
    expect(cancelled.calls('request.submit')).toEqual([]);
  });

  it('[T06] the 7 that the line names reads the request, and only a fresh 1 after that reading sends it, once', async () => {
    const r = rig();
    await unreadAndCheckable(r);
    r.press('1');
    await r.settle(LINE_MS);
    r.finish(UNREAD_KEY);
    await r.settle(r.config.timing.consentGuardMs);
    expect(r.pending()?.state, 'the line heard to its end arms nothing').toBe('reading');
    r.press('7');
    await r.settle();
    expect(r.spoken()).toEqual([WITHHELD, UNREAD_KEY, COFFEE_TO_ONE]);
    expect(r.calls('request.submit')).toEqual([]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });

  it('[T06] the look at the bill as the line is sent can end the request, whose item changed meanwhile: then the key gets no line, only that the item changed', async () => {
    let heal: (() => void) | null = null;
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        query: {
          ...fakes.query,
          view: () => {
            const step = heal;
            heal = null;
            step?.();
            return fakes.query.view();
          },
        },
      }),
    });
    await coffeeWithheld(r, 'gap');
    r.fakes.register.setQuantity('COF-I', 3);
    await r.settle();
    r.press('5');
    await r.settle(200);
    expect(r.pending(), 'it still waits as the key comes').not.toBeNull();
    heal = () => {
      r.view(null);
    };
    await r.settle(TURN_MS);
    expect(heal, 'the bill was looked at').toBeNull();
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_CHANGED]);
    expect(r.pending()).toBeNull();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] also once the replays have stopped and a 7 was not read', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      r.interrupt();
      await r.settle(replayWaitMs(r));
    }
    r.view('stale');
    r.press('7');
    await r.settle(TURN_MS);
    r.view(null);
    const mark = r.spoken().length;
    r.press('5');
    await r.settle(TURN_MS);
    expect(r.spoken().slice(mark)).toEqual([UNREAD_KEY]);
    expect(r.calls('request.submit')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The draft stays, and ends only as it always does
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the draft and its confirmation stay while the last reading was not read', () => {
  it('[T13] [T06] keys, the caller’s speech and time leave the draft and its confirmation as they were until the end of its time, which ends it as always', async () => {
    const r = rig();
    const facts = await coffeeWithheld(r);
    const waiting = r.pending();
    for (const key of ['1', '5', '#']) {
      r.press(key);
      await r.settle(LINE_MS);
    }
    r.speak('what is the total');
    await r.settle(replayWaitMs(r));
    r.interrupt();
    await r.settle(replayWaitMs(r));
    await r.settle(facts.draft.expiresAt - r.scheduler.now() - 1);
    expect(r.pending()).toMatchObject({
      id: waiting?.id,
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });
    expect(r.fakes.draft.current()?.draft.draftId).toBe(facts.draft.draftId);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.calls('request.submit')).toEqual([]);

    const mark = r.spoken().length;
    await r.settle(1);
    expect(r.pending()).toBeNull();
    expect(r.spoken().slice(mark)).toEqual([TIMED_OUT]);
  });

  it.each(ENDINGS)(
    '[T13] [T06] it ends as always by $name, and a 1 after it sends nothing',
    async ({ end, said, discarded }) => {
      const r = rig();
      const facts = await coffeeWithheld(r);
      await end(r);
      await r.settle(TURN_MS);
      expect(r.spoken()).toEqual([WITHHELD, ...said]);
      const coffee = r.pending();
      expect(
        coffee === null ||
          coffee.subject.kind !== 'draft' ||
          coffee.subject.draftId !== facts.draft.draftId,
      ).toBe(true);
      expect(
        r
          .calls('draft.discard')
          .filter((call) => call.draftId === facts.draft.draftId)
          .map((call) => call.reason),
      ).toEqual(discarded);
      r.press('1');
      await r.settle(TURN_MS);
      expect(r.calls('request.submit')).toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Read in full again
 * ------------------------------------------------------------------------------------------ */

describe('[T13] once the bill can be checked again', () => {
  it('[T13] [T06] with the line unchanged, 7 reads the request in full, the gate arms after that reading, and one fresh 1 sends exactly one request', async () => {
    const r = rig();
    await coffeeWithheld(r);
    r.view(null);
    await r.settle();
    expect(r.spoken(), 'the view alone says nothing').toEqual([WITHHELD]);
    r.press('7');
    await r.settle();
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);
  });

  it('[T13] [T06] with the line unchanged, the replay after the caller cut in reads the request in full, and one fresh 1 after it sends exactly one request', async () => {
    const r = rig();
    await coffeeWithheld(r, 'gap');
    r.view(null);
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken()).toEqual([WITHHELD, COFFEE_TO_ONE]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });

  it('[T13] [T06] a reading whose look at the bill makes the view whole and finds the line changed is not read: only the line that the item changed is said, and the request has ended', async () => {
    let heal: (() => void) | null = null;
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        query: {
          ...fakes.query,
          view: () => {
            const step = heal;
            heal = null;
            step?.();
            return fakes.query.view();
          },
        },
      }),
    });
    await r.settle();
    r.propose('COF-I', toOne);
    r.view('gap');
    r.fakes.register.setQuantity('COF-I', 3);
    heal = () => {
      r.view(null);
    };
    await r.settle(TURN_MS);
    expect(r.spoken()).toEqual([COFFEE_CHANGED]);
    expect(r.pending()).toBeNull();
    r.press('1');
    await r.settle(TURN_MS);
    expect(r.calls('request.submit')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Interruptions
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a reading that was not read is not an interrupted readback', () => {
  it('[T13] [T06] neither the reading that was not read nor four utterances of the caller’s count as interrupted readbacks: the count stays at zero, the reading is tried again after each, and no line says a message was interrupted', async () => {
    const r = rig();
    await coffeeWithheld(r);
    for (let count = 0; count <= MAX_INTERRUPTED_READBACKS; count += 1) {
      r.interrupt();
      await r.settle(replayWaitMs(r));
    }
    expect(r.pending()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    expect(r.spoken()).toEqual([WITHHELD, WITHHELD, WITHHELD, WITHHELD, WITHHELD]);
  });

  it('[T13] [T06] with two readbacks already cut off, a replay that was not read and three more utterances leave the count at two: the replays never stop, and once the bill can be checked the replay is read in full and one fresh 1 sends', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    r.interrupt();
    r.view('stale');
    await r.settle(replayWaitMs(r));
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_TO_ONE, WITHHELD]);
    expect(r.pending()?.interruptions).toBe(2);

    for (let count = 0; count < 3; count += 1) {
      r.interrupt();
      await r.settle(replayWaitMs(r));
    }
    expect(r.pending()).toMatchObject({ utteranceId: null, interruptions: 2 });
    expect(r.spoken().slice(2)).toEqual([WITHHELD, WITHHELD, WITHHELD, WITHHELD]);

    r.view(null);
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(6)).toEqual([COFFEE_TO_ONE]);
    expect(r.pending()?.interruptions).toBe(2);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });

  it('[T13] [T06] once the replays have stopped, 7 got the line and the caller spoke: the reading is tried again after the caller spoke, the call does not say again that the message was interrupted three times, and once the bill can be checked one fresh 1 sends', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      r.interrupt();
      await r.settle(replayWaitMs(r));
    }
    const mark = r.spoken().length;
    r.view('stale');
    await r.settle();
    r.press('7');
    await r.settle(TURN_MS);
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD]);
    expect(r.pending()?.interruptions).toBe(MAX_INTERRUPTED_READBACKS);

    r.view(null);
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(mark)).toEqual([WITHHELD, WITHHELD, COFFEE_TO_ONE]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle(TURN_MS);
    expectCoffeeSentOnce(r);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What is read as before
 * ------------------------------------------------------------------------------------------ */

describe('[T13] what is read as before while the bill cannot be checked, and a solo call', () => {
  it('[T13] [T06] a withdraw offer states nothing about the bill: made while the view was whole and read after it went stale, it is read in its own words, the gate arms after it, and a fresh 1 withdraws once', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle();
    const sent = r.fakes.requests.sent().at(-1);
    if (sent === undefined) throw new Error('expected a request');
    const request = r.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
    await r.settle(TURN_MS);

    const mark = r.spoken().length;
    r.offer(request);
    r.view('stale');
    await r.settle();
    expect(r.spoken().slice(mark)).toEqual([COFFEE_OFFER]);
    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle(TURN_MS);
    expect(r.calls('request.withdraw')).toHaveLength(1);
    expect(r.spoken().slice(mark)).toEqual([COFFEE_OFFER]);
  });

  it('[T13] [T06] a solo call is never affected: its view of the bill is available, so the first reading, 7 and the replay after the caller cut in are each read in full, nothing is said in their place, and one fresh 1 sends', async () => {
    const r = rig({ start: 'solo' });
    await r.settle();
    const readback = draftReadback(draftOf(r.propose('RIC', { kind: 'remove' })));
    await r.settle();
    expect(r.spoken()).toEqual([readback]);
    await r.arm(readback);
    r.press('7');
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken()).toEqual([readback, readback, readback]);
    await r.arm(readback);
    r.press('1');
    await r.settle(TURN_MS);
    expect(r.calls('request.submit')).toHaveLength(1);
    expect(r.spoken()).not.toContain(WITHHELD);
    expect(r.spoken()).not.toContain(WITHHELD_FOR_KEY);
  });
});
