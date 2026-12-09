/*
 * A bench for the register core: the real bus, store, request service and cashier adapter on a fake
 * clock and scheduler, a fault switch that counts how often it is read, and a pairing double that
 * records every call. One timeline records, in order, every message delivered to the lanes and
 * calls the bench watches and every call made to pairing, so a test can check the order of a
 * serial step. Nothing here is used by production code.
 */
import type {
  CallHandle,
  CommandResult,
  Event,
  LaneLabel,
  Line,
  Request,
  RequestCard,
  RequestId,
} from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import { err, ok } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { expect } from 'vitest';

import { createEventBus } from '../bus/index.js';
import {
  callHandle,
  countingRandom,
  laneLabel,
  serviceDeps,
  testCatalog,
} from '../bus/test-support.js';
import { createFaultSwitch } from '../faults.js';
import type {
  CallMessage,
  CashierAction,
  FaultSwitch,
  LaneMessage,
  PairingService,
  PairingServiceRefusal,
  PairingStepResult,
} from '../ports.js';
import { createRegisterCore } from './index.js';

export { callHandle, laneLabel };

export const LANE_A = laneLabel('Lane A');
export const LANE_B = laneLabel('Lane B');
export const COFFEE = 'COF-I';
export const RICE = 'RIC';
export const BREAD = 'BRD';
export const TEA = 'TEA';

/** The pairing methods that take a step and answer with a result. */
type PairingStep = {
  [K in keyof PairingService]: PairingService[K] extends (...args: never[]) => PairingStepResult
    ? K
    : never;
}[keyof PairingService];

export type TimelineEntry =
  | { readonly source: 'lane'; readonly lane: LaneLabel; readonly message: LaneMessage }
  | { readonly source: 'call'; readonly callHandle: CallHandle; readonly message: CallMessage }
  | { readonly source: 'pairing'; readonly method: keyof PairingService; readonly args: unknown[] };

export interface PairingDouble extends PairingService {
  /** Every call made to pairing, in order. */
  readonly calls: { readonly method: keyof PairingService; readonly args: unknown[] }[];
  /** What a step method answers from now on: success, or this refusal. */
  answer(method: PairingStep, refusal: PairingServiceRefusal | null): void;
  /** Makes a step method throw this error from now on, or stop throwing (null). */
  throwOn(method: PairingStep, error: Error | null): void;
}

/** A pairing service that records each call, its arguments and their order. */
export function createPairingDouble(timeline: TimelineEntry[]): PairingDouble {
  const calls: { readonly method: keyof PairingService; readonly args: unknown[] }[] = [];
  const answers = new Map<PairingStep, PairingServiceRefusal>();
  const failures = new Map<PairingStep, Error>();
  const record = (method: keyof PairingService, args: unknown[]): void => {
    calls.push({ method, args });
    timeline.push({ source: 'pairing', method, args });
  };
  const stepMethod =
    (method: PairingStep) =>
    (...args: unknown[]): PairingStepResult => {
      record(method, args);
      const failure = failures.get(method);
      if (failure !== undefined) throw failure;
      const refusal = answers.get(method);
      return refusal === undefined ? ok(null) : err(refusal);
    };
  const unused = (method: keyof PairingService) => (): never => {
    throw new Error(`The register core never calls pairing.${method}.`);
  };
  return {
    calls,
    answer(method, refusal) {
      if (refusal === null) answers.delete(method);
      else answers.set(method, refusal);
    },
    throwOn(method, error) {
      if (error === null) failures.delete(method);
      else failures.set(method, error);
    },
    laneOpened: stepMethod('laneOpened'),
    basketClosed: stepMethod('basketClosed'),
    laneReset: stepMethod('laneReset'),
    laneClosed: stepMethod('laneClosed'),
    issueCode: stepMethod('issueCode'),
    cashierAccept: stepMethod('cashierAccept'),
    cashierReject: stepMethod('cashierReject'),
    enterCode: stepMethod('enterCode'),
    shopperConfirm: stepMethod('shopperConfirm'),
    shopperReject: stepMethod('shopperReject'),
    callEnded: stepMethod('callEnded'),
    laneView: unused('laneView'),
    callerKey: unused('callerKey'),
    callPairing: unused('callPairing'),
    linkOf: unused('linkOf'),
  };
}

