import {
  CallHandleSchema,
  CallSidSchema,
  VersionSchema,
  type Request,
} from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeFacades,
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
import type { DraftFacts } from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type Confirmation,
  type FlowConsentGate,
  type FlowSession,
  type ScriptedPlaybackTracker,
} from '../../session/index.js';
import { sessionPrompts } from '../../templates/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import type { DraftDialog } from '../types.js';
import { createDraftDialog } from './index.js';

/*
 * The confirmation waiting for its answer (docs/TRD.md, section 9.4; docs/EDGE_CASES.md,
 * EC-CONS-25), by the state the consent gate gives for it, and what the gate does by itself once
 * the caller has spoken. A draft whose last reading was not read, because the bill could not be
 * checked, with nothing read since, is tried again by itself, also once the replays have stopped:
 * the words for its reading are said again. A draft or an offer whose replays have stopped is not
 * read again by itself. An offer whose request no longer stands as offered ends at any key.
 *
 * The refusal of another change is said alone in each of these states: nothing of what waits.
 *
 * The draft dialog runs on the real call session and consent gate, with a fake port, the fake
 * scheduler and the fake facades of one call linked to a staffed lane, over the sample basket
 * (instant coffee two, rice one, bread one, tea one). A small flow routes the gate's reports to
 * the dialog, as the controller does; the test acts as the controller, the caller and the
 * register. Time moves only through the scheduler.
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
 * What the call says, and what the dialog gives
 * ------------------------------------------------------------------------------------------ */

/** Said in place of a reading while the bill cannot be checked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The same for a key the gate did not act on, with the keys. */
const WITHHELD_FOR_KEY =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
const COFFEE_TO_ONE =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
const COFFEE_OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const STOPPED_LINE =
  'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const OFFER_STOPPED_LINE =
  'The message was interrupted three times, so your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

const toOne: Proposal = { kind: 'setQuantity', quantity: 1 };

/** Long enough for everything said about a key or a send to be sent. */
const TURN_MS = 5_000;
/** Long enough for a line about a key to be sent: past its coalescing window. */
const LINE_MS = 1_000;

/** The state of a waiting confirmation, from the gate's snapshot alone. */
type Stage = 'armed' | 'stopped' | 'reading';

/**
 * Armed once its reading was heard to the end; stopped after three interrupted readings with none
 * in flight, since the gate then reads no more by itself; being read otherwise.
 */
function stageOf(confirmation: Confirmation): Stage {
  if (confirmation.state === 'armed') return 'armed';
  const stopped =
    confirmation.utteranceId === null && confirmation.interruptions >= MAX_INTERRUPTED_READBACKS;
  return stopped ? 'stopped' : 'reading';
}

/* ------------------------------------------------------------------------------------------ *
 * Views of the session
 * ------------------------------------------------------------------------------------------ */

