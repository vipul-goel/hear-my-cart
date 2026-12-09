/*
 * Helpers for the test seam's tests: the real app on a fake clock and scheduler, with a seeded
 * random source and every log line captured; lanes opened through the register services, with
 * every message the bus delivers to them kept; and requests to the seam's routes. Nothing here is
 * used by production code.
 */
import {
  AI_PROVIDERS,
  GenerationSchema,
  LaneLabelSchema,
  RequestIdSchema,
  RequestStatusSchema,
  VersionSchema,
  type CommandResult,
  type EnvSource,
  type LaneLabel,
  type Line,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import type { LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { z } from 'zod';

import { buildApp, type App } from '../../app.js';
import { loadConfig, type AppConfig } from '../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import type { PluginContext } from '../../plugins.js';
import { registerServicesOf } from '../../register/index.js';
import type {
  CashierAction,
  FaultSwitch,
  LaneMessage,
  RegisterServices,
} from '../../services/index.js';
import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_FAULTS_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
  testSeamUrl,
  type TestSeamPath,
} from './index.js';

/** Where every fake clock of these tests starts. */
export const START_MS = 1_000_000;

const APPLIED: CommandResult = { outcome: 'applied' };

/*
 * Configurations and apps
 */

function configFrom(source: EnvSource): AppConfig {
  const loaded = loadConfig(source, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected a configuration');
  return loaded.config;
}

/** Local mode: no secrets, and a session secret built at run time. */
export function localConfig(): AppConfig {
  return configFrom({});
}

/** A complete production configuration, built at run time; the live provider comes from the contract. */
export function productionConfig(): AppConfig {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return configFrom({
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: provider,
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  });
}

/** What a plugin receives, for a plugin called by hand: a fake clock and no log destination. */
export function pluginContext(config: AppConfig): PluginContext {
  const scheduler = createFakeScheduler(START_MS);
  return {
    config,
    logger: createLogger({ destination: createLineCapture().destination }),
    clock: scheduler,
    scheduler,
    random: createSeededRandom(3),
    webRoot: null,
  };
}

export interface World {
  readonly app: App;
  readonly services: RegisterServices;
  /** The app's clock and scheduler: time moves only when a test advances it. */
  readonly scheduler: FakeScheduler;
  /** Every line the app wrote, at every level. */
  readonly capture: LineCapture;
}

const openApps: App[] = [];

/** Builds the real app: local mode unless another configuration is given. */
export async function startApp(config: AppConfig = localConfig()): Promise<World> {
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const app = await buildApp({
    config,
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock: scheduler,
    scheduler,
    random: createSeededRandom(17),
    webRoot: null,
  });
  openApps.push(app);
  return { app, services: registerServicesOf(app.fastify), scheduler, capture };
}

/** Closes every app `startApp` built. A test file calls this after each test. */
export async function closeApps(): Promise<void> {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
}

/** The fault switch of a local app. */
export function faultsOf(world: World): FaultSwitch {
  const { faults } = world.services;
  if (faults === null) throw new Error('expected a fault switch');
  return faults;
}

/** Lets pending promise callbacks run, then moves the fake clock on by `ms`. */
export function advance(world: World, ms: number): Promise<void> {
  return world.scheduler.advanceByAsync(ms);
}

/*
 * Lanes, through the register services
 */

export interface WatchedLane {
  readonly label: LaneLabel;
  /** Every message the bus delivered to the lane, in order. */
  readonly messages: LaneMessage[];
}

/** Opens a lane through the register services, watching everything the bus delivers to it. */
export function openLane(world: World, name: string): WatchedLane {
  const label = LaneLabelSchema.parse(name);
  const messages: LaneMessage[] = [];
  world.services.bus.subscribeLane(label, (message) => {
    messages.push(message);
  });
  world.services.openLane(label);
  return { label, messages };
}

/** The lane's current basket generation. */
export function scopeOf(world: World, lane: LaneLabel): BasketScope {
  const current = world.services.store.current(lane);
  if (current === null) throw new Error('expected an open lane');
  return { basketId: current.basket.id, generation: current.basket.generation };
}

/** The active line of an item on the lane's current basket. */
export function lineOf(world: World, lane: LaneLabel, sku: string): Line {
  const found = world.services.store
    .current(lane)
    ?.basket.lines.find((line) => line.sku === sku && line.quantity > 0);
  if (found === undefined) throw new Error(`expected an active ${sku} line`);
  return found;
}

/** A cashier action on the lane, through the cashier adapter. */
export function act(world: World, lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
  return world.services.cashier.act({ kind: 'lane', lane }, action);
}

/** Opens a lane and loads the sample basket on it. */
export async function laneWithSample(world: World, name: string): Promise<WatchedLane> {
  const lane = openLane(world, name);
  const { generation } = scopeOf(world, lane.label);
  expect(await act(world, lane.label, { type: 'LoadSample', generation })).toEqual(APPLIED);
  return lane;
}

/** The request as the request service holds it now, on the lane's current generation. */
export function requestNow(world: World, lane: LaneLabel, requestId: RequestId): Request {
  const found = world.services.requests.request(scopeOf(world, lane), requestId);
  if (found === null) throw new Error('expected the request');
  return found;
}

/** A render receipt or an approval for a request, at its version now. */
export function decide(
  world: World,
  lane: LaneLabel,
  type: 'CardRendered' | 'ApplyRequest',
  requestId: RequestId,
): Promise<CommandResult> {
  const request = requestNow(world, lane, requestId);
  return act(world, lane, {
    type,
    generation: request.generation,
    requestId,
    requestVersion: request.version,
  });
}

/** The cards among a lane's messages, in order. */
export function cardsIn(
  messages: readonly LaneMessage[],
): { readonly delivery: 'new' | 'update'; readonly card: RequestCard }[] {
  return messages.flatMap((message) =>
    message.kind === 'card' ? [{ delivery: message.delivery, card: message.card }] : [],
  );
}

/** The statuses a request moved through, from the lane's numbered `requestChanged` events. */
export function statusesOf(
  messages: readonly LaneMessage[],
  requestId: RequestId,
): RequestStatus[] {
  return messages.flatMap((message) =>
    message.kind === 'event' &&
    message.event.kind === 'requestChanged' &&
    message.event.requestId === requestId
      ? [message.event.payload.request.status]
      : [],
  );
}

/*
 * Requests to the seam
 */

export type FaultKind = 'commit' | 'receipt';

const FAULT_PATHS: Readonly<Record<FaultKind, TestSeamPath>> = Object.freeze({
  commit: TEST_SEAM_COMMIT_FAULT_PATH,
  receipt: TEST_SEAM_RECEIPT_FAULT_PATH,
});

/** POST to the request route of the lane with this label, with a JSON body. */
export function postRequest(
  world: World,
  lane: string,
  body: object,
): Promise<LightMyRequestResponse> {
  return world.app.fastify.inject({
    method: 'POST',
    url: testSeamUrl(TEST_SEAM_REQUESTS_PATH, lane),
    payload: body,
  });
}

/** PUT to one of the fault routes of the lane with this label, with a JSON body. */
export function putFault(
  world: World,
  kind: FaultKind,
  lane: string,
  body: object,
): Promise<LightMyRequestResponse> {
  return world.app.fastify.inject({
    method: 'PUT',
    url: testSeamUrl(FAULT_PATHS[kind], lane),
    payload: body,
  });
}

/** DELETE the faults of the lane with this label. */
export function deleteFaults(world: World, lane: string): Promise<LightMyRequestResponse> {
  return world.app.fastify.inject({
    method: 'DELETE',
    url: testSeamUrl(TEST_SEAM_FAULTS_PATH, lane),
  });
}

/** A seam route of the lane with this label, with a raw body of the given media type. */
export function sendRaw(
  world: World,
  method: 'POST' | 'PUT',
  path: TestSeamPath,
  lane: string,
  payload: string,
  contentType: string,
): Promise<LightMyRequestResponse> {
  return world.app.fastify.inject({
    method,
    url: testSeamUrl(path, lane),
    headers: { 'content-type': contentType },
    payload,
  });
}

/** Every route of the seam on the lane with this label, each with a body it would take. */
export async function everyRoute(world: World, lane: string): Promise<LightMyRequestResponse[]> {
  return [
    await postRequest(world, lane, { sku: 'COF-I', proposal: { kind: 'remove' } }),
    await putFault(world, 'commit', lane, { kind: 'lost' }),
    await putFault(world, 'receipt', lane, { kind: 'drop' }),
    await deleteFaults(world, lane),
  ];
}

/** What the request route answers when it created a request. */
const CreatedSchema = z.strictObject({
  requestId: RequestIdSchema,
  generation: GenerationSchema,
  requestVersion: VersionSchema,
  status: RequestStatusSchema,
});
export type Created = z.infer<typeof CreatedSchema>;

/** The request a 201 from the request route names. */
export function createdOf(response: LightMyRequestResponse): Created {
  expect(response.statusCode).toBe(201);
  return CreatedSchema.parse(JSON.parse(response.body));
}

/** Creates a confirmed request through the seam on an item's active line, named by its SKU. */
export async function createRequest(
  world: World,
  lane: LaneLabel,
  sku: string,
  proposal: object,
): Promise<Created> {
  return createdOf(await postRequest(world, lane, { sku, proposal }));
}
