import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  LineIdSchema,
  RequestIdSchema,
  type Request,
  type Sku,
} from '@hear-my-cart/contracts';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { DRAFT_EXPIRY_MS, type Proposal } from '@hear-my-cart/domain/requests';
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
import type {
  Consent,
  DraftRefusal,
  LineDraftFacts,
  SubmitRefusal,
  VoiceFacades,
} from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  createCallSession,
  createConsentGate,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type Confirmation,
  type ConfirmationId,
  type ConsumedKeyResult,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type Turn,
} from '../../session/index.js';
import { sessionPrompts } from '../../templates/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import type { DraftDialog } from '../types.js';
import { WITHDRAW_OFFER_MS, createDraftDialog } from './index.js';

/* ------------------------------------------------------------------------------------------ *
 * The strict keypad check of every log line
 * ------------------------------------------------------------------------------------------ */

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

/*
 * The draft dialog on the real call session and consent gate, with a fake port, the fake
 * scheduler, the scripted playback tracker and the fake facades of one call. A small flow routes
 * the gate's reports to the dialog, as the controller does; the test acts as the controller and
 * the caller. Time moves only through the scheduler.
 */

/** How every readback of a draft ends. */
const READBACK_END = /\bAsk the cashier [^.?]*\? Please say yes to send it, or no to cancel it\.$/u;
const COFFEE_TO_ONE =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
const RICE_REMOVAL =
  'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const BREAD_REMOVAL =
  'Bread, 400 g loaf. The bill shows one loaf. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const TEA_PRICE_REVIEW =
  'Tea, 250 g box. Ask the cashier for a price review of this item? Please say yes to send it, or no to cancel it.';
const RICE_DISCOUNT_REVIEW =
  'Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it.';
const COFFEE_OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

const NOTHING_SENT = 'Nothing was sent.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
/** Said ahead of a new request read back in place of the one about the coffee. */
const COFFEE_GONE = 'Your request for instant coffee was cancelled. Nothing was sent.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
const COFFEE_CHANGED =
  'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.';
const RICE_CHANGED =
  'Rice changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.';
const EARLY = 'That key came too early, so it did not count. Nothing was sent.';
const INTERRUPTED = 'The message was interrupted, so that key did not count. Nothing was sent.';
const STOPPED =
  'That key did not count. Nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
/** What the consent gate says for a 1 that it held, before the question comes again. */
const NOT_SENT_YET = 'Nothing was sent yet. Let me ask again.';
const NOT_WITHDRAWN_YET = 'Your request was not withdrawn yet. Let me ask again.';
/*
 * The dialog by itself says how to hear the status in words that name no key, with speech on, but
 * for the refusal of a change that came by keys. Whether any other line answers a key is the
 * conversation's to know, which gives the sentence the key form then.
 */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
const NO_CHANGE = 'Nothing was sent. The bill shows two packets of instant coffee.';
const READBACK_FAILED = 'I could not read that request back. Nothing was sent.';
const KEPT = 'Your request was not withdrawn and is still open.';
const OFFER_TIMED_OUT = 'The offer to withdraw timed out. Your request was not withdrawn.';
const STATUS_CHANGED =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';
/** For a key while the offer to withdraw is read. */
const OFFER_EARLY = 'That key came too early, so it did not count. Your request was not withdrawn.';
const WITHDRAW_REFUSED =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';
const WITHDRAW_FAILED = 'Your request was not withdrawn. You can ask for its status.';
const SEND_REQUEST_OPEN =
  'A request is already open. Nothing was sent. You can ask for its status.';
const SEND_FAILED = 'Nothing was sent. You can ask for the change again.';

const toOne: Proposal = { kind: 'setQuantity', quantity: 1 };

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

interface RigOptions {
  /** Changes what the dialog is given, to make one facade answer as a test needs. */
  readonly wrap?: (fakes: FakeFacades) => VoiceFacades;
  /**
   * Changes the tracker the session asks, from the scripted one the rig keeps; `finish` and `arm`
   * still act on the scripted one.
   */
  readonly track?: (scripted: ScriptedPlaybackTracker) => PlaybackTracker;
}

interface Rig {
  readonly session: CallSession;
  readonly dialog: DraftDialog;
  readonly fakes: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly capture: LineCapture;
  readonly config: AppConfig;
  /** Every consent the session reported to the flow, oldest first. */
  readonly consents: Confirmation[];
  /** What the gate did with every key it consumed, as the session reported it, oldest first. */
  readonly keyResults: ConsumedKeyResult[];
  /** What the dialog told of the consents it was handed: whether a request was withdrawn. */
  readonly withdrawn: boolean[];
  /** The session as the flow sees it. */
  view(): FlowSession;
  /** The turn of the last final caller utterance the flow was handed. */
  lastTurn(): Turn;
  /** Every spoken line, in order. */
  spoken(): string[];
  count(line: string): number;
  press(keys: string): void;
  speak(text: string, final?: boolean): void;
  interrupt(): void;
  /** Lets due timers run, then moves time on by `ms`. */
  settle(ms?: number): Promise<void>;
  /** Runs an action as the controller does: inside a turn of the session. */
  act<T>(action: (session: FlowSession) => T): T;
  /** Proposes a change of an item's line on the bill, as the controller does. */
  propose(sku: Sku, proposal: Proposal): Result<LineDraftFacts, DraftRefusal>;
  offer(request: Request): void;
  /** Declares that the line sent last with this text finished playing. */
  finish(text: string): void;
  /** Finishes the line and lets the guard window pass: the confirmation is armed. */
  arm(text: string): Promise<void>;
  pending(): Confirmation | null;
  calls<M extends FakeFacadeCall['method']>(method: M): CallOf<M>[];
}

