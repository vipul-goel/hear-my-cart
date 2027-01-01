/*
 * Test helpers for the composition root: the register's services composed as the app builds them,
 * on a fake clock and scheduler, with a seeded random source, captured log lines and the
 * development fault switch; the voice wiring over them, through a bus that counts the
 * subscriptions the wiring makes and a request service that records every discard of a draft the
 * wiring or a call's facades hand it, and that a test can have throw on each discard, attached to
 * a store of calls that reports the ends a test gives it, once each, as the app's store does; and
 * helpers that drive a call
 * through its own facades and a lane through the cashier's path. One timeline records, in order,
 * every message the bus delivered to the lanes and calls, and every message each call's facades
 * passed on to it. For a test of the real app, the register's services it shares on its root, and
 * a link made through them; for a solo demo, the scans that bring its bill to the sample. Nothing
 * here is used by production code.
 */
import {
  CallSidSchema,
  type CallHandle,
  type CallSid,
  type CommandResult,
  type DraftId,
  type LaneLabel,
  type Line,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestStatus,
  type Sku,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { createSeededRandom, type Result } from '@hear-my-cart/domain/kernel';
import type { DraftDiscardReason, Proposal } from '@hear-my-cart/domain/requests';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';

import { registerServicesOf } from '../register/plugin.js';
import { callHandle, laneLabel, serviceDeps } from '../services/bus/test-support.js';
import type { CallMessage, Consent, LineDraftFacts, VoiceFacades } from '../services/facade.js';
import { createFaultSwitch } from '../services/faults.js';
import type {
  CashierAction,
  EventBus,
  LaneMessage,
  RegisterServices,
  RequestService,
  RequestServiceRefusal,
  Unsubscribe,
} from '../services/ports.js';
import { createRegisterServices } from '../services/register-services.js';
import { createVoiceWiring, type VoiceWiring } from './compose.js';

export const APPLIED: CommandResult = { outcome: 'applied' };
export const LANE_A = laneLabel('Lane A');
export const LANE_B = laneLabel('Lane B');
export const CALL_A = callHandle('callera');
export const CALL_B = callHandle('callerb');
export const COFFEE: Sku = 'COF-I';
export const TEA: Sku = 'TEA';
/** An item of the catalog that the sample does not hold. */
export const FILTER_COFFEE: Sku = 'COF-F';

/* ------------------------------------------------------------------------------------------ *
 * A store of calls
 * ------------------------------------------------------------------------------------------ */

/** The voice plugin's store of calls, as the wiring receives it. */
export type CallStore = Parameters<VoiceWiring['attach']>[0];
export type EndedCall = Parameters<Parameters<CallStore['onEnded']>[0]>[0];
export type CallEndSource = EndedCall['source'];
export type AcceptedCall = Parameters<VoiceWiring['facadesFor']>[0];

export interface TestCallStore extends CallStore {
  /** A call whose socket claimed it: the store knows it until it ends. */
  connected(call: AcceptedCall): void;
  /** Errors thrown by end-of-call listeners, which the store reports and passes by. */
  readonly listenerErrors: unknown[];
}

/**
 * A store that knows only the calls a test connects. `end` reports each call to every listener
 * once, in the order they subscribed, with the source of the first signal, and a later end of the
 * same call is `already-ended`, as with the app's store. It admits and claims nothing.
 */
export function createTestCallStore(): TestCallStore {
  const live = new Map<CallSid, AcceptedCall>();
  const ended = new Set<CallSid>();
  const listeners = new Set<(call: EndedCall) => void>();
  const listenerErrors: unknown[] = [];
  const unused = (): never => {
    throw new Error('The wiring uses only the end of calls.');
  };
  return {
    admit: unused,
    claim: unused,
    counts: unused,
    listenerErrors,
    connected(call) {
      live.set(call.callSid, call);
    },
    end(callSid, source) {
      if (ended.has(callSid)) return 'already-ended';
      const call = live.get(callSid);
      if (call === undefined) return 'unknown-call';
      live.delete(callSid);
      ended.add(callSid);
      const report: EndedCall = Object.freeze({
        handle: call.handle,
        callSid,
        source,
        wasConnected: true,
      });
      for (const listener of [...listeners]) {
        try {
          listener(report);
        } catch (error: unknown) {
          listenerErrors.push(error);
        }
      }
      return 'ended';
    },
    onEnded(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** A well-formed call identifier, built at run time from one letter of the hex alphabet. */
export function callSidOf(letter: string): CallSid {
  return CallSidSchema.parse('CA' + letter.repeat(32));
}

/* ------------------------------------------------------------------------------------------ *
 * The world
 * ------------------------------------------------------------------------------------------ */

export type Entry =
  | { readonly source: 'lane'; readonly lane: LaneLabel; readonly message: LaneMessage }
  /** What the bus delivered for the call. */
  | { readonly source: 'bus'; readonly call: CallHandle; readonly message: CallMessage }
  /** What the call's facades passed on to the call. */
  | { readonly source: 'heard'; readonly call: CallHandle; readonly message: CallMessage };

/** Distributes Omit over a union, so each action keeps its own fields. */
type ActionWithout<K extends PropertyKey> = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, K>
    : never
  : never;

export interface ConnectedCall {
  readonly handle: CallHandle;
  readonly callSid: CallSid;
  readonly facades: VoiceFacades;
}

/** The bus as it is, but counting the subscriptions made through it that still stand. */
export function countingBus(bus: EventBus): {
  readonly bus: EventBus;
  readonly standing: () => number;
} {
  let standing = 0;
  function counted<A extends unknown[]>(
    subscribe: (...args: A) => Unsubscribe,
  ): (...args: A) => Unsubscribe {
    return (...args: A): Unsubscribe => {
      const unsubscribe = subscribe(...args);
      standing += 1;
      let ended = false;
      return () => {
        if (!ended) {
          ended = true;
          standing -= 1;
        }
        unsubscribe();
      };
    };
  }
  return {
    bus: Object.freeze({
      ...bus,
      subscribeLane: counted(bus.subscribeLane.bind(bus)),
      subscribeBasket: counted(bus.subscribeBasket.bind(bus)),
      subscribeCall: counted(bus.subscribeCall.bind(bus)),
    }),
    standing: () => standing,
  };
}

/** A discard of a draft handed to the request service, and what the service answered. */
export interface HandedDiscard {
  readonly scope: BasketScope;
  readonly draftId: DraftId;
  readonly reason: DraftDiscardReason;
  /** The service's answer, or `threw` when it threw. */
  readonly answer: Result<null, RequestServiceRefusal> | 'threw';
}

/** The request service as it is, but recording, in order, every discard of a draft handed to it. */
export function recordingDiscards(requests: RequestService): {
  readonly requests: RequestService;
  readonly discards: readonly HandedDiscard[];
} {
  const discards: HandedDiscard[] = [];
  return {
    requests: Object.freeze({
      ...requests,
      discardDraft(
        scope: BasketScope,
        draftId: DraftId,
        reason: DraftDiscardReason,
      ): Result<null, RequestServiceRefusal> {
        let answer: Result<null, RequestServiceRefusal>;
        try {
          answer = requests.discardDraft(scope, draftId, reason);
        } catch (error: unknown) {
          discards.push(Object.freeze({ scope, draftId, reason, answer: 'threw' }));
          throw error;
        }
        discards.push(Object.freeze({ scope, draftId, reason, answer }));
        return answer;
      },
    }),
    discards,
  };
}

/** The message of the error that `failingDiscards` throws in place of a discard. */
export const DISCARD_FAILURE = 'The request service failed to discard a draft.';

/**
 * The request service as it is, but, while `failing` answers true, every discard of a draft handed
 * to it throws, and the service itself is not asked.
 */
export function failingDiscards(requests: RequestService, failing: () => boolean): RequestService {
  return Object.freeze({
    ...requests,
    discardDraft(
      scope: BasketScope,
      draftId: DraftId,
      reason: DraftDiscardReason,
    ): Result<null, RequestServiceRefusal> {
      if (failing()) throw new Error(DISCARD_FAILURE);
      return requests.discardDraft(scope, draftId, reason);
    },
  });
}

export function createWiringWorld(seed = 21) {
  const random = createSeededRandom(seed);
  const { scheduler, capture, deps } = serviceDeps({ random });
  const faults = createFaultSwitch();
  const services: RegisterServices = createRegisterServices({ ...deps, faults });
  const store = createTestCallStore();
  // The wiring gets the same services, with a bus that counts what the wiring subscribes to and a
  // request service that records the discards of drafts handed to it, and throws on each while a
  // test has discards fail.
  const watched = countingBus(services.bus);
  let discardsFail = false;
  const recorded = recordingDiscards(failingDiscards(services.requests, () => discardsFail));
  const wiring = createVoiceWiring({
    services: () => Object.freeze({ ...services, bus: watched.bus, requests: recorded.requests }),
    scheduler,
    logger: deps.logger,
  });
  wiring.attach(store);
  const timeline: Entry[] = [];
  let consents = 0;

  /** Opens a lane through the services, watching everything delivered to its register. */
  function openLane(lane: LaneLabel): BasketScope {
    services.bus.subscribeLane(lane, (message) => {
      timeline.push({ source: 'lane', lane, message });
    });
    return services.openLane(lane);
  }

  /** A call connects: the store knows it, and the wiring gives it its facades. */
  function connect(handle: CallHandle, letter: string): ConnectedCall {
    const callSid = callSidOf(letter);
    const call: AcceptedCall = Object.freeze({ handle, callSid });
    store.connected(call);
    services.bus.subscribeCall(handle, (message) => {
      timeline.push({ source: 'bus', call: handle, message });
    });
    const facades = wiring.facadesFor(call);
    if (facades === undefined) throw new Error('expected the call to get its facades');
    facades.session.onMessage((message) => {
      timeline.push({ source: 'heard', call: handle, message });
    });
    return Object.freeze({ handle, callSid, facades });
  }

  function scope(lane: LaneLabel): BasketScope {
    const snapshot = services.store.current(lane);
    if (snapshot === null) throw new Error('expected an open lane');
    return { basketId: snapshot.basket.id, generation: snapshot.basket.generation };
  }

  function act(lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
    return services.cashier.act({ kind: 'lane', lane }, action);
  }

  /** An action for the lane's current generation. */
  function actNow(lane: LaneLabel, action: ActionWithout<'generation'>): Promise<CommandResult> {
    return act(lane, { ...action, generation: scope(lane).generation } as CashierAction);
  }

  /** Issue code, the code and the shopper's 1 through the call's facades, then the accept. */
  async function pair(lane: LaneLabel, call: ConnectedCall): Promise<void> {
    const { generation } = scope(lane);
    expect(await act(lane, { type: 'IssueCode', generation })).toEqual(APPLIED);
    const code = services.pairing.laneView(lane)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    const entered = call.facades.session.enterCode(code);
    expect(entered.ok).toBe(true);
    expect(call.facades.session.confirmLane().ok).toBe(true);
    const offer = services.pairing.laneView(lane)?.offer;
    if (offer === null || offer === undefined) throw new Error('expected an offer');
    expect(await act(lane, { type: 'AcceptPair', generation, offerId: offer.offerId })).toEqual(
      APPLIED,
    );
    expect(call.facades.session.standing()).toEqual({ state: 'linked', lane });
  }

  async function loadSample(lane: LaneLabel): Promise<void> {
    expect(await actNow(lane, { type: 'LoadSample' })).toEqual(APPLIED);
  }

  function line(lane: LaneLabel, sku: Sku): Line {
    const found = services.store
      .current(lane)
      ?.basket.lines.find((candidate) => candidate.sku === sku && candidate.quantity > 0);
    if (found === undefined) throw new Error(`expected an active ${sku} line`);
    return found;
  }

  /** The call drafts a proposal on an item's active line through its own draft facade. */
  function draft(
    call: ConnectedCall,
    lane: LaneLabel,
    sku: Sku,
    proposal: Proposal,
  ): LineDraftFacts {
    const made = call.facades.draft.create(line(lane, sku).lineId, proposal);
    if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
    return made.value;
  }

  /** A consumed confirmation of the call, as the consent gate reports one. */
  function consent(
    handle: CallHandle,
    subject: Consent['subject'],
    targetVersion: number,
  ): Consent {
    consents += 1;
    return Object.freeze({
      id: `confirmation-${String(consents)}`,
      call: handle,
      subject,
      targetVersion,
      state: 'consumed',
    });
  }

  /** The call drafts and, with a fresh consent, sends a request through its own facades. */
  function send(call: ConnectedCall, lane: LaneLabel, sku: Sku, proposal: Proposal): Request {
    const made = draft(call, lane, sku, proposal);
    const submitted = call.facades.request.submit(
      consent(call.handle, { kind: 'draft', draftId: made.draft.draftId }, made.draft.lineVersion),
    );
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  }

  /** The cashier acts on a card as it stands. */
  function onCard(
    lane: LaneLabel,
    type: 'CardRendered' | 'Discuss' | 'ApplyRequest' | 'Decline' | 'CloseReview',
    request: Request,
  ): Promise<CommandResult> {
    return act(lane, {
      type,
      generation: request.generation,
      requestId: request.requestId,
      requestVersion: request.version,
    });
  }

  function status(at: BasketScope, requestId: RequestId): RequestStatus | undefined {
    return services.requests.request(at, requestId)?.status;
  }

  function laneMessages(lane: LaneLabel, from = 0): LaneMessage[] {
    return timeline
      .slice(from)
      .flatMap((entry) => (entry.source === 'lane' && entry.lane === lane ? [entry.message] : []));
  }

  /** The cards delivered to a lane for one request, in order. */
  function cardsOf(lane: LaneLabel, requestId: RequestId, from = 0): RequestCard[] {
    return laneMessages(lane, from).flatMap((message) =>
      message.kind === 'card' && message.card.requestId === requestId ? [message.card] : [],
    );
  }

  /** What the bus delivered for the call (`bus`), or what its facades passed on (`heard`). */
  function callMessages(call: CallHandle, source: 'bus' | 'heard', from = 0): CallMessage[] {
    return timeline
      .slice(from)
      .flatMap((entry) => (entry.source === source && entry.call === call ? [entry.message] : []));
  }

  /** The call hangs up: the store hears its end from `source`. */
  function hangUp(call: ConnectedCall, source: CallEndSource = 'socket'): string {
    return store.end(call.callSid, source);
  }

  return {
    random,
    scheduler,
    capture,
    deps,
    faults,
    services,
    store,
    wiring,
    timeline,
    openLane,
    connect,
    scope,
    act,
    actNow,
    pair,
    loadSample,
    line,
    draft,
    consent,
    send,
    onCard,
    status,
    laneMessages,
    cardsOf,
    callMessages,
    hangUp,
    settle: () => scheduler.advanceByAsync(0),
    advance: (ms: number) => scheduler.advanceByAsync(ms),
    /** How many of the subscriptions the wiring made to the bus still stand. */
    wiringSubscriptions: watched.standing,
    /**
     * Every discard of a draft that the wiring or a call's facades handed the request service so
     * far, in order, with the service's answer.
     */
    discards: (): HandedDiscard[] => [...recorded.discards],
    /**
     * While `fail` is true, every discard of a draft that the wiring or a call's facades hand the
     * request service throws `DISCARD_FAILURE` before the service is asked, and is recorded with
     * the answer `threw`.
     */
    failDiscards: (fail: boolean): void => {
      discardsFail = fail;
    },
    problems: () => capture.records().filter((record) => Number(record['level']) >= 40),
    /** The teardown lines of the log, without their level, time and message. */
    teardowns: () =>
      capture
        .records()
        .filter((record) => record['event'] === 'callTornDown')
        .map((record) => ({
          call: record['call'],
          source: record['source'],
          outcome: record['outcome'],
        })),
  };
}

export type WiringWorld = ReturnType<typeof createWiringWorld>;

/**
 * Two lanes, a call linked to each through its own facades, and the sample loaded on both. Lane A
 * and call A are the subject of a test; lane B and call B are the bystanders.
 */
export async function twoLinkedLanes(world: WiringWorld) {
  const atA = world.openLane(LANE_A);
  const atB = world.openLane(LANE_B);
  const callA = world.connect(CALL_A, 'a');
  const callB = world.connect(CALL_B, 'b');
  await world.pair(LANE_A, callA);
  await world.pair(LANE_B, callB);
  await world.loadSample(LANE_A);
  await world.loadSample(LANE_B);
  return { atA, atB, callA, callB };
}

/* ------------------------------------------------------------------------------------------ *
 * The real app
 * ------------------------------------------------------------------------------------------ */

/** The register's services that a real app shares on its root, as the composition root reads them. */
export function servicesOfApp(fastify: FastifyInstance): RegisterServices {
  return registerServicesOf(fastify);
}

/**
 * Links a call to the lane's current generation through the services: the cashier's Issue code
 * and accept, and the code and the shopper's 1 for the call, as its facades would hand them on.
 */
export async function linkThroughServices(
  services: RegisterServices,
  lane: LaneLabel,
  call: CallHandle,
): Promise<void> {
  const generation = services.store.current(lane)?.basket.generation;
  if (generation === undefined) throw new Error('expected an open lane');
  const capability = { kind: 'lane', lane } as const;
  expect(await services.cashier.act(capability, { type: 'IssueCode', generation })).toEqual(
    APPLIED,
  );
  const code = services.pairing.laneView(lane)?.state.code;
  if (code === null || code === undefined) throw new Error('expected an issued code');
  expect(services.pairing.enterCode(call, code, null).ok).toBe(true);
  expect(services.pairing.shopperConfirm(call).ok).toBe(true);
  const offer = services.pairing.laneView(lane)?.offer;
  if (offer === null || offer === undefined) throw new Error('expected an offer');
  expect(
    await services.cashier.act(capability, {
      type: 'AcceptPair',
      generation,
      offerId: offer.offerId,
    }),
  ).toEqual(APPLIED);
}

/* ------------------------------------------------------------------------------------------ *
 * A solo demo
 * ------------------------------------------------------------------------------------------ */

/**
 * The simulated cashier of a call's demo scans its whole list, asked as the call's solo dialog asks
 * it: one signal for each item, until nothing is left to scan. `settle` lets each write end. The bill
 * of the demo is open before, and is the sample bill after.
 */
export async function scanWholeBill(
  { query, session }: VoiceFacades,
  settle: () => Promise<unknown>,
): Promise<void> {
  for (;;) {
    const before = query.view();
    if (!before.available) throw new Error(`expected the bill, not ${before.reason}`);
    const signalled = session.soloSignal('scanNext');
    if (!signalled.ok) {
      expect(signalled.error, 'why the scans end').toBe('allScanned');
      expect(before).toMatchObject({ mode: 'solo', state: 'SCANNING', totalPaise: 114_000 });
      return;
    }
    await settle();
    const after = query.view();
    if (!after.available || after.totalPaise <= before.totalPaise) {
      throw new Error('expected one more item on the bill');
    }
  }
}