export interface CountingFaultSwitch extends FaultSwitch {
  /** How many times each lane's commit fault was read: once per register write started. */
  commitReads(lane: LaneLabel): number;
  /** How many times each lane's receipt fault was read: once per render receipt. */
  receiptReads(lane: LaneLabel): number;
}

/** A fault switch, by default the development one, counting its reads. */
export function createCountingFaultSwitch(
  inner: FaultSwitch = createFaultSwitch(),
): CountingFaultSwitch {
  const commits = new Map<LaneLabel, number>();
  const receipts = new Map<LaneLabel, number>();
  return {
    commitFault: (lane) => {
      commits.set(lane, (commits.get(lane) ?? 0) + 1);
      return inner.commitFault(lane);
    },
    receiptFault: (lane) => {
      receipts.set(lane, (receipts.get(lane) ?? 0) + 1);
      return inner.receiptFault(lane);
    },
    setCommitFault: (lane, fault) => {
      inner.setCommitFault(lane, fault);
    },
    setReceiptFault: (lane, fault) => {
      inner.setReceiptFault(lane, fault);
    },
    clear: (lane) => {
      inner.clear(lane);
    },
    commitReads: (lane) => commits.get(lane) ?? 0,
    receiptReads: (lane) => receipts.get(lane) ?? 0,
  };
}

/** Distributes Omit over a union, so each action keeps its own fields. */
type ActionWithout<K extends PropertyKey> = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, K>
    : never
  : never;

export interface BenchOptions {
  readonly seed?: number;
  /** The fault switch the core reads, counted; the development switch by default. */
  readonly faults?: FaultSwitch;
}