function rig(options: RigOptions = {}): Rig {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('draftcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const settings = config();
  const tracker = createScriptedPlaybackTracker();
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: settings.timing.modelTimeoutMs,
  });
  const fakes = createFakeFacades({ clock: scheduler, call: handle });
  const dialog = createDraftDialog({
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
  const withdrawn: boolean[] = [];
  const turns: Turn[] = [];
  let flowSession: FlowSession | null = null;
  const flow: CallFlow = {
    prompts: sessionPrompts,
    started(session) {
      flowSession = session;
    },
    key() {
      // The controller's keys are not under test.
    },
    digitsCollected() {
      // No digit entry is under test.
    },
    speech(turn) {
      // The call is still working out these words until the test says otherwise.
      turns.push(turn.turn);
    },
    consented(confirmation, session) {
      consents.push(confirmation);
      dialog.consented(confirmation, session, (went) => withdrawn.push(went));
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
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
    port,
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: settings.timing,
    tracker: options.track?.(tracker) ?? tracker,
    flow,
  });

  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    session.onMessage(message);
  };
  const spoken = (): string[] =>
    port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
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
  const finish = (text: string): void => {
    const utterance = tracker
      .sent()
      .filter((sent) => sent.text === text)
      .at(-1);
    if (utterance === undefined) throw new Error('that line was not sent');
    tracker.finish(utterance.id);
  };

  const r: Rig = {
    session,
    dialog,
    fakes,
    scheduler,
    tracker,
    capture,
    config: settings,
    consents,
    keyResults,
    withdrawn,
    view,
    lastTurn() {
      const turn = turns.at(-1);
      if (turn === undefined) throw new Error('nothing was said');
      return turn;
    },
    spoken,
    count: (line) => spoken().filter((text) => text === line).length,
    press(keys) {
      for (const digit of keys) deliver({ type: 'dtmf', digit });
    },
    speak(text, final = true) {
      deliver({ type: 'prompt', voicePrompt: text, last: final });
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
    pending: () => session.gate.pending(),
    calls: <M extends FakeFacadeCall['method']>(method: M): CallOf<M>[] =>
      fakes.calls.filter((call): call is CallOf<M> => call.method === method),
  };
  session.start();
  return r;
}

function draftOf(result: Result<LineDraftFacts, DraftRefusal>): LineDraftFacts {
  if (!result.ok) throw new Error(`expected a draft, not ${result.error}`);
  return result.value;
}

/** Sends a coffee request from two packets to one, and gives it as the cashier sees it. */
async function sendCoffee(r: Rig): Promise<Request> {
  r.propose('COF-I', toOne);
  await r.settle();
  await r.arm(COFFEE_TO_ONE);
  r.press('1');
  await r.settle();
  const sent = r.fakes.requests.sent().at(-1);
  if (sent === undefined) throw new Error('expected a request');
  return sent;
}

/** Sends a coffee request and has the cashier's screen show it: it can be withdrawn. */
async function deliveredCoffee(r: Rig): Promise<Request> {
  const sent = await sendCoffee(r);
  return r.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
}

/**
 * A rig in which the cashier can approve the open request before the call hears of it: from
 * `approve` on, the dialog reads the request as approved, at the next version, while the fake
 * announces nothing.
 */
function approvalRig(options: Pick<RigOptions, 'track'> = {}): {
  readonly r: Rig;
  readonly approve: (request: Request) => void;
} {
  let approved: Request | null = null;
  const r = rig({
    ...options,
    wrap: (fakes) => ({
      ...fakes,
      request: { ...fakes.request, open: () => approved ?? fakes.request.open() },
    }),
  });
  const approve = (request: Request): void => {
    approved = { ...request, status: 'APPROVED_PENDING', version: request.version + 1 };
  };
  return { r, approve };
}

/* ------------------------------------------------------------------------------------------ *
 * One fresh 1 sends
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a draft becomes a request only by one fresh 1 after its readback', () => {
  it('[T06] reads the draft back through the gate, and one fresh 1 sends it once with that confirmation as the consent', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    expect(r.pending()).toMatchObject({
      subject: { kind: 'draft', draftId: facts.draft.draftId },
      targetVersion: facts.draft.lineVersion,
      expiresAt: facts.draft.expiresAt,
      state: 'reading',
    });

    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle();

    const submits = r.calls('request.submit');
    expect(submits).toHaveLength(1);
    const [submit] = submits;
    expect(submit?.result.ok).toBe(true);
    expect(submit?.consent).toMatchObject({
      call: r.fakes.callHandle,
      subject: { kind: 'draft', draftId: facts.draft.draftId },
      targetVersion: facts.draft.lineVersion,
      state: 'consumed',
    });
    expect(submit?.consent.id).toBe(r.consents[0]?.id);
    expect(r.fakes.requests.sent()).toHaveLength(1);
    expect(r.fakes.draft.current()).toBeNull();
    // The request's status is the controller's to say: the dialog says nothing after a send.
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
  });

  it('[T06] a second 1, or a second report of the same consent, sends nothing more', async () => {
    const r = rig();
    await r.settle();
    await sendCoffee(r);
    r.press('1');
    await r.settle();
    const consent = r.consents[0];
    if (consent === undefined) throw new Error('expected a consent');
    r.dialog.consented(consent, r.view());
    r.dialog.confirmationEnded(consent, 'cancelled', r.view());
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
  });

  it('[T06] a 1 while the readback is playing is discarded, is answered once, and never counts later', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, EARLY]);
    expect(r.calls('request.submit')).toEqual([]);

    await r.arm(COFFEE_TO_ONE);
    expect(r.calls('request.submit')).toEqual([]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] a 1 in the guard window after the readback is discarded too', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.finish(COFFEE_TO_ONE);
    r.press('1');
    expect(r.pending()?.state).toBe('reading');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.spoken().at(-1)).toBe(EARLY);
    // The guard window has passed since: only a fresh 1 sends.
    expect(r.pending()?.state).toBe('armed');
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] a burst of keys over the readback gives one line, and a 2 right after drops it', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.press('131');
    await r.settle(r.config.timing.coalesceMs * 2);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, EARLY]);

    r.propose('RIC', { kind: 'remove' });
    await r.settle();
    r.press('1');
    r.press('2');
    await r.settle(r.config.timing.coalesceMs * 2);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, EARLY, COFFEE_GONE, RICE_REMOVAL, CANCELLED]);
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a spoken yes sends nothing, while the readback plays or once it is armed', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.speak('yes, send it');
    await r.settle(r.config.timing.alertQuietMs);
    expect(r.calls('request.submit')).toEqual([]);
    await r.arm(COFFEE_TO_ONE);
    r.speak('yes');
    r.speak('yes please send it');
    await r.settle(r.config.timing.alertQuietMs);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.pending()?.state).toBe('armed');
    expect(r.fakes.draft.current()).not.toBeNull();
  });

  it('[T06] an expired draft sends nothing: its confirmation ends at 45 seconds and says so', async () => {
    const r = rig();
    await r.settle();
    const opened = r.scheduler.now();
    const facts = draftOf(r.propose('COF-I', toOne));
    expect(DRAFT_EXPIRY_MS).toBe(45_000);
    expect(facts.draft.expiresAt).toBe(opened + DRAFT_EXPIRY_MS);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);

    await r.settle(facts.draft.expiresAt - r.scheduler.now() - 1);
    expect(r.pending()?.state).toBe('armed');
    await r.settle(1);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, TIMED_OUT]);
    // The book's own deadline ends the draft.
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.fakes.draft.current()).toBeNull();

    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a send the request service refuses is said as such, never as sent, and its draft ends', async () => {
    const answers: Result<Request, SubmitRefusal>[] = [
      err('draftExpired'),
      err('requestOpen'),
      err('targetChanged'),
    ];
    const asked: Consent[] = [];
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        request: {
          ...fakes.request,
          submit(consent) {
            asked.push(consent);
            const answer = answers.shift();
            if (answer === undefined) throw new Error('the request service failed');
            return answer;
          },
        },
      }),
    });
    await r.settle();
    const lines = [TIMED_OUT, SEND_REQUEST_OPEN, COFFEE_CHANGED, SEND_FAILED];
    const reasons: string[] = [];
    for (const line of lines) {
      const facts = draftOf(r.propose('COF-I', toOne));
      await r.settle();
      await r.arm(COFFEE_TO_ONE);
      r.press('1');
      await r.settle();
      expect(r.spoken().at(-1)).toBe(line);
      expect(r.fakes.draft.current()).toBeNull();
      const discard = r.calls('draft.discard').at(-1);
      expect(discard?.draftId).toBe(facts.draft.draftId);
      reasons.push(discard?.reason ?? 'none');
    }
    expect(asked).toHaveLength(lines.length);
    expect(reasons).toEqual(['cancelled', 'cancelled', 'targetChanged', 'cancelled']);
    expect(r.fakes.requests.sent()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * How a draft ends without consent
 * ------------------------------------------------------------------------------------------ */

describe('[T06] how a draft ends without consent', () => {
  it('[T06] 2 cancels it, while it is read and once it is armed', async () => {
    const r = rig();
    await r.settle();
    const first = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    r.press('2');
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, CANCELLED]);
    expect(r.calls('draft.discard')).toEqual([
      {
        method: 'draft.discard',
        draftId: first.draft.draftId,
        reason: 'cancelled',
        discarded: true,
      },
    ]);
    expect(r.pending()).toBeNull();

    const second = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.press('2');
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, CANCELLED, COFFEE_TO_ONE, CANCELLED]);
    expect(r.calls('draft.discard').map((call) => [call.draftId, call.reason])).toEqual([
      [first.draft.draftId, 'cancelled'],
      [second.draft.draftId, 'cancelled'],
    ]);

    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a pause ends it and discards the draft, and leaves the pause line to the pause dialog', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.act((session) => {
      session.setPaused(true);
    });
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.calls('draft.discard')).toEqual([
      { method: 'draft.discard', draftId: facts.draft.draftId, reason: 'paused', discarded: true },
    ]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a new draft for another item replaces it: the call says which request is gone, then reads the new one, and only the new draft can be sent', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    const second = draftOf(r.propose('RIC', { kind: 'remove' }));
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_GONE, RICE_REMOVAL]);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.pending()).toMatchObject({
      subject: { kind: 'draft', draftId: second.draft.draftId },
      state: 'reading',
    });

    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.submit')).toEqual([]);
    await r.arm(RICE_REMOVAL);
    r.press('1');
    await r.settle();
    const submits = r.calls('request.submit');
    expect(submits).toHaveLength(1);
    expect(submits[0]?.consent.subject).toEqual({
      kind: 'draft',
      draftId: second.draft.draftId,
    });
    expect(r.fakes.requests.sent()[0]?.kind).toBe('remove');
  });

  it('[T06] a change of its target line ends it and offers a new readback; an unrelated scan does not', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    await r.arm(COFFEE_TO_ONE);

    r.fakes.register.scan('TEA');
    await r.settle();
    expect(r.pending()?.state).toBe('armed');

    r.fakes.register.scan('COF-I');
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_CHANGED]);
    expect(r.calls('draft.discard')).toEqual([
      {
        method: 'draft.discard',
        draftId: facts.draft.draftId,
        reason: 'targetChanged',
        discarded: true,
      },
    ]);

    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    // The dialog never drafts again by itself.
    expect(r.calls('draft.create')).toHaveLength(1);
  });

  it('[T06] the removal of its target line ends it', async () => {
    const r = rig();
    await r.settle();
    r.propose('RIC', { kind: 'priceReview' });
    await r.settle();
    r.fakes.register.setQuantity('RIC', 0);
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken().at(-1)).toBe(RICE_CHANGED);
    expect(r.calls('draft.discard').map((call) => call.reason)).toEqual(['targetChanged']);
  });

  it('[T06] a change made while the view had a gap ends it once the view is whole again', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.fakes.register.setAvailability('gap');
    r.fakes.register.setQuantity('COF-I', 3);
    await r.settle();
    expect(r.pending()?.state).toBe('armed');

    r.fakes.register.setAvailability(null);
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_CHANGED]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] the view made whole again with the target line unchanged leaves it pending', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.fakes.register.setAvailability('stale');
    r.fakes.register.scan('TEA');
    r.fakes.register.setAvailability(null);
    await r.settle();
    expect(r.pending()?.state).toBe('armed');
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] the gate checks the target again at the 1, and a change it was not told of sends nothing', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.fakes.register.setAvailability('stale');
    r.fakes.register.setQuantity('COF-I', 3);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_CHANGED]);
    expect(r.calls('draft.discard')).toEqual([
      {
        method: 'draft.discard',
        draftId: facts.draft.draftId,
        reason: 'targetChanged',
        discarded: true,
      },
    ]);
  });

  it('[T06] the end of the call ends it without a word', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.act((session) => {
      session.end();
    });
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] the lane being reset ends it without a word, and a 1 then sends nothing', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.fakes.pairing.endLink('laneReset');
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    expect(r.calls('draft.discard')).toEqual([]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] the end of the link alone ends it too', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.fakes.pairing.deliver({ kind: 'link', link: null });
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
  });

  it('[T06] speech never ends it: the gate reads an interrupted readback again, three readings at most, and the draft stays', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    for (let reading = 1; reading <= MAX_INTERRUPTED_READBACKS; reading += 1) {
      r.speak('no wait');
      await r.settle(r.config.timing.alertQuietMs);
    }
    expect(r.count(COFFEE_TO_ONE)).toBe(MAX_INTERRUPTED_READBACKS);
    expect(r.spoken().at(-1)).toBe(sessionPrompts.readbackStopped());
    expect(r.pending()).toMatchObject({
      subject: { kind: 'draft', draftId: facts.draft.draftId },
      state: 'reading',
    });
    expect(r.fakes.draft.current()?.draft.draftId).toBe(facts.draft.draftId);
    expect(r.calls('draft.discard')).toEqual([]);

    // More speech reads nothing more and ends nothing.
    r.speak('no wait');
    r.interrupt();
    await r.settle(REPLAY_HOLD_LIMIT_MS);
    expect(r.count(COFFEE_TO_ONE)).toBe(MAX_INTERRUPTED_READBACKS);
    expect(r.count(sessionPrompts.readbackStopped())).toBe(1);
    expect(r.pending()?.subject).toEqual({ kind: 'draft', draftId: facts.draft.draftId });
    expect(r.calls('draft.discard')).toEqual([]);

    // 7 reads it again; a fresh 1 after that reading sends it.
    r.press('7');
    await r.settle();
    expect(r.count(COFFEE_TO_ONE)).toBe(MAX_INTERRUPTED_READBACKS + 1);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] a key while an interrupted readback waits, or after the replays stopped, is answered and sends nothing', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    r.interrupt();
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, INTERRUPTED]);
    await r.settle(REPLAY_HOLD_LIMIT_MS);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, INTERRUPTED, COFFEE_TO_ONE]);

    for (let reading = 2; reading <= MAX_INTERRUPTED_READBACKS; reading += 1) {
      r.speak('hold on');
      await r.settle(r.config.timing.alertQuietMs);
    }
    expect(r.spoken().at(-1)).toBe(sessionPrompts.readbackStopped());
    r.press('1');
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken().at(-1)).toBe(STOPPED);
    expect(r.count(STOPPED)).toBe(1);
    expect(r.calls('request.submit')).toEqual([]);

    r.press('2');
    await r.settle();
    expect(r.spoken().at(-1)).toBe(CANCELLED);
    expect(r.calls('draft.discard').map((call) => call.reason)).toEqual(['cancelled']);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Drafts that are refused, and what is read back
 * ------------------------------------------------------------------------------------------ */