/** The flow's view of the session with another gate: everything else is passed on. */
function viewWith(session: FlowSession, gate: FlowConsentGate): FlowSession {
  return Object.freeze({
    handle: session.handle,
    turns: session.turns,
    input: session.input,
    speech: session.speech,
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
}

/** Whether a stand-in gate cannot be read now. */
interface GateReads {
  fail: boolean;
}

/** The call's gate, except that `pending` throws while `reads.fail` is true. */
function gateUnreadableWhile(gate: FlowConsentGate, reads: GateReads): FlowConsentGate {
  return Object.freeze({
    begin: (request) => gate.begin(request),
    pending: () => {
      if (reads.fail) throw new Error('The gate cannot be read.');
      return gate.pending();
    },
    interrupted: (signal) => {
      gate.interrupted(signal);
    },
    end: (reason) => {
      gate.end(reason);
    },
    understood: (turn) => {
      gate.understood(turn);
    },
  });
}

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

interface Rig {
  readonly session: CallSession;
  readonly fakes: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly dialog: DraftDialog;
  /** The flow's view of the session: the one the dialog is given. */
  view(): FlowSession;
  /** Every spoken line, in order. */
  spoken(): string[];
  press(keys: string): void;
  speak(text: string): void;
  interrupt(): void;
  /** Lets due timers run, then moves time on by `ms`. */
  settle(ms?: number): Promise<void>;
  /** Runs an action as the controller does: inside a turn of the session. */
  act<T>(action: (session: FlowSession) => T): T;
  /**
   * Proposes to make the instant coffee one, as the controller does, giving the dialog the flow's
   * view of the session, or the view `through` makes of it.
   */
  proposeCoffee(through?: (session: FlowSession) => FlowSession): DraftFacts;
  offer(request: Request): void;
  /** Finishes the line sent last with this text and lets the guard window pass: armed. */
  arm(text: string): Promise<void>;
  /** Makes the call's view of the bill unavailable, or available again. */
  bill(reason: 'stale' | null): void;
  /** The pending confirmation; throws when none is pending. */
  pending(): Confirmation;
}

function rig(): Rig {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('waitingnowcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const settings = config();
  const tracker: ScriptedPlaybackTracker = createScriptedPlaybackTracker();
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: settings.timing.modelTimeoutMs,
  });
  const fakes = createFakeFacades({ clock: scheduler, call: handle, start: 'linked' });
  const dialog: DraftDialog = createDraftDialog({
    call: handle,
    config: settings,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades: fakes,
  });

  let flowSession: FlowSession | null = null;
  const flow: CallFlow = {
    prompts: sessionPrompts,
    started(session) {
      flowSession = session;
    },
    key() {
      // No key left to the call is under test.
    },
    digitsCollected() {
      // No digit entry is under test.
    },
    speech() {
      // The call is still working out these words: no answer is under test.
    },
    consented(confirmation, session) {
      dialog.consented(confirmation, session);
    },
    confirmationEnded(confirmation, reason, session) {
      dialog.confirmationEnded(confirmation, reason, session);
    },
    gateKey(result, pending, session) {
      dialog.gateKey(result, pending, session);
    },
    ended() {
      // Nothing to say once the call is over.
    },
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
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
  const view = (): FlowSession => {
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
      results.push(action(view()));
    });
    if (results.length !== 1) throw new Error('the action did not run');
    return results[0] as T;
  };

  const r: Rig = {
    session,
    fakes,
    scheduler,
    config: settings,
    dialog,
    view,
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
    proposeCoffee(through = (target: FlowSession) => target) {
      const line = fakes.register.line('COF-I');
      if (line === null) throw new Error('expected instant coffee on the bill');
      const made = act((target) =>
        dialog.propose({ lineId: line.lineId, proposal: toOne }, through(target)),
      );
      if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
      return made.value;
    },
    offer(request) {
      act((target) => {
        dialog.offerWithdrawal(request, target);
      });
    },
    async arm(text) {
      const utterance = tracker
        .sent()
        .filter((sent) => sent.text === text)
        .at(-1);
      if (utterance === undefined) throw new Error('that line was not sent');
      tracker.finish(utterance.id);
      await settle(settings.timing.consentGuardMs);
      expect(session.gate.pending()?.state, 'the confirmation').toBe('armed');
    },
    bill(reason) {
      fakes.register.setAvailability(reason);
    },
    pending() {
      const pending = session.gate.pending();
      if (pending === null) throw new Error('expected a pending confirmation');
      return pending;
    },
  };
  session.start();
  return r;
}

/** How long the gate waits after the caller cut in before it reads the request again. */
function replayWaitMs(r: Rig): number {
  return Math.max(REPLAY_HOLD_LIMIT_MS, r.config.timing.alertQuietMs);
}

/** The caller asks to make the coffee one, and its readback is sent. */
async function coffeeRead(r: Rig): Promise<void> {
  await r.settle();
  r.proposeCoffee();
  await r.settle();
  expect(r.spoken(), 'the readback').toEqual([COFFEE_TO_ONE]);
}

/**
 * The caller cuts into the reading in flight and the next two: after the third, the stopped line
 * is said, and no reading is in flight.
 */
async function replaysStop(r: Rig, reading: string): Promise<void> {
  const mark = r.spoken().length;
  for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
    r.interrupt();
    await r.settle(replayWaitMs(r));
  }
  expect(r.spoken().slice(mark), 'the replays, then the stopped line').toEqual([
    reading,
    reading,
    reading === COFFEE_OFFER ? OFFER_STOPPED_LINE : STOPPED_LINE,
  ]);
  expect(r.pending(), 'the confirmation').toMatchObject({
    state: 'reading',
    utteranceId: null,
    interruptions: MAX_INTERRUPTED_READBACKS,
  });
}

