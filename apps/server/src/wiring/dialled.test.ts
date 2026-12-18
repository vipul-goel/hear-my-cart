import type { CallHandle } from '@hear-my-cart/contracts';
import type { FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createMockRelayCaller,
  createScriptedVoiceApp,
  type MockRelayCaller,
  type RelayCall,
  type ScriptedVoiceApp,
} from '../../../../tests/support/mock-relay-caller/index.js';
import { createFaultSwitch } from '../services/faults.js';
import type { RegisterServices } from '../services/ports.js';
import { createRegisterServices } from '../services/register-services.js';
import { createVoiceWiring, type VoiceWiring } from './index.js';
import { APPLIED, LANE_A } from './test-support.js';

/*
 * Calls dialled into the scripted voice app, whose calls get their facades from the composition
 * root's own wiring over register services built on the app's clock, scheduler, random source and
 * logger: the same facades a call of the real app gets, and the same teardown at its end.
 */

const PUBLIC_BASE_URL = 'https://example.com';
/** Test values, built at run time. */
const VALUES = { accountSid: 'AC' + 'd'.repeat(32), signingSecret: 'w'.repeat(40) } as const;
const ENV = {
  PUBLIC_BASE_URL,
  TWILIO_ACCOUNT_SID: VALUES.accountSid,
  TWILIO_AUTH_TOKEN: VALUES.signingSecret,
  VOICE_FLOW: 'full',
} as const;

const apps = new Set<ScriptedVoiceApp>();
const callers = new Set<MockRelayCaller>();

afterEach(async () => {
  for (const caller of callers) caller.close();
  callers.clear();
  await Promise.all([...apps].map((app) => app.close()));
  apps.clear();
});

/** The scripted voice app with the composition root's wiring over its own register services. */
async function wiredApp(): Promise<{ app: ScriptedVoiceApp; services: RegisterServices }> {
  let built: RegisterServices | null = null;
  const app = await createScriptedVoiceApp({
    env: ENV,
    wiring: (parts) => {
      const services = createRegisterServices({
        config: parts.config,
        logger: parts.logger,
        clock: parts.scheduler,
        scheduler: parts.scheduler,
        random: parts.random,
        faults: createFaultSwitch(),
      });
      built = services;
      return createVoiceWiring({
        services: () => services,
        scheduler: parts.scheduler,
        logger: parts.logger,
      });
    },
  });
  apps.add(app);
  if (built === null) throw new Error('expected the wiring to be built');
  return { app, services: built };
}

function callerFor(app: ScriptedVoiceApp, letter: string): MockRelayCaller {
  const caller = createMockRelayCaller({
    target: app.origin,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: VALUES.accountSid,
    signingSecret: VALUES.signingSecret,
    callSid: 'CA' + letter.repeat(32),
  });
  callers.add(caller);
  return caller;
}

async function flush(call: RelayCall, scheduler: FakeScheduler): Promise<void> {
  await call.sync();
  await scheduler.advanceByAsync(0);
  await call.sync();
}

function linesWith(app: ScriptedVoiceApp, message: string): Record<string, unknown>[] {
  return app.capture.records().filter((record) => record.msg === message);
}

function teardowns(app: ScriptedVoiceApp): Record<string, unknown>[] {
  return app.capture
    .records()
    .filter((record) => record.event === 'callTornDown')
    .map((record) => ({ call: record.call, source: record.source, outcome: record.outcome }));
}

/** The handles of the connected calls, oldest first, as the relay logs them. */
function handles(app: ScriptedVoiceApp): CallHandle[] {
  return linesWith(app, 'relay call connected').map((record) => record.call as CallHandle);
}

/**
 * Links the call to the lane through the services: the cashier's Issue code and accept, and the
 * code and the shopper's 1 for the call. The conversation does not offer the code entry yet.
 */
async function link(services: RegisterServices, call: CallHandle): Promise<void> {
  const generation = services.store.current(LANE_A)?.basket.generation;
  if (generation === undefined) throw new Error('expected an open lane');
  const lane = { kind: 'lane', lane: LANE_A } as const;
  expect(await services.cashier.act(lane, { type: 'IssueCode', generation })).toEqual(APPLIED);
  const code = services.pairing.laneView(LANE_A)?.state.code;
  if (code === null || code === undefined) throw new Error('expected an issued code');
  expect(services.pairing.enterCode(call, code, null).ok).toBe(true);
  expect(services.pairing.shopperConfirm(call).ok).toBe(true);
  const offer = services.pairing.laneView(LANE_A)?.offer;
  if (offer === null || offer === undefined) throw new Error('expected an offer');
  expect(
    await services.cashier.act(lane, { type: 'AcceptPair', generation, offerId: offer.offerId }),
  ).toEqual(APPLIED);
}