describe('[F04] a change to the quantity the bill already shows', () => {
  it('[F04] two to two is a no-op: no draft, no confirmation, no card', async () => {
    const r = rig();
    await r.settle();
    expect(r.propose('COF-I', { kind: 'setQuantity', quantity: 2 })).toEqual({
      ok: false,
      error: 'noChange',
    });
    await r.settle();
    expect(r.spoken()).toEqual([NO_CHANGE]);
    expect(r.pending()).toBeNull();
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.fakes.requests.sent()).toEqual([]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    const refused = r.capture.records().filter((record) => record.event === 'draftRefused');
    expect(refused.map((record) => record.reason)).toEqual(['noChange']);
  });
});

describe('[F05] drafts the dialog refuses', () => {
  it('[F05][F08] a change while a request is open is refused with how to hear its status, in words that name no key, and no draft', async () => {
    const r = rig();
    await r.settle();
    await sendCoffee(r);
    expect(r.propose('RIC', { kind: 'remove' })).toEqual({ ok: false, error: 'requestOpen' });
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, REQUEST_OPEN]);
    expect(r.pending()).toBeNull();
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.fakes.requests.sent()).toHaveLength(1);
  });

  it('[F05][F08] the same refusal names key 6 for a change that came by keys, with no turn of speech live as it is proposed', async () => {
    const r = rig();
    await r.settle();
    await sendCoffee(r);
    r.session.turns.invalidate('newInput');
    expect(r.session.turns.current(), 'no turn of speech is live').toBeNull();
    const rice = r.fakes.register.line('RIC');
    if (rice === null) throw new Error('expected rice on the bill');
    const change = { lineId: rice.lineId, proposal: { kind: 'remove' } as const };
    expect(r.dialog.propose(change, r.view())).toEqual({ ok: false, error: 'requestOpen' });
    await r.settle();
    expect(r.spoken().at(-1)).toBe('A request is already open. Press 6 for its status.');
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.fakes.requests.sent()).toHaveLength(1);
  });

  it('[F05][F08] the same refusal names key 6 while speech is paused as it is sent, since nothing said is heard then', async () => {
    const r = rig();
    await r.settle();
    await sendCoffee(r);
    r.act((session) => {
      session.setPaused(true);
    });
    expect(r.propose('RIC', { kind: 'remove' })).toEqual({ ok: false, error: 'requestOpen' });
    await r.settle();
    expect(r.spoken().at(-1)).toBe('A request is already open. Press 6 for its status.');
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.fakes.requests.sent()).toHaveLength(1);
  });

  it('[F05] a refused change leaves the earlier draft and its confirmation as they were', async () => {
    const r = rig();
    await r.settle();
    const first = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    r.propose('COF-I', { kind: 'setQuantity', quantity: 2 });
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, NO_CHANGE]);
    expect(r.pending()?.subject).toEqual({ kind: 'draft', draftId: first.draft.draftId });
    expect(r.calls('draft.discard')).toEqual([]);
    await r.arm(COFFEE_TO_ONE);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')[0]?.consent.subject).toEqual({
      kind: 'draft',
      draftId: first.draft.draftId,
    });
  });

  it('[F05] a refusal given after the book replaced the earlier draft ends its confirmation without a word, so no 1 can fail on it', async () => {
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        draft: {
          ...fakes.draft,
          create(lineId, proposal) {
            const made = fakes.draft.create(lineId, proposal);
            if (!made.ok || proposal.kind !== 'priceReview') return made;
            // As the draft facade's last check does: the book took the new draft, which is then
            // discarded, so no draft is current.
            fakes.draft.discard(made.value.draft.draftId, 'cancelled');
            return err('unavailable');
          },
        },
      }),
    });
    await r.settle();
    const first = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    await r.arm(COFFEE_TO_ONE);

    expect(r.propose('TEA', { kind: 'priceReview' })).toEqual({ ok: false, error: 'unavailable' });
    await r.settle();
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, 'I cannot check the bill right now.']);
    expect(r.calls('draft.discard').map((call) => call.draftId)).not.toContain(first.draft.draftId);
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, 'I cannot check the bill right now.']);
  });

  it('[F05] says why each change was refused, and reads nothing back', async () => {
    const r = rig();
    await r.settle();
    const bread = r.fakes.register.line('BRD');
    if (bread === null) throw new Error('expected bread on the bill');
    r.fakes.register.setQuantity('BRD', 0);
    const refusals: [() => Result<LineDraftFacts, DraftRefusal>, DraftRefusal, string][] = [
      [
        () => r.act((s) => r.dialog.propose({ lineId: bread.lineId, proposal: toOne }, s)),
        'notOnBill',
        'Bread is not on the bill.',
      ],
      [
        () => r.propose('COF-I', { kind: 'setQuantity', quantity: 100 }),
        'quantityOutOfRange',
        'A quantity must be from zero to ninety-nine. Nothing was sent.',
      ],
    ];
    for (const [propose, reason, line] of refusals) {
      expect(propose()).toEqual({ ok: false, error: reason });
      await r.settle();
      expect(r.spoken().at(-1)).toBe(line);
    }

    const coffee = r.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('expected coffee on the bill');
    const proposeCoffee = (): Result<LineDraftFacts, DraftRefusal> =>
      r.act((s) => r.dialog.propose({ lineId: coffee.lineId, proposal: toOne }, s));

    r.fakes.register.setAvailability('stale');
    expect(proposeCoffee()).toEqual({ ok: false, error: 'unavailable' });
    await r.settle();
    expect(r.spoken().at(-1)).toBe('I cannot check the bill right now.');
    r.fakes.register.setAvailability(null);

    r.fakes.register.setState('CLOSED');
    expect(proposeCoffee()).toEqual({ ok: false, error: 'basketClosed' });
    await r.settle();
    expect(r.spoken().at(-1)).toBe('The checkout is closed. Nothing was sent.');

    r.fakes.pairing.endLink('laneCancelled');
    expect(proposeCoffee()).toEqual({ ok: false, error: 'notLinked' });
    await r.settle();
    expect(r.spoken().at(-1)).toBe('This call is not connected to a checkout. Nothing was sent.');

    expect(r.pending()).toBeNull();
    expect(r.spoken().some((text) => READBACK_END.test(text))).toBe(false);
    expect(r.calls('draft.create').every((call) => !call.result.ok)).toBe(true);
  });

  it('[F05] an unknown line is refused as not on the bill, in words the view backs', async () => {
    const r = rig();
    await r.settle();
    const lineId = LineIdSchema.parse('no-such-line');
    const result = r.act((s) => r.dialog.propose({ lineId, proposal: toOne }, s));
    expect(result).toEqual({ ok: false, error: 'notOnBill' });
    await r.settle();
    expect(r.spoken()).toEqual([NOTHING_SENT]);
  });
});