/** The bill cannot be checked from now on, and 7 gets the line said in place of its reading. */
async function sevenWithheld(r: Rig): Promise<void> {
  r.bill('stale');
  await r.settle();
  const mark = r.spoken().length;
  r.press('7');
  await r.settle();
  expect(r.spoken().slice(mark), 'what 7 says').toEqual([WITHHELD]);
  expect(r.pending().utteranceId, 'a reading in flight').toBeNull();
}

/** What the call says by itself once the caller has spoken and the wait after it has ended. */
async function saidAfterSpeech(r: Rig): Promise<string[]> {
  await r.settle();
  const mark = r.spoken().length;
  r.speak('hold on');
  await r.settle(replayWaitMs(r));
  return r.spoken().slice(mark);
}

/** The coffee request is sent and delivered, and the call offers to withdraw it: it is read. */
async function offerRead(r: Rig): Promise<Request> {
  await coffeeRead(r);
  await r.arm(COFFEE_TO_ONE);
  r.press('1');
  await r.settle();
  const sent = r.fakes.requests.sent().at(-1);
  if (sent === undefined) throw new Error('expected a request');
  const request = r.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
  await r.settle(TURN_MS);
  const mark = r.spoken().length;
  r.offer(request);
  await r.settle();
  expect(r.spoken().slice(mark), 'the offer').toEqual([COFFEE_OFFER]);
  return request;
}