export function createBench(options: BenchOptions = {}) {
  const random = countingRandom(options.seed ?? 11);
  const services = serviceDeps({ random });
  const { scheduler, capture, deps } = services;
  const bus = createEventBus(deps);
  const timeline: TimelineEntry[] = [];
  const pairing = createPairingDouble(timeline);
  const faults = createCountingFaultSwitch(options.faults);
  const core = createRegisterCore({ ...deps, catalog: testCatalog(), bus, pairing, faults });
  const { store, requests, cashier } = core;

  const laneLogs = new Map<LaneLabel, LaneMessage[]>();
  const callLogs = new Map<CallHandle, CallMessage[]>();

  /** Opens a lane and watches everything the bus delivers to it. */
  function open(lane: LaneLabel): BasketScope {
    const seen: LaneMessage[] = [];
    laneLogs.set(lane, seen);
    bus.subscribeLane(lane, (message) => {
      seen.push(message);
      timeline.push({ source: 'lane', lane, message });
    });
    return store.openLane(lane);
  }

  function scope(lane: LaneLabel): BasketScope {
    const snapshot = store.current(lane);
    if (snapshot === null) throw new Error('expected an open lane');
    return { basketId: snapshot.basket.id, generation: snapshot.basket.generation };
  }

  function basket(lane: LaneLabel) {
    const snapshot = store.current(lane);
    if (snapshot === null) throw new Error('expected an open lane');
    return snapshot.basket;
  }

  /** The active line of an item on the lane's current basket. */
  function line(lane: LaneLabel, sku: string): Line {
    const found = basket(lane).lines.find(
      (candidate) => candidate.sku === sku && candidate.quantity > 0,
    );
    if (found === undefined) throw new Error(`expected an active ${sku} line`);
    return found;
  }

  function act(lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
    return cashier.act({ kind: 'lane', lane }, action);
  }

  /** An action for the lane's current generation. */
  function actNow(lane: LaneLabel, action: ActionWithout<'generation'>): Promise<CommandResult> {
    return act(lane, { ...action, generation: scope(lane).generation } as CashierAction);
  }

  async function loadSample(lane: LaneLabel): Promise<void> {
    expect(await actNow(lane, { type: 'LoadSample' })).toEqual({ outcome: 'applied' });
  }

  /** The shopper drafts a request on an item's active line and confirms it. */
  function send(lane: LaneLabel, sku: string, proposal: Proposal): Request {
    const at = scope(lane);
    const drafted = requests.draft(at, line(lane, sku).lineId, proposal);
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    const submitted = requests.submit(at, drafted.value.draftId);
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  }

  /** The request as the request service holds it now, from any generation of the lane. */
  function request(lane: LaneLabel, requestId: RequestId, generation?: number): Request {
    const at = scope(lane);
    const found = requests.request(
      {
        basketId: generation === undefined ? at.basketId : basketOf(lane, generation),
        generation: generation ?? at.generation,
      },
      requestId,
    );
    if (found === null) throw new Error('expected the request');
    return found;
  }

  /** The basket ID of a generation, from the lane's events. */
  function basketOf(lane: LaneLabel, generation: number) {
    const started = eventsOf(lane).find(
      (event) => event.kind === 'basketStarted' && event.generation === generation,
    );
    if (started === undefined) throw new Error('expected the generation to have started');
    return started.basketId;
  }

  /** A card decision against the request's version now. */
  function decide(
    lane: LaneLabel,
    type: 'ApplyRequest' | 'Discuss' | 'Decline' | 'CloseReview' | 'CardRendered',
    target: Request,
  ): Promise<CommandResult> {
    const now = request(lane, target.requestId, target.generation);
    return act(lane, {
      type,
      generation: target.generation,
      requestId: target.requestId,
      requestVersion: now.version,
    });
  }

  /** Links a call to the lane's current generation, and watches what the call hears. */
  function linkCall(lane: LaneLabel, handle: CallHandle): CallMessage[] {
    let seen = callLogs.get(handle);
    if (seen === undefined) {
      const created: CallMessage[] = [];
      seen = created;
      callLogs.set(handle, created);
      bus.subscribeCall(handle, (message) => {
        created.push(message);
        timeline.push({ source: 'call', callHandle: handle, message });
      });
    }
    bus.link(handle, { lane, ...scope(lane) });
    return seen;
  }

  function eventsOf(lane: LaneLabel): Event[] {
    return (laneLogs.get(lane) ?? []).flatMap((message) =>
      message.kind === 'event' ? [message.event] : [],
    );
  }

  function cardsOf(
    lane: LaneLabel,
  ): { readonly delivery: 'new' | 'update'; readonly card: RequestCard }[] {
    return (laneLogs.get(lane) ?? []).flatMap((message) =>
      message.kind === 'card' ? [{ delivery: message.delivery, card: message.card }] : [],
    );
  }

  /** The statuses a request moved through, from its numbered requestChanged events. */
  function statusesOf(lane: LaneLabel, requestId: RequestId): string[] {
    return eventsOf(lane).flatMap((event) =>
      event.kind === 'requestChanged' && event.requestId === requestId
        ? [event.payload.request.status]
        : [],
    );
  }

  function heard(handle: CallHandle): Announcement[] {
    return (callLogs.get(handle) ?? []).flatMap((message) =>
      message.kind === 'announcement' ? [message.announcement] : [],
    );
  }

  /** Lets pending promise callbacks run without moving time. */
  async function settle(): Promise<void> {
    await scheduler.advanceByAsync(0);
  }

  async function advance(ms: number): Promise<void> {
    await scheduler.advanceByAsync(ms);
  }

  /** The error and warning lines written so far. */
  function problems(): unknown[] {
    return capture.records().filter((record) => Number(record['level']) >= 40);
  }

  return {
    ...services,
    random,
    bus,
    pairing,
    faults,
    core,
    store,
    requests,
    cashier,
    timeline,
    open,
    scope,
    basket,
    line,
    act,
    actNow,
    loadSample,
    send,
    request,
    basketOf,
    decide,
    linkCall,
    eventsOf,
    cardsOf,
    statusesOf,
    heard,
    settle,
    advance,
    problems,
  };
}

export type Bench = ReturnType<typeof createBench>;
