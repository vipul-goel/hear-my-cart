/*
 * Test helpers of the session store tests: the register's real services and a session store
 * composed as the register plugin composes them, on one fake clock and scheduler, with a seeded
 * random source and captured log lines. Nothing here is used by production code.
 */
import {
  AI_PROVIDERS,
  CallHandleSchema,
  LaneLabelSchema,
  type CallHandle,
  type CommandResult,
  type EnvSource,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';

import { loadConfig, type AppConfig } from '../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import {
  createRegisterServices,
  type CashierAction,
  type LaneMessage,
  type OpenedSession,
  type RegisterServices,
  type SessionStore,
} from '../../services/index.js';
import { createSessionStore } from './index.js';

/** When every test clock starts. */
export const START_MS = Date.UTC(2026, 0, 5, 9, 30);
export const MINUTE = 60_000;

/** The session secret of every test configuration, built at run time. */
export const TEST_SECRET = 's'.repeat(48);

export const laneLabel = (text: string): LaneLabel => LaneLabelSchema.parse(text);
export const callHandle = (text: string): CallHandle => CallHandleSchema.parse(text);

export function configFrom(source: EnvSource): AppConfig {
  const loaded = loadConfig(source, { generateSessionSecret: () => TEST_SECRET });
  if (!loaded.ok) throw new Error('expected a configuration');
  return loaded.config;
}

/** A complete production environment, built at run time; the live provider comes from the contract. */
export function productionSource(): Record<string, string> {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: provider,
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: TEST_SECRET,
  };
}

export interface CountingRandom extends RandomSource {
  /** How many values were drawn. */
  draws(): number;
}

/** A seeded random source that counts its draws. */
export function countingRandom(seed: number): CountingRandom {
  const inner = createSeededRandom(seed);
  let draws = 0;
  return {
    nextUint32: () => {
      draws += 1;
      return inner.nextUint32();
    },
    nextInt: (maxExclusive: number) => {
      draws += 1;
      return inner.nextInt(maxExclusive);
    },
    draws: () => draws,
  };
}

export interface Bench {
  readonly config: AppConfig;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly random: RandomSource;
  readonly services: RegisterServices;
  readonly sessions: SessionStore;
  /** Every lane the session store asked to close, in order. */
  readonly closedByStore: readonly LaneLabel[];
}

export interface BenchOptions {
  readonly env?: EnvSource;
  readonly random?: RandomSource;
  /** Replaces the services' `closeLane` as the store's: called after recording the lane. */
  readonly closeLane?: (lane: LaneLabel, services: RegisterServices) => void;
}

/** The real services and a session store on one fake scheduler, as the register plugin builds them. */
export function createBench(options: BenchOptions = {}): Bench {
  const config = configFrom(options.env ?? {});
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const random = options.random ?? createSeededRandom(7);
  const shared = { config, logger, clock: scheduler, scheduler, random };
  const services = createRegisterServices({ ...shared, faults: null });
  const closedByStore: LaneLabel[] = [];
  const close = options.closeLane ?? ((lane, all) => all.closeLane(lane));
  const sessions = createSessionStore({
    ...shared,
    bus: services.bus,
    closeLane: (lane) => {
      closedByStore.push(lane);
      close(lane, services);
    },
  });
  return { config, scheduler, capture, random, services, sessions, closedByStore };
}

export interface OpenedLane {
  readonly lane: LaneLabel;
  readonly opened: OpenedSession;
  /** The `Cookie` header a browser sends back. */
  readonly cookie: string;
  /** Every message the bus delivered to the lane since just before it opened. */
  readonly messages: LaneMessage[];
}

/** The `Cookie` header that sends back the cookie a `Set-Cookie` value sets. */
export function cookieHeaderOf(setCookie: string): string {
  const [pair] = setCookie.split(';');
  if (pair === undefined) throw new Error('expected a cookie');
  return pair;
}

/** The session ID and the MAC in a `Set-Cookie` value. */
export function partsOf(setCookie: string): { readonly id: string; readonly mac: string } {
  const value = cookieHeaderOf(setCookie).slice(cookieHeaderOf(setCookie).indexOf('=') + 1);
  const [id, mac] = value.split('.');
  if (id === undefined || mac === undefined) throw new Error('expected a signed value');
  return { id, mac };
}

/** Opens a lane and its session as the lane endpoint does, watching the lane's messages. */
export function openLane(bench: Bench, lane: LaneLabel): OpenedLane {
  const messages: LaneMessage[] = [];
  bench.services.bus.subscribeLane(lane, (message) => {
    messages.push(message);
  });
  bench.services.openLane(lane);
  const opened = bench.sessions.open(lane);
  return { lane, opened, cookie: cookieHeaderOf(opened.setCookie), messages };
}

/** The session warnings delivered among a lane's messages, in order. */
export function warningsIn(messages: readonly LaneMessage[]): (number | null)[] {
  return messages.flatMap((message) =>
    message.kind === 'sessionWarning' ? [message.expiresAt] : [],
  );
}

/** How many `laneClosed` messages a lane received. */
export function closesIn(messages: readonly LaneMessage[]): number {
  return messages.filter((message) => message.kind === 'laneClosed').length;
}

/** The lane's current basket generation. */
export function scopeOf(bench: Bench, lane: LaneLabel): BasketScope {
  const snapshot = bench.services.store.current(lane);
  if (snapshot === null) throw new Error('expected an open lane');
  return { basketId: snapshot.basket.id, generation: snapshot.basket.generation };
}

/** A cashier action of the lane, through the cashier adapter, as the register socket sends it. */
export function act(bench: Bench, lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
  return bench.services.cashier.act({ kind: 'lane', lane }, action);
}

/**
 * Links a call to the lane through the real path: the cashier's Issue code, the shopper's code
 * and confirmation, then the cashier's accept.
 */
export async function linkCall(bench: Bench, lane: LaneLabel, call: CallHandle): Promise<void> {
  const { generation } = scopeOf(bench, lane);
  const issued = await act(bench, lane, { type: 'IssueCode', generation });
  if (issued.outcome !== 'applied') throw new Error('expected Issue code to apply');
  const code = bench.services.pairing.laneView(lane)?.state.code;
  if (code === null || code === undefined) throw new Error('expected an issued code');
  if (!bench.services.pairing.enterCode(call, code, null).ok) throw new Error('expected the code');
  if (!bench.services.pairing.shopperConfirm(call).ok) throw new Error('expected a confirmation');
  const offer = bench.services.pairing.laneView(lane)?.offer;
  if (offer === null || offer === undefined) throw new Error('expected an offer');
  const accepted = await act(bench, lane, {
    type: 'AcceptPair',
    generation,
    offerId: offer.offerId,
  });
  if (accepted.outcome !== 'applied') throw new Error('expected the accept to apply');
  if (bench.services.pairing.linkOf(call)?.lane !== lane) throw new Error('expected a link');
}

/** The linked call hangs up: the request service first, then pairing, as the ports require. */
export function endCall(bench: Bench, call: CallHandle): void {
  const link = bench.services.pairing.linkOf(call);
  if (link === null) throw new Error('expected a linked call');
  bench.services.requests.callEnded({ basketId: link.basketId, generation: link.generation });
  if (!bench.services.pairing.callEnded(call).ok) throw new Error('expected the hang-up');
}