describe('[F05] the readback the gate reads', () => {
  it('[F05] states the exact item and variant, the quantities, the removal or the review type, and ends with its question and how to answer it', async () => {
    const r = rig();
    await r.settle();
    const cases: [Sku, Proposal, string][] = [
      ['COF-I', toOne, COFFEE_TO_ONE],
      ['TEA', { kind: 'priceReview' }, TEA_PRICE_REVIEW],
      ['RIC', { kind: 'discountReview' }, RICE_DISCOUNT_REVIEW],
      ['BRD', { kind: 'setQuantity', quantity: 0 }, BREAD_REMOVAL],
      ['RIC', { kind: 'remove' }, RICE_REMOVAL],
    ];
    for (const [sku, proposal, readback] of cases) {
      const facts = draftOf(r.propose(sku, proposal));
      await r.settle();
      expect(r.spoken().at(-1)).toBe(readback);
      expect(draftReadback(facts)).toBe(readback);
      expect(readback).toMatch(READBACK_END);
    }
  });

  it('[F05] every replay is rendered from the same draft facts', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.press('7');
    await r.settle();
    r.speak('pardon');
    await r.settle(r.config.timing.alertQuietMs);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_TO_ONE, COFFEE_TO_ONE]);
  });

  it('[F05] a readback that cannot be opened sends nothing, discards the draft and says so', async () => {
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        draft: {
          ...fakes.draft,
          create(lineId, proposal) {
            const made = fakes.draft.create(lineId, proposal);
            if (!made.ok || proposal.kind !== 'remove') return made;
            // An expiry the gate refuses: it cannot open this confirmation.
            return ok({ ...made.value, draft: { ...made.value.draft, expiresAt: 0.5 } });
          },
        },
      }),
    });
    await r.settle();
    const first = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    const broken = r.propose('RIC', { kind: 'remove' });
    await r.settle();
    expect(broken).toEqual({ ok: false, error: 'unavailable' });
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, READBACK_FAILED]);
    expect(r.calls('draft.discard').map((call) => call.reason)).toEqual(['cancelled']);
    // The earlier draft was replaced in the book, so its confirmation could send nothing.
    expect(r.pending()).toBeNull();
    expect(r.fakes.draft.current()).toBeNull();
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    expect(first.draft.kind).toBe('setQuantity');
  });

  it('[F05] a draft whose time is up as its readback opens is told once and never read back', async () => {
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        draft: {
          ...fakes.draft,
          create(lineId, proposal) {
            const made = fakes.draft.create(lineId, proposal);
            if (!made.ok) return made;
            const expiresAt = r.scheduler.now();
            return ok({ ...made.value, draft: { ...made.value.draft, expiresAt } });
          },
        },
      }),
    });
    await r.settle();
    const coffee = r.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('expected coffee on the bill');
    // Outside a flow step the gate's report reaches the dialog before `begin` returns.
    r.dialog.propose({ lineId: coffee.lineId, proposal: toOne }, r.view());
    await r.settle();
    expect(r.spoken()).toEqual([TIMED_OUT]);
    // Inside a flow step it reaches the dialog after.
    r.propose('COF-I', toOne);
    await r.settle();
    expect(r.spoken()).toEqual([TIMED_OUT, TIMED_OUT]);
    expect(r.pending()).toBeNull();
    expect(r.calls('request.submit')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Withdrawal
 * ------------------------------------------------------------------------------------------ */

describe('[T06] withdrawal goes through the same gate', () => {
  it('[T06] an early 1 does nothing, and a fresh 1 after the offer withdraws the request once', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER]);
    expect(r.pending()).toMatchObject({
      subject: { kind: 'withdrawal', requestId: delivered.requestId },
      targetVersion: delivered.version,
      expiresAt: r.scheduler.now() + WITHDRAW_OFFER_MS,
    });

    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken().at(-1)).toBe(OFFER_EARLY);
    expect(r.calls('request.withdraw')).toEqual([]);

    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle();
    const withdrawals = r.calls('request.withdraw');
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]?.consent).toMatchObject({
      subject: { kind: 'withdrawal', requestId: delivered.requestId },
      targetVersion: delivered.version,
      state: 'consumed',
    });
    expect(withdrawals[0]?.result.ok).toBe(true);
    expect(r.fakes.requests.sent()[0]?.status).toBe('WITHDRAWN');
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, OFFER_EARLY]);

    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toHaveLength(1);
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] 2 keeps the request, and it stays open', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.press('2');
    await r.settle();
    expect(r.spoken().at(-1)).toBe(KEPT);
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.fakes.request.open()?.requestId).toBe(delivered.requestId);
    expect(r.calls('draft.discard')).toEqual([]);
  });

  it('[T06] is offered only while the request is queued, delivered or under discussion', async () => {
    const r = rig();
    await r.settle();
    const sent = await sendCoffee(r);
    const before = r.spoken();

    const approved = r.fakes.requests.update(sent.requestId, { status: 'APPROVED_PENDING' });
    r.offer(approved);
    // A copy from before the approval, still queued, is not offered either: the open request
    // is approved now.
    r.offer(sent);
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual(before);

    const discussed = r.fakes.requests.update(sent.requestId, { status: 'DISCUSS' });
    r.offer(discussed);
    await r.settle();
    expect(r.pending()?.subject).toEqual({ kind: 'withdrawal', requestId: sent.requestId });
  });

  it('[T06] is bound to the open request as it stands, not to an older copy it was given', async () => {
    const r = rig();
    await r.settle();
    const sent = await sendCoffee(r);
    const delivered = r.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
    expect(delivered.version).toBe(sent.version + 1);

    r.offer(sent);
    await r.settle();
    expect(r.pending()).toMatchObject({
      subject: { kind: 'withdrawal', requestId: sent.requestId },
      targetVersion: delivered.version,
    });
    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle();
    const withdrawals = r.calls('request.withdraw');
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]?.consent.targetVersion).toBe(delivered.version);
    expect(withdrawals[0]?.result.ok).toBe(true);
    expect(r.fakes.requests.sent()[0]?.status).toBe('WITHDRAWN');
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toHaveLength(1);
  });

  it('[T06] a status change during the offer ends it, and a 1 then withdraws nothing', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.fakes.requests.update(delivered.requestId, { status: 'DISCUSS' });
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken().at(-1)).toBe(STATUS_CHANGED);
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toEqual([]);
  });

  it('[T06] the notice that the cashier approved the request ends the offer once, and a 1 then withdraws nothing', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);

    // An approval is not announced as a status: this notice is all the call hears of it. The
    // request stands unchanged in the fake.
    const approval = {
      kind: 'announcement',
      announcement: { kind: 'approvedWaiting', requestId: delivered.requestId },
    } as const;
    r.fakes.pairing.deliver(approval);
    await r.settle();
    expect(r.fakes.request.open()).toEqual(delivered);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);

    r.fakes.pairing.deliver(approval);
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);
    expect(r.calls('draft.discard')).toEqual([]);
  });

  it('[T06] the approval notice of another request ends nothing', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);

    r.fakes.pairing.deliver({
      kind: 'announcement',
      announcement: {
        kind: 'approvedWaiting',
        requestId: RequestIdSchema.parse('another-request'),
      },
    });
    await r.settle();
    expect(r.pending()).toMatchObject({
      subject: { kind: 'withdrawal', requestId: delivered.requestId },
      state: 'armed',
    });
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toHaveLength(1);
  });

  it('[T06] an offer is not read again once its request no longer stands as offered, even before the call hears why', async () => {
    let approved: Request | null = null;
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        request: { ...fakes.request, open: () => approved ?? fakes.request.open() },
      }),
    });
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER]);

    // The cashier approves while the offer is read, and the caller cuts in: the gate would read
    // the interrupted offer again after the quiet window.
    approved = { ...delivered, status: 'APPROVED_PENDING', version: delivered.version + 1 };
    r.speak('sorry, what');
    await r.settle(REPLAY_HOLD_LIMIT_MS);
    expect(r.count(COFFEE_OFFER)).toBe(1);
    expect(r.calls('request.withdraw')).toEqual([]);

    r.fakes.pairing.deliver({
      kind: 'announcement',
      announcement: { kind: 'approvedWaiting', requestId: delivered.requestId },
    });
    await r.settle();
    expect(r.pending()).toBeNull();
    expect(r.spoken().at(-1)).toBe(STATUS_CHANGED);
    expect(r.count(COFFEE_OFFER)).toBe(1);
    expect(r.calls('request.withdraw')).toEqual([]);
  });

  it('[T06] a 1 and a 7 after the replay of an offer rendered to no words end it once, with no line about the keys', async () => {
    const { r, approve } = approvalRig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    approve(delivered);
    r.speak('sorry, what');
    await r.settle(REPLAY_HOLD_LIMIT_MS);
    // The replay of the offer rendered to no words, and an offer gives no words to say in its
    // place: nothing was said, and the gate stays reading with no reading in flight.
    expect(r.count(COFFEE_OFFER)).toBe(1);
    expect(r.pending()?.state).toBe('reading');

    const before = r.keyResults.length;
    r.press('1');
    r.press('7');
    await r.settle(r.config.timing.coalesceMs);
    // The 1 ended the offer; the 7 found nothing pending.
    expect(r.keyResults.slice(before)).toEqual(['discarded']);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);
    expect(r.calls('request.withdraw')).toEqual([]);
  });

  it('[T06] on a tracker that cannot tell whether the offer played, a key in that window ends it before the gate re-prompts', async () => {
    let unknown = false;
    const live = createFailClosedPlaybackTracker();
    const { r, approve } = approvalRig({
      // As on a live call once `unknown` is set: no line can be shown to have finished playing.
      track: (scripted) => ({
        ...scripted,
        answer: (id) => (unknown ? live.answer(id) : scripted.answer(id)),
      }),
    });
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    unknown = true;
    approve(delivered);

    const before = r.keyResults.length;
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    // The gate re-prompted for that key; its words were dropped unsent with the offer.
    expect(r.keyResults.slice(before)).toEqual(['reprompted']);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);
    expect(r.pending()).toBeNull();
    r.press('7');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);
    expect(r.calls('request.withdraw')).toEqual([]);
  });

  it('[T06] a 7 over an armed offer whose request was approved since ends it instead of reading it again', async () => {
    const { r, approve } = approvalRig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    approve(delivered);

    const before = r.keyResults.length;
    r.press('7');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.keyResults.slice(before)).toEqual(['repeating']);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, COFFEE_OFFER, STATUS_CHANGED]);
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toEqual([]);
  });

  it('[T06] the gate checks the request again at the 1, and a change it was not told of withdraws nothing', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.fakes.requests.update(delivered.requestId, { version: delivered.version + 1 });
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.spoken().at(-1)).toBe(STATUS_CHANGED);
  });

  it('[T06] a refused or failed withdrawal says the request was not withdrawn, and never that it was', async () => {
    const asked: Consent[] = [];
    let answer: Promise<never> | null = null;
    const r = rig({
      wrap: (fakes) => ({
        ...fakes,
        request: {
          ...fakes.request,
          withdraw(consent) {
            asked.push(consent);
            return answer ?? Promise.resolve(err('notAllowed'));
          },
        },
      }),
    });
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle();
    expect(asked).toHaveLength(1);
    expect(r.spoken().at(-1)).toBe(WITHDRAW_REFUSED);

    answer = Promise.reject(new Error('lost'));
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle();
    expect(asked).toHaveLength(2);
    expect(r.spoken().at(-1)).toBe(WITHDRAW_FAILED);
  });

  it('[T06] of a consent to withdraw it tells once whether the request was withdrawn, once the answer is there, and after its own line for a refusal', async () => {
    type Answer = ReturnType<VoiceFacades['request']['withdraw']>;
    const lost = new Error('lost');
    const answers: readonly {
      readonly how: string;
      readonly answer: (real: () => Answer) => Answer;
      readonly went: boolean;
      readonly said: string | null;
      /** Whether it is told while the consent is being handled, with no answer to wait for. */
      readonly atOnce?: boolean;
    }[] = [
      { how: 'withdrawn', answer: (real) => real(), went: true, said: null },
      {
        how: 'refused',
        answer: () => Promise.resolve(err('notAllowed')),
        went: false,
        said: WITHDRAW_REFUSED,
      },
      {
        how: 'an answer that never came',
        answer: () => Promise.reject(lost),
        went: false,
        said: WITHDRAW_FAILED,
      },
      {
        how: 'a step that failed',
        answer: () => {
          throw lost;
        },
        went: false,
        said: WITHDRAW_FAILED,
        atOnce: true,
      },
    ];
    for (const { how, answer, went, said, atOnce = false } of answers) {
      const r = rig({
        wrap: (fakes) => ({
          ...fakes,
          request: {
            ...fakes.request,
            withdraw: (consent) => answer(() => fakes.request.withdraw(consent)),
          },
        }),
      });
      await r.settle();
      r.offer(await deliveredCoffee(r));
      expect(r.withdrawn, 'a consent to send is not told of').toEqual([]);
      await r.settle();
      await r.arm(COFFEE_OFFER);
      const before = r.spoken().length;
      r.press('1');
      expect(r.withdrawn, how).toEqual(atOnce ? [went] : []);
      await r.settle();
      expect(r.withdrawn, how).toEqual([went]);
      expect(r.spoken().slice(before), how).toEqual(said === null ? [] : [said]);
      await r.settle(60_000);
      expect(r.withdrawn, how).toEqual([went]);
    }
  });

  it('[T06] of a consent for which it asks for nothing it tells at once that nothing was withdrawn', async () => {
    const r = rig();
    await r.settle();
    r.offer(await deliveredCoffee(r));
    await r.settle();
    const pending = r.pending();
    if (pending === null) throw new Error('expected a confirmation');
    const told: string[] = [];
    const consent = (confirmation: Confirmation, name: string): void => {
      r.dialog.consented(confirmation, r.view(), (went) => told.push(`${name}: ${String(went)}`));
    };
    // One that the gate still holds, and one that this dialog never opened.
    consent({ ...pending, state: 'consumed' }, 'held');
    consent({ ...pending, id: 'stranger' as ConfirmationId, state: 'consumed' }, 'stranger');
    expect(told).toEqual(['held: false', 'stranger: false']);
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.pending(), 'the offer still waits').toEqual(pending);
  });

  it('[T06] an offer that times out says the request was not withdrawn', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.settle(WITHDRAW_OFFER_MS - 1);
    expect(r.pending()).not.toBeNull();
    await r.settle(1);
    expect(r.pending()).toBeNull();
    expect(r.spoken().at(-1)).toBe(OFFER_TIMED_OUT);
    expect(r.calls('request.withdraw')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A 1 while the call works out what the caller said (EC-CONS-25)
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a 1 while the call works out what the caller said', () => {
  it('[T06] is held: the gate says that nothing was sent and asks again, the dialog adds no line of its own, and a fresh 1 sends only once the question was heard again', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.speak('wait, the filter one');
    await r.settle();
    r.press('1');
    expect(r.keyResults).toEqual(['held']);
    await r.settle(r.config.timing.coalesceMs);
    const asked = [COFFEE_TO_ONE, NOT_SENT_YET, COFFEE_TO_ONE];
    expect(r.spoken()).toEqual(asked);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.pending()?.state).toBe('reading');

    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.keyResults, 'a 1 while the question is being read again').toEqual([
      'held',
      'discarded',
    ]);
    expect(r.calls('request.submit')).toEqual([]);

    await r.arm(COFFEE_TO_ONE);
    r.press('11');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.keyResults).toEqual(['held', 'discarded', 'consented']);
    expect(r.calls('request.submit')).toHaveLength(1);
    expect(r.spoken()).toEqual([...asked, EARLY]);
  });

  it.each([
    { what: 'a draft', offer: false },
    { what: 'an offer to withdraw', offer: true },
  ])(
    '[T06] $what: pressed again before the question is said again, it gets no further line, and once that is said it is told as ever that it came too early',
    async ({ offer }) => {
      const r = rig();
      await r.settle();
      if (offer) r.offer(await deliveredCoffee(r));
      else r.propose('COF-I', toOne);
      await r.settle();
      const question = offer ? COFFEE_OFFER : COFFEE_TO_ONE;
      await r.arm(question);
      r.speak('wait, the filter one');
      await r.settle();
      const before = r.spoken().length;
      const keys = r.keyResults.length;
      r.press('111');
      await r.settle(r.config.timing.coalesceMs);
      const again = [offer ? NOT_WITHDRAWN_YET : NOT_SENT_YET, question];
      expect(r.keyResults.slice(keys)).toEqual(['held', 'discarded', 'discarded']);
      expect(r.spoken().slice(before)).toEqual(again);
      expect(r.pending()).toMatchObject({ state: 'reading', interruptions: 0 });
      r.press('1');
      await r.settle(r.config.timing.coalesceMs);
      expect(r.spoken().slice(before)).toEqual([...again, offer ? OFFER_EARLY : EARLY]);
      expect(r.calls(offer ? 'request.withdraw' : 'request.submit')).toEqual([]);
      expect(r.dialog.failures?.count).toBe(0);
    },
  );

  it.each(
    [false, true].flatMap((offer) =>
      ['7', '3', '0', '#', '73'].map((digits) => ({
        what: offer ? 'an offer to withdraw' : 'a draft',
        offer,
        digits,
      })),
    ),
  )(
    '[T06] $what: $digits after a 1 that was held, before the question is said again, gets no line, and one 1 acts, once, when the question was heard',
    async ({ offer, digits }) => {
      const r = rig();
      await r.settle();
      if (offer) r.offer(await deliveredCoffee(r));
      else r.propose('COF-I', toOne);
      await r.settle();
      const question = offer ? COFFEE_OFFER : COFFEE_TO_ONE;
      const step = offer ? 'request.withdraw' : 'request.submit';
      await r.arm(question);
      r.speak('wait, the filter one');
      await r.settle();
      const before = r.spoken().length;
      const keys = r.keyResults.length;
      const acts = r.calls(step).length;
      r.press(`1${digits}`);
      await r.settle(r.config.timing.coalesceMs);
      expect(r.keyResults.slice(keys)).toEqual(['held', ...[...digits].map(() => 'discarded')]);
      expect(r.spoken().slice(before)).toEqual([
        offer ? NOT_WITHDRAWN_YET : NOT_SENT_YET,
        question,
      ]);
      expect(r.pending()).toMatchObject({ state: 'reading', interruptions: 0 });
      expect(r.calls(step)).toHaveLength(acts);
      await r.arm(question);
      r.press('1');
      await r.settle();
      expect(r.keyResults.at(-1)).toBe('consented');
      expect(r.calls(step)).toHaveLength(acts + 1);
      expect(r.dialog.failures?.count).toBe(0);
    },
  );

  it('[T06] once the call has worked out the words, a fresh 1 sends at once', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    r.speak('yes');
    await r.settle();
    r.view().gate.understood(r.lastTurn());
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.submit')).toHaveLength(1);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
  });

  it('[T06] a held 1 over the withdraw offer withdraws nothing, and only a 1 after the question was heard again does', async () => {
    const r = rig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.speak('actually no');
    await r.settle();
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.spoken().slice(-2)).toEqual([NOT_WITHDRAWN_YET, COFFEE_OFFER]);
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.pending()?.state).toBe('reading');
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toEqual([]);
    await r.arm(COFFEE_OFFER);
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toHaveLength(1);
  });

  it('[T06] a held 1 over an offer whose request was approved, before the call heard of it, ends the offer with its reason alone', async () => {
    const { r, approve } = approvalRig();
    await r.settle();
    const delivered = await deliveredCoffee(r);
    r.offer(delivered);
    await r.settle();
    await r.arm(COFFEE_OFFER);
    r.speak('actually no');
    await r.settle();
    approve(delivered);
    const before = r.spoken().length;
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    expect(r.keyResults.at(-1)).toBe('held');
    expect(r.spoken().slice(before)).toEqual([STATUS_CHANGED]);
    expect(r.pending()).toBeNull();
    r.press('1');
    await r.settle();
    expect(r.calls('request.withdraw')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Only the confirmations this dialog opened
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the dialog acts only on the confirmations it opened', () => {
  it('[T06] a consent for a confirmation opened elsewhere sends and withdraws nothing, and is not spoken about', async () => {
    const r = rig();
    await r.settle();
    const other = 'Another flow reads this back.';
    r.act((session) =>
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('other-draft') },
        targetVersion: 1,
        currentTargetVersion: () => 1,
        readback: () => other,
        expiresAt: r.scheduler.now() + DRAFT_EXPIRY_MS,
      }),
    );
    await r.settle();
    r.press('1');
    await r.settle(r.config.timing.coalesceMs);
    await r.arm(other);
    r.press('1');
    await r.settle();
    expect(r.consents).toHaveLength(1);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.calls('request.withdraw')).toEqual([]);
    expect(r.spoken()).toEqual([other]);
  });

  it('[T06] a consent or an ending reported for an unknown confirmation does nothing', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    const pending = r.pending();
    if (pending === null) throw new Error('expected a confirmation');
    const stranger: Confirmation = {
      ...pending,
      id: 'stranger' as ConfirmationId,
      state: 'consumed',
    };
    r.dialog.consented(stranger, r.view());
    r.dialog.confirmationEnded({ ...stranger, state: 'cancelled' }, 'cancelled', r.view());
    r.dialog.gateKey('held', stranger, r.view());
    await r.settle(r.config.timing.coalesceMs);
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    expect(r.pending()?.id).toBe(pending.id);
  });

  it('[T06] a report of its own confirmation that the gate did not close does nothing', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    const armed = r.pending();
    if (armed === null) throw new Error('expected a confirmation');
    // Not consumed: no consent. Still open: no ending.
    r.dialog.consented(armed, r.view());
    r.dialog.confirmationEnded(armed, 'cancelled', r.view());
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    // The gate's own consent still sends, once.
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
  });

  it('[T06] a copy of its armed confirmation marked consumed or ended, reported while the gate still holds it, does nothing', async () => {
    const r = rig();
    await r.settle();
    r.propose('COF-I', toOne);
    await r.settle();
    await r.arm(COFFEE_TO_ONE);
    const armed = r.pending();
    if (armed === null) throw new Error('expected a confirmation');
    r.dialog.consented({ ...armed, state: 'consumed' }, r.view());
    r.dialog.confirmationEnded({ ...armed, state: 'cancelled' }, 'cancelled', r.view());
    r.dialog.confirmationEnded({ ...armed, state: 'expired' }, 'expired', r.view());
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
    expect(r.calls('draft.discard')).toEqual([]);
    expect(r.spoken()).toEqual([COFFEE_TO_ONE]);
    expect(r.pending()).toMatchObject({ id: armed.id, state: 'armed' });
    // The gate's own consent still sends, once.
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toHaveLength(1);
    expect(r.calls('request.submit')[0]?.consent.id).toBe(armed.id);
  });

  it('[T06] a confirmation the gate made pending before its readback failed inside begin is ended without a word', async () => {
    const r = rig();
    await r.settle();
    const ended: string[] = [];
    let wrapped: FlowSession | null = null;
    const session = (): FlowSession => {
      if (wrapped === null) throw new Error('the session is not ready');
      return wrapped;
    };
    // A gate whose speech queue throws: `begin` fails after it made the new confirmation pending.
    const gate = createConsentGate({
      call: r.fakes.callHandle,
      clock: r.scheduler,
      scheduler: r.scheduler,
      guardMs: r.config.timing.consentGuardMs,
      quietMs: r.config.timing.alertQuietMs,
      tracker: createScriptedPlaybackTracker(),
      speech: {
        say() {
          throw new Error('the speech queue failed');
        },
        cancel() {
          // Nothing was queued.
          return false;
        },
      },
      prompts: sessionPrompts,
      effects: {
        consented(confirmation) {
          r.dialog.consented(confirmation, session());
        },
        ended(confirmation, reason) {
          ended.push(reason);
          r.dialog.confirmationEnded(confirmation, reason, session());
        },
      },
    });
    wrapped = { ...r.view(), gate };
    const coffee = r.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('expected coffee on the bill');

    const result = r.dialog.propose({ lineId: coffee.lineId, proposal: toOne }, session());
    await r.settle();
    expect(result).toEqual({ ok: false, error: 'unavailable' });
    expect(gate.pending()).toBeNull();
    expect(ended).toEqual(['replaced']);
    expect(r.spoken()).toEqual([READBACK_FAILED]);
    expect(r.calls('draft.discard').map((call) => call.reason)).toEqual(['cancelled']);
    expect(r.fakes.draft.current()).toBeNull();
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a draft whose readback another confirmation replaced ends without a word, since no key could send it', async () => {
    const r = rig();
    await r.settle();
    const facts = draftOf(r.propose('COF-I', toOne));
    await r.settle();
    const other = 'Another flow reads this back.';
    r.act((session) =>
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('other-draft') },
        targetVersion: 1,
        currentTargetVersion: () => 1,
        readback: () => other,
        expiresAt: r.scheduler.now() + DRAFT_EXPIRY_MS,
      }),
    );
    await r.settle();
    expect(r.spoken()).toEqual([COFFEE_TO_ONE, other]);
    expect(r.calls('draft.discard')).toEqual([
      {
        method: 'draft.discard',
        draftId: facts.draft.draftId,
        reason: 'cancelled',
        discarded: true,
      },
    ]);
    await r.arm(other);
    r.press('1');
    await r.settle();
    expect(r.calls('request.submit')).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A question for the cashier that the gate does not open
 * ------------------------------------------------------------------------------------------ */

describe('[T06] a question for the cashier on a call that is ending, which the gate does not open', () => {
  it('[T06] an offer of the call itself is not made: the dialog says so, so that the answer is said as it is, and nothing waits', async () => {
    const r = rig();
    await r.settle();
    const { offer } = r.dialog;
    if (offer === undefined) throw new Error('expected a dialog that can make an offer');
    r.act((session) => {
      session.end();
    });
    const made = r.act((session) => offer.open({ topic: 'itemQuestion', lineId: null }, session));
    await r.settle();
    expect(made).toBe(false);
    expect(offer.pending(r.view())).toBe(false);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([]);
    expect(r.calls('request.submit')).toEqual([]);
  });

  it('[T06] a request that the caller asked for ends there without a word, as every request does when the call ends', async () => {
    const r = rig();
    await r.settle();
    r.act((session) => {
      session.end();
    });
    const made = r.act((session) =>
      r.dialog.proposeAsk?.({ kind: 'topic', topic: { topic: 'bag', lineId: null } }, session),
    );
    await r.settle();
    expect(made?.ok).toBe(true);
    expect(r.pending()).toBeNull();
    expect(r.spoken()).toEqual([]);
    expect(r.calls('request.submit')).toEqual([]);
  });
});