describe('[T14] a call dialled into the scripted voice app with the composition root’s wiring', () => {
  it('[T14] the call gets its facades and runs the conversation; its hang-up runs the teardown once and revokes its pairing, and the status callbacks after it change nothing', async () => {
    const { app, services } = await wiredApp();
    const at = services.openLane(LANE_A);
    const caller = callerFor(app, 'a');
    await caller.dial();
    const call = await caller.connect({ closeOnEnd: false });
    await flush(call, app.scheduler);
    const [handle] = handles(app);
    if (handle === undefined) throw new Error('expected a connected call');
    // The conversation goes on: a call without facades would have been told goodbye.
    expect(call.utterances()).toHaveLength(1);
    expect(call.endReceived()).toBe(false);

    await link(services, handle);
    await flush(call, app.scheduler);
    expect(services.pairing.linkOf(handle)).toEqual({ lane: LANE_A, ...at });

    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(teardowns(app)).toHaveLength(1);
    });
    expect((await caller.postStatus({ SessionStatus: 'ended' })).status).toBe(200);
    expect((await caller.postStatus({ CallStatus: 'completed' })).status).toBe(200);
    await app.scheduler.advanceByAsync(0);

    expect(teardowns(app)).toEqual([{ call: handle, source: 'socket', outcome: 'ended' }]);
    expect(services.pairing.linkOf(handle)).toBeNull();
    expect(services.pairing.laneView(LANE_A)?.state.status).toBe('idle');
    expect(linesWith(app, 'call status received').map((record) => record.outcome)).toEqual([
      'already-ended',
      'already-ended',
    ]);
    // The lane is free for the next shopper.
    expect(
      await services.cashier.act(
        { kind: 'lane', lane: LANE_A },
        { type: 'IssueCode', generation: at.generation },
      ),
    ).toEqual(APPLIED);
  });

  it('[T14] two calls each get their own facades, and one hanging up leaves the other linked', async () => {
    const { app, services } = await wiredApp();
    services.openLane(LANE_A);
    const first = callerFor(app, 'a');
    const second = callerFor(app, 'b');
    await first.dial();
    const callA = await first.connect({ closeOnEnd: false });
    await flush(callA, app.scheduler);
    await second.dial();
    const callB = await second.connect({ closeOnEnd: false });
    await flush(callB, app.scheduler);
    const [handleA, handleB] = handles(app);
    if (handleA === undefined || handleB === undefined) throw new Error('expected two calls');

    await link(services, handleB);
    callA.hangUp();
    await callA.closed;
    await vi.waitFor(() => {
      expect(teardowns(app)).toEqual([{ call: handleA, source: 'socket', outcome: 'ended' }]);
    });
    expect(services.pairing.callPairing(handleB).state).toBe('linked');
    expect(callB.endReceived()).toBe(false);
  });
});

describe('[F10] the scripted voice app’s wiring falls back as the real app does', () => {
  it('[F10] a wiring with no services gives no facades: the call gets the flow of a call without them, and its end tears nothing down', async () => {
    const app = await createScriptedVoiceApp({
      env: ENV,
      wiring: (parts) =>
        createVoiceWiring({
          services: () => null,
          scheduler: parts.scheduler,
          logger: parts.logger,
        }),
    });
    apps.add(app);
    const caller = callerFor(app, 'a');
    await caller.dial();
    const call = await caller.connect({ closeOnEnd: false });
    await flush(call, app.scheduler);

    expect(call.utterances()).toHaveLength(1);
    expect(call.endReceived()).toBe(true);
    // No facades, and no failure either: the wiring simply gave none.
    expect(linesWith(app, 'the facades of a call could not be built')).toEqual([]);
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(app, 'relay call ended')).toHaveLength(1);
    });
    expect(teardowns(app)).toEqual([]);
    expect(app.capture.records().filter((record) => Number(record.level) >= 50)).toEqual([]);
  });

  it('[F10] facades that cannot be built are logged, and the call goes on without them', async () => {
    const wiring: VoiceWiring = {
      attach: () => undefined,
      facadesFor: () => {
        throw new Error('the facades cannot be built');
      },
    };
    const app = await createScriptedVoiceApp({ env: ENV, wiring: () => wiring });
    apps.add(app);
    const caller = callerFor(app, 'a');
    await caller.dial();
    const call = await caller.connect({ closeOnEnd: false });
    await flush(call, app.scheduler);

    expect(linesWith(app, 'the facades of a call could not be built')).toHaveLength(1);
    expect(call.endReceived()).toBe(true);
    call.hangUp();
    await call.closed;
  });

  it('[F10] the app refuses facades and a wiring given together', async () => {
    await expect(
      createScriptedVoiceApp({
        env: ENV,
        facades: () => {
          throw new Error('never built');
        },
        wiring: () => {
          throw new Error('never built');
        },
      }),
    ).rejects.toThrow('not both');
  });
});