/** The open request changes, and the call has not heard of it: its status stays as it was. */
function requestChanged(r: Rig, request: Request): void {
  r.fakes.requests.update(request.requestId, {
    version: VersionSchema.parse(request.version + 1),
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A draft
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a draft waiting for its answer, and what the gate does by itself once the caller has spoken', () => {
  it('[T06] cut into three times: stopped once no reading is in flight, and the gate does not read it again by itself after the caller speaks', async () => {
    const r = rig();
    await coffeeRead(r);
    await replaysStop(r, COFFEE_TO_ONE);
    expect(stageOf(r.pending()), 'the gate’s state').toBe('stopped');
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([]);
    expect(stageOf(r.pending()), 'after the caller spoke').toBe('stopped');
  });

  it('[T06] its first reading not read, as the bill could not be checked: below the limit, and the gate tries the reading again by itself after the caller speaks', async () => {
    const r = rig();
    await r.settle();
    r.proposeCoffee();
    r.bill('stale');
    await r.settle();
    expect(r.spoken(), 'the first reading').toEqual([WITHHELD]);
    expect(r.pending(), 'the confirmation').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([WITHHELD]);
  });

  it('[T06] the reading a 7 asked for after the replays stopped, not read as the bill could not be checked: at the limit, where the gate’s state alone says stopped, the gate tries the reading again by itself after the caller speaks', async () => {
    const r = rig();
    await coffeeRead(r);
    await replaysStop(r, COFFEE_TO_ONE);
    await sevenWithheld(r);
    expect(r.pending().interruptions, 'the interrupted readbacks').toBe(MAX_INTERRUPTED_READBACKS);
    expect(stageOf(r.pending()), 'the gate’s state alone').toBe('stopped');
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([WITHHELD]);
  });

  it('[T06] then, with the bill back, a reading with words: 7 reads the request, and it is armed once it was heard to the end', async () => {
    const r = rig();
    await coffeeRead(r);
    await replaysStop(r, COFFEE_TO_ONE);
    await sevenWithheld(r);
    r.bill(null);
    await r.settle();
    const mark = r.spoken().length;
    r.press('7');
    await r.settle();
    expect(r.spoken().slice(mark), 'what 7 says').toEqual([COFFEE_TO_ONE]);
    expect(stageOf(r.pending()), 'its reading playing').toBe('reading');
    await r.arm(COFFEE_TO_ONE);
    expect(stageOf(r.pending()), 'heard to the end').toBe('armed');
  });

  it('[T06] then, with the bill back, a reading with words that the caller cuts into: stopped, as the gate gives it, and the gate does not read it again by itself after the caller speaks', async () => {
    const r = rig();
    await coffeeRead(r);
    await replaysStop(r, COFFEE_TO_ONE);
    await sevenWithheld(r);
    r.bill(null);
    await r.settle();
    const mark = r.spoken().length;
    r.press('7');
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(mark), 'what 7 says, then the stopped line').toEqual([
      COFFEE_TO_ONE,
      STOPPED_LINE,
    ]);
    expect(r.pending(), 'the confirmation').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS + 1,
    });
    expect(stageOf(r.pending()), 'the reading cut into').toBe('stopped');
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([]);
    expect(stageOf(r.pending()), 'after the caller spoke').toBe('stopped');
  });

  it('[T06] its first reading not read, then three readings lost before they were sent: none of them counts, and the gate tries the reading again by itself after the caller speaks', async () => {
    const r = rig();
    await r.settle();
    r.proposeCoffee();
    r.bill('stale');
    await r.settle();
    expect(r.spoken(), 'the first reading').toEqual([WITHHELD]);
    // The caller speaks over that line; each time, a 5 just before the wait ends holds back the
    // reading the wait starts, and the caller speaks again before that reading is sent.
    r.interrupt();
    for (let lost = 1; lost <= MAX_INTERRUPTED_READBACKS; lost += 1) {
      await r.settle(replayWaitMs(r) - 200);
      r.press('5');
      await r.settle(200);
      expect(r.pending().utteranceId, 'the reading the wait started').not.toBeNull();
      r.interrupt();
      expect(r.pending(), 'the confirmation').toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 0,
      });
    }
    await r.settle(replayWaitMs(r));
    // No readback was said in this scene: the line for each 5, then the reading tried again as
    // this wait ended, each in the words said in place of a reading.
    expect(r.pending(), 'the confirmation after three losses').toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: 0,
    });
    expect(r.spoken(), 'what was said').not.toContain(COFFEE_TO_ONE);
    expect(r.spoken(), 'everything said').toEqual([
      WITHHELD,
      WITHHELD_FOR_KEY,
      WITHHELD_FOR_KEY,
      WITHHELD_FOR_KEY,
      WITHHELD,
    ]);
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([WITHHELD]);
  });

  it('[T06] the words said in place of a reading while the gate’s count could not be read: the gate tries the reading again by itself until a reading is read with words, and not after that one was cut into', async () => {
    const r = rig();
    const reads: GateReads = { fail: false };
    await r.settle();
    r.proposeCoffee((session) => viewWith(session, gateUnreadableWhile(session.gate, reads)));
    await r.settle();
    expect(r.spoken(), 'the readback').toEqual([COFFEE_TO_ONE]);
    await replaysStop(r, COFFEE_TO_ONE);
    r.bill('stale');
    await r.settle();
    reads.fail = true;
    let mark = r.spoken().length;
    r.press('7');
    await r.settle();
    reads.fail = false;
    expect(r.spoken().slice(mark), 'what 7 says').toEqual([WITHHELD]);
    expect(stageOf(r.pending()), 'the gate’s state alone').toBe('stopped');
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([WITHHELD]);

    r.bill(null);
    await r.settle();
    mark = r.spoken().length;
    r.press('7');
    await r.settle();
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(r.spoken().slice(mark), 'what 7 says, then the stopped line').toEqual([
      COFFEE_TO_ONE,
      STOPPED_LINE,
    ]);
    expect(stageOf(r.pending()), 'the reading cut into').toBe('stopped');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A withdraw offer
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a withdraw offer waiting for its answer, and what the gate does by itself once the caller has spoken', () => {
  it('[T06] cut into three times: stopped, also while the bill cannot be checked, since its readings state nothing about the bill and none is withheld; the gate does not read it again by itself after the caller speaks, and 7 reads it again', async () => {
    const r = rig();
    await offerRead(r);
    r.bill('stale');
    await r.settle();
    await replaysStop(r, COFFEE_OFFER);
    expect(stageOf(r.pending()), 'the replays stopped').toBe('stopped');
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([]);
    const mark = r.spoken().length;
    r.press('7');
    await r.settle();
    expect(r.spoken().slice(mark), 'what 7 says').toEqual([COFFEE_OFFER]);
    expect(stageOf(r.pending()), 'read again').toBe('reading');
    r.interrupt();
    await r.settle(replayWaitMs(r));
    expect(stageOf(r.pending()), 'cut into again').toBe('stopped');
  });

  it('[T06] its request changed since it was offered, before the call heard of it, where the gate says armed: any key then ends it', async () => {
    const r = rig();
    const request = await offerRead(r);
    await r.arm(COFFEE_OFFER);
    requestChanged(r, request);
    expect(r.pending().state, 'the gate’s state').toBe('armed');
    r.press('5');
    await r.settle(TURN_MS);
    expect(r.session.gate.pending(), 'the offer').toBeNull();
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The refusal of another change while one waits
 * ------------------------------------------------------------------------------------------ */

describe('[T06] another change is refused while a confirmation waits for its answer', () => {
  const STATES: readonly {
    readonly state: string;
    readonly stage: Stage;
    readonly reach: (r: Rig, reading: string) => Promise<void>;
  }[] = [
    { state: 'while it is being read', stage: 'reading', reach: () => Promise.resolve() },
    { state: 'once it was heard to its end', stage: 'armed', reach: (r, text) => r.arm(text) },
    { state: 'once its replays have stopped', stage: 'stopped', reach: replaysStop },
  ];

  it.each(STATES)(
    '[T06] a draft $state: the refusal alone, and the draft waits on as it was',
    async ({ stage, reach }) => {
      const r = rig();
      await coffeeRead(r);
      await reach(r, COFFEE_TO_ONE);
      expect(stageOf(r.pending()), 'the state of what waits').toBe(stage);
      const before = r.pending();
      const mark = r.spoken().length;
      const coffee = r.fakes.register.line('COF-I');
      if (coffee === null) throw new Error('expected instant coffee on the bill');
      const two: Proposal = { kind: 'setQuantity', quantity: 2 };
      const change = { lineId: coffee.lineId, proposal: two };
      expect(r.act((target) => r.dialog.propose(change, target))).toMatchObject({ ok: false });
      await r.settle(LINE_MS);
      expect(r.spoken().slice(mark), 'what is said').toEqual([
        'Nothing was sent. The bill shows two packets of instant coffee.',
      ]);
      expect(r.pending(), 'the draft').toEqual(before);
    },
  );

  it.each(STATES)(
    '[T06] an offer to withdraw $state: that a request is already open and how to hear its status, with no key, and the offer waits on as it was',
    async ({ stage, reach }) => {
      const r = rig();
      await offerRead(r);
      await reach(r, COFFEE_OFFER);
      expect(r.pending().subject.kind, 'what waits').toBe('withdrawal');
      expect(stageOf(r.pending()), 'the state of what waits').toBe(stage);
      const before = r.pending();
      const mark = r.spoken().length;
      const tea = r.fakes.register.line('TEA');
      if (tea === null) throw new Error('expected tea on the bill');
      const change = { lineId: tea.lineId, proposal: { kind: 'remove' } as const };
      expect(r.act((target) => r.dialog.propose(change, target))).toMatchObject({ ok: false });
      await r.settle(LINE_MS);
      expect(r.spoken().slice(mark), 'what is said').toEqual([
        'A request is already open. You can ask for its status.',
      ]);
      expect(r.pending(), 'the offer').toEqual(before);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A key the gate does not act on, after the words said in place of a reading
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the words said in place of a reading still stand after a key the gate does not act on', () => {
  it('[T06] a draft whose reading was not read at the limit: a 5 gets those words again, and the gate tries the reading again by itself after the caller speaks', async () => {
    const r = rig();
    await coffeeRead(r);
    await replaysStop(r, COFFEE_TO_ONE);
    await sevenWithheld(r);
    const spoken = r.spoken();
    r.press('5');
    await r.settle(LINE_MS);
    expect(r.spoken().slice(spoken.length), 'what a 5 gets').toEqual([WITHHELD_FOR_KEY]);
    expect(await saidAfterSpeech(r), 'said by itself after the caller spoke').toEqual([WITHHELD]);
  });
});
