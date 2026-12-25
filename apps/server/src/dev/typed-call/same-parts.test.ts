import { afterEach, expect, it, vi } from 'vitest';

import { createMockRelayCaller } from '../../../../../tests/support/mock-relay-caller/index.js';
import { loadConfig } from '../../config/index.js';
import type * as MetricsModule from '../../metrics/index.js';
import { NO_METRICS } from '../../metrics/index.js';
import type * as FlowModule from '../../voice/dialog/probe/index.js';
import type { CallFlowChoiceDeps } from '../../voice/dialog/types.js';
import type * as SessionModule from '../../voice/session/index.js';
import type { CallSessionDeps } from '../../voice/session/types.js';
import { closeAll, dial, settle, startListening } from './test-support.js';

/*
 * `calls.ts` puts the session and the flow of a typed call together as `voice/plugin.ts` does for a
 * phone call, in code of its own. Here one app takes a call of each kind, and what the two hand to
 * the same two factories is compared, so a dependency that one of them gains or loses is found.
 * The factories themselves are the real ones: each only notes what it was given.
 */

const given = vi.hoisted(() => ({
  sessions: [] as CallSessionDeps[],
  flows: [] as CallFlowChoiceDeps[],
  /** The recorder the app makes, told apart from the one that records nothing. */
  recorder: { latency: () => undefined },
}));

vi.mock('../../metrics/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MetricsModule>()),
  createMetricsRecorder: () => given.recorder,
}));

vi.mock('../../voice/session/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof SessionModule>();
  return {
    ...original,
    createCallSession: (deps: CallSessionDeps) => {
      given.sessions.push(deps);
      return original.createCallSession(deps);
    },
  };
});

vi.mock('../../voice/dialog/probe/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof FlowModule>();
  return {
    ...original,
    createCallFlow: (deps: CallFlowChoiceDeps) => {
      given.flows.push(deps);
      return original.createCallFlow(deps);
    },
  };
});

const PUBLIC_BASE_URL = 'https://example.com';
/** Test values, built at run time. */
const VALUES = { accountSid: 'AC' + 'd'.repeat(32), signingSecret: 'w'.repeat(40) } as const;

const closers: (() => void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  given.sessions.length = 0;
  given.flows.length = 0;
  await closeAll();
});

const namesOf = (deps: object): string[] => Object.keys(deps).sort();

it('[F10] a phone call and a typed call in one app are put together from the same parts, but for the tracker and the recorder of latencies', async () => {
  const loaded = loadConfig(
    {
      PUBLIC_BASE_URL,
      TWILIO_ACCOUNT_SID: VALUES.accountSid,
      TWILIO_AUTH_TOKEN: VALUES.signingSecret,
    },
    { generateSessionSecret: () => 's'.repeat(48) },
  );
  if (!loaded.ok) throw new Error('expected a configuration');
  const { config } = loaded;
  const world = await startListening(config);

  const caller = createMockRelayCaller({
    target: `http://127.0.0.1:${String(world.port)}`,
    publicBaseUrl: PUBLIC_BASE_URL,
    ...VALUES,
  });
  closers.push(() => {
    caller.close();
  });
  await caller.dial();
  const phoneCall = await caller.connect();
  await phoneCall.sync();
  expect(given.sessions).toHaveLength(1);
  expect(given.flows).toHaveLength(1);
  await settle(world, await dial(world));
  expect(given.sessions).toHaveLength(2);
  expect(given.flows).toHaveLength(2);

  const [phone, typed] = given.sessions;
  const [phoneFlow, typedFlow] = given.flows;
  if (!phone || !typed || !phoneFlow || !typedFlow) throw new Error('expected two calls');

  // The same names. The facades are there for both, so a flow without them is not what is compared.
  expect(namesOf(typed), 'the session’s dependencies').toEqual(namesOf(phone));
  expect(namesOf(typedFlow), 'the flow’s dependencies').toEqual(namesOf(phoneFlow));
  expect(phoneFlow.facades).toBeDefined();
  expect(typedFlow.facades).toBeDefined();

  // The same parts of the app, not only equal ones.
  expect(phoneFlow.config).toBe(config);
  expect(typedFlow.config).toBe(config);
  expect(phone.timing).toBe(config.timing);
  expect(typed.timing).toBe(config.timing);
  for (const deps of [typed, phoneFlow, typedFlow]) {
    expect(deps.clock).toBe(phone.clock);
    expect(deps.scheduler).toBe(phone.scheduler);
  }
  expect(typed.messages).toBe(phone.messages);

  // Each call has its own handle, and its flow has the one its session has.
  expect(phoneFlow.call).toBe(phone.call.handle);
  expect(typedFlow.call).toBe(typed.call.handle);
  expect(typed.call.handle).not.toBe(phone.call.handle);

  // The tracker differs in kind.
  expect(config.playbackTracker).toBe('fail-closed');
  expect(phone.tracker.variant).toBe(config.playbackTracker);
  expect(typed.tracker.variant).toBe('scripted');

  // The app's recorder takes the latencies of the phone call alone.
  expect(phone.metrics).toBe(given.recorder);
  expect(typed.metrics).toBe(NO_METRICS);
});
