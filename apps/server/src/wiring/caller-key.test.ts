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
import type { LineCapture } from '../logging/index.js';
import { callHandle } from '../services/bus/test-support.js';
import type { VoiceFacades } from '../services/facade.js';
import type { CallerKey, PairingService, RegisterServices } from '../services/ports.js';
import { createRegisterServices } from '../services/register-services.js';
import { createVoiceWiring, type VoiceWiring } from './compose.js';
import {
  CALL_A,
  CALL_B,
  LANE_A,
  callSidOf,
  createTestCallStore,
  createWiringWorld,
  type AcceptedCall,
  type WiringWorld,
} from './test-support.js';

/*
 * The caller's number of a call, from the signed incoming-call webhook to the pairing service: the
 * composition root turns it into the pairing service's key once, as the call's facades are built,
 * and the call's session facade hands that key to pairing with every code entry, so that the
 * limit on code entries is kept per caller. A call with no number shares the limit of every
 * caller whose number is withheld. Neither the number nor the key is ever logged.
 *
 * The only phone numbers here are reserved test numbers.
 */

const CALLER = '+15005550006';
const OTHER_CALLER = '+14155550101';

/** A caller's number as the call store hands it over: a test value of the store's number type. */
const numberOf = (text: string): NonNullable<AcceptedCall['callerNumber']> =>
  text as NonNullable<AcceptedCall['callerNumber']>;

const NOT_ACCEPTED = { ok: false, error: 'codeNotAccepted' } as const;
const RATE_LIMITED = { ok: false, error: 'rateLimited' } as const;

/** The message of the line written when a caller key cannot be made. */
const KEY_FAILED_LINE =
  'the caller key of a call could not be made; its code entries share the limit for withheld numbers';

/** A code entry the pairing service was handed: the call, and the caller key it came with. */
interface HandedEntry {
  readonly call: CallHandle;
  readonly caller: CallerKey | null;
}

/**
 * The pairing service as it is, but recording every code entry it is handed and counting the
 * caller keys asked of it; with `keyFails`, every caller key throws, with the number in the error.
 */
function watchedPairing(pairing: PairingService, options: { readonly keyFails?: boolean } = {}) {
  const entries: HandedEntry[] = [];
  let keysAsked = 0;
  const watched: PairingService = Object.freeze({
    ...pairing,
    callerKey(callerNumber: string): CallerKey {
      keysAsked += 1;
      if (options.keyFails === true) throw new Error(`no key for ${callerNumber}`);
      return pairing.callerKey(callerNumber);
    },
    enterCode(call: CallHandle, code: string, caller: CallerKey | null) {
      entries.push(Object.freeze({ call, caller }));
      return pairing.enterCode(call, code, caller);
    },
  });
  return { pairing: watched, entries, keysAsked: () => keysAsked };
}

interface WiredCall {
  readonly handle: CallHandle;
  readonly facades: VoiceFacades;
}

/**
 * The composition root's wiring over the world's services, with this pairing service in place of
 * theirs, attached to a store of calls of its own. `connect` gives a call its facades, with the
 * caller's number when one is named.
 */
function wiringOver(world: WiringWorld, pairing: PairingService) {
  const store = createTestCallStore();
  const wiring = createVoiceWiring({
    services: () => Object.freeze({ ...world.services, pairing }),
    scheduler: world.scheduler,
    logger: world.deps.logger,
  });
  wiring.attach(store);
  return {
    store,
    connect(handle: CallHandle, letter: string, callerNumber?: string): WiredCall {
      const callSid = callSidOf(letter);
      const call: AcceptedCall = Object.freeze(
        callerNumber === undefined
          ? { handle, callSid }
          : { handle, callSid, callerNumber: numberOf(callerNumber) },
      );
      store.connected(call);
      const facades = wiring.facadesFor(call);
      if (facades === undefined) throw new Error('expected the call to get its facades');
      return Object.freeze({ handle, facades });
    },
  };
}

/** Issues a code on the lane and returns it with an entry that cannot match it. */
async function issued(world: WiringWorld): Promise<{ code: string; miss: string }> {
  const at = world.openLane(LANE_A);
  expect(await world.act(LANE_A, { type: 'IssueCode', generation: at.generation })).toEqual({
    outcome: 'applied',
  });
  const code = world.services.pairing.laneView(LANE_A)?.state.code;
  if (code === null || code === undefined) throw new Error('expected an issued code');
  return { code, miss: code === '000000' ? '111111' : '000000' };
}

/**
 * Fails when the captured log holds one of the values, or the logger's mark for a redacted one. A
 * value of digits alone is searched only outside the logger's own time, whose milliseconds can hold
 * any digits by chance; every other value is searched in the raw lines. Each line must come back the
 * same after parsing and writing again, so that no value is lost before the search.
 */
function expectNotLogged(capture: LineCapture, values: readonly string[]): void {
  const text = capture.lines.join('');
  capture.lines.forEach((line, index) => {
    const unchanged = JSON.stringify(JSON.parse(line)) === line.replace(/\r?\n$/, '');
    expect(unchanged, `log line ${index} is not the same after parsing and writing again`).toBe(
      true,
    );
  });
  const withoutTime = capture.textWithoutTime();
  for (const value of values) {
    expect(/^\d+$/.test(value) ? withoutTime : text).not.toContain(value);
  }
  expect(text).not.toContain('[redacted]');
}

describe('[F01] the caller key of a call reaches pairing with every code entry', () => {
  it('[F01] a call with a number gives pairing the key of that number with each entry, made once as it connects; a call with none gives none', () => {
    const world = createWiringWorld();
    const watched = watchedPairing(world.services.pairing);
    const wired = wiringOver(world, watched.pairing);

    const numbered = wired.connect(CALL_A, 'a', CALLER);
    const withheld = wired.connect(CALL_B, 'b');
    expect(watched.keysAsked()).toBe(1);
    for (const call of [numbered, withheld]) {
      expect(call.facades.session.enterCode('000000')).toEqual(NOT_ACCEPTED);
      expect(call.facades.session.enterCode('000000')).toEqual(NOT_ACCEPTED);
    }

    const key = world.services.pairing.callerKey(CALLER);
    expect(watched.entries).toEqual([
      { call: CALL_A, caller: key },
      { call: CALL_A, caller: key },
      { call: CALL_B, caller: null },
      { call: CALL_B, caller: null },
    ]);
    // The key is made once, as the call connects; its code entries never need the number again.
    expect(watched.keysAsked()).toBe(1);
    expect(world.problems()).toEqual([]);
    expectNotLogged(world.capture, [CALLER, CALLER.slice(1), key]);
  });

  it('[F01] the same number gives the same key on another call, and two numbers keep separate limits: within the window the sixth entry from one number is refused rateLimited, while the first from another number, or from a call with none, is not', async () => {
    const world = createWiringWorld();
    expect(world.deps.config.rateLimit.pairAttemptsPerWindow).toBe(5);
    const watched = watchedPairing(world.services.pairing);
    const wired = wiringOver(world, watched.pairing);
    const { code, miss } = await issued(world);

    const first = wired.connect(callHandle('callerone'), 'c', CALLER);
    const second = wired.connect(callHandle('callertwo'), 'd', CALLER);
    const other = wired.connect(callHandle('callerthree'), 'e', OTHER_CALLER);
    const withheld = wired.connect(callHandle('callerfour'), 'f');

    // Five entries from one number, over two calls: every attempt of the first, two of the second.
    for (let entry = 0; entry < 3; entry += 1) {
      expect(first.facades.session.enterCode(miss)).toEqual(NOT_ACCEPTED);
    }
    for (let entry = 0; entry < 2; entry += 1) {
      expect(second.facades.session.enterCode(miss)).toEqual(NOT_ACCEPTED);
    }
    // The sixth is the right code, on a call with an attempt left: refused, and checked against
    // nothing, so the code stays open and the call keeps its attempt.
    expect(second.facades.session.enterCode(code)).toEqual(RATE_LIMITED);
    expect(second.facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 2 });
    expect(world.services.pairing.laneView(LANE_A)?.state).toMatchObject({
      status: 'issued',
      code,
    });

    // The first entry of another number is checked: the right code reserves the lane for its call.
    const readback = { store: world.services.catalog.store.name, lane: LANE_A };
    expect(other.facades.session.enterCode(code)).toEqual({ ok: true, value: readback });
    // A call with no number is not held back by that number's limit either.
    expect(withheld.facades.session.enterCode(miss)).toEqual(NOT_ACCEPTED);

    const key = world.services.pairing.callerKey(CALLER);
    const otherKey = world.services.pairing.callerKey(OTHER_CALLER);
    expect(key).not.toBe(otherKey);
    const keysOf = (call: WiredCall) =>
      watched.entries.filter((entry) => entry.call === call.handle).map((entry) => entry.caller);
    expect(keysOf(first)).toEqual([key, key, key]);
    expect(keysOf(second)).toEqual([key, key, key]);
    expect(keysOf(other)).toEqual([otherKey]);
    expect(keysOf(withheld)).toEqual([null]);
    expect(watched.keysAsked()).toBe(3);

    // The only problem line is the pairing service's own refusal, which names the call's handle.
    expect(
      world.problems().map((record) => [record['msg'], record['call'], record['reason']]),
    ).toEqual([['pairing code entry refused', second.handle, 'rateLimited']]);
    expectNotLogged(world.capture, [
      CALLER,
      CALLER.slice(1),
      OTHER_CALLER,
      OTHER_CALLER.slice(1),
      key,
      otherKey,
    ]);
  });

  it('[F01] a call whose caller key cannot be made shares the limit for withheld numbers, and the failure is logged with fixed words and nothing of the number or the error', async () => {
    const world = createWiringWorld();
    const watched = watchedPairing(world.services.pairing, { keyFails: true });
    const wired = wiringOver(world, watched.pairing);
    const { miss } = await issued(world);

    // Two calls with no number use up the limit that every such call shares.
    const firstWithheld = wired.connect(callHandle('withheldone'), 'c');
    const secondWithheld = wired.connect(callHandle('withheldtwo'), 'd');
    for (let entry = 0; entry < 3; entry += 1) {
      expect(firstWithheld.facades.session.enterCode(miss)).toEqual(NOT_ACCEPTED);
    }
    for (let entry = 0; entry < 2; entry += 1) {
      expect(secondWithheld.facades.session.enterCode(miss)).toEqual(NOT_ACCEPTED);
    }

    // The call still gets its facades; its first entry is held to that shared limit.
    const keyless = wired.connect(CALL_A, 'a', CALLER);
    expect(watched.keysAsked()).toBe(1);
    expect(keyless.facades.session.enterCode(miss)).toEqual(RATE_LIMITED);
    expect(watched.entries.at(-1)).toEqual({ call: CALL_A, caller: null });

    const failures = world.capture.records().filter((record) => record['msg'] === KEY_FAILED_LINE);
    expect(failures).toHaveLength(1);
    const [failure] = failures;
    expect(Object.keys(failure ?? {}).sort()).toEqual([
      'call',
      'level',
      'msg',
      'outcome',
      'reason',
      'time',
    ]);
    expect(failure).toMatchObject({
      level: 50,
      call: CALL_A,
      outcome: 'withheld',
      reason: 'callerKeyFailed',
    });
    expectNotLogged(world.capture, [CALLER, CALLER.slice(1), 'no key for']);
  });

  it('[F08] neither the number nor its key reaches a log line of the wiring, through the call and its end', async () => {
    const world = createWiringWorld();
    const watched = watchedPairing(world.services.pairing);
    const wired = wiringOver(world, watched.pairing);
    const { code } = await issued(world);

    const call = wired.connect(CALL_A, 'a', CALLER);
    expect(call.facades.session.enterCode(code).ok).toBe(true);
    expect(call.facades.session.rejectLane().ok).toBe(true);
    expect(wired.store.end(callSidOf('a'), 'socket')).toBe('ended');
    await world.settle();

    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'ended' }]);
    expectNotLogged(world.capture, [
      CALLER,
      CALLER.slice(1),
      world.services.pairing.callerKey(CALLER),
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Dialled calls
 * ------------------------------------------------------------------------------------------ */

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

interface DialledParts {
  readonly services: RegisterServices;
  readonly watched: ReturnType<typeof watchedPairing>;
}

/**
 * The scripted voice app with the composition root's wiring over register services of its own,
 * whose pairing service records the code entries it is handed. The facades the wiring gives each
 * call are kept by the call's handle, so a test can enter a code as the call's dialog would.
 */
async function dialledApp() {
  // Assigned inside the wiring callback, which the app calls once as it is built.
  let built = null as DialledParts | null;
  const facades = new Map<CallHandle, VoiceFacades>();
  const app = await createScriptedVoiceApp({
    env: ENV,
    wiring: (parts) => {
      const services = createRegisterServices({
        config: parts.config,
        logger: parts.logger,
        clock: parts.scheduler,
        scheduler: parts.scheduler,
        random: parts.random,
        faults: null,
      });
      const watched = watchedPairing(services.pairing);
      built = { services, watched };
      const wiring = createVoiceWiring({
        services: () => Object.freeze({ ...services, pairing: watched.pairing }),
        scheduler: parts.scheduler,
        logger: parts.logger,
      });
      const keeping: VoiceWiring = {
        attach(store) {
          wiring.attach(store);
        },
        facadesFor(call) {
          const given = wiring.facadesFor(call);
          if (given !== undefined) facades.set(call.handle, given);
          return given;
        },
      };
      return Object.freeze(keeping);
    },
  });
  apps.add(app);
  if (built === null) throw new Error('expected the wiring to be built');
  const { services, watched } = built;
  return { app, services, watched, facades };
}

async function flush(call: RelayCall, scheduler: FakeScheduler): Promise<void> {
  await call.sync();
  await scheduler.advanceByAsync(0);
  await call.sync();
}

/** Dials a call whose signed webhook names `from`, connects its socket, and returns its handle. */
async function dial(
  app: ScriptedVoiceApp,
  letter: string,
  from: string,
): Promise<{ readonly call: RelayCall; readonly handle: CallHandle }> {
  const caller = createMockRelayCaller({
    target: app.origin,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: VALUES.accountSid,
    signingSecret: VALUES.signingSecret,
    callSid: 'CA' + letter.repeat(32),
  });
  callers.add(caller);
  expect((await caller.dial({ fields: { From: from } })).status).toBe(200);
  const call = await caller.connect({ closeOnEnd: false });
  await flush(call, app.scheduler);
  const handles = app.capture
    .records()
    .filter((record) => record['msg'] === 'relay call connected')
    .map((record) => record['call'] as CallHandle);
  const handle = handles.at(-1);
  if (handle === undefined) throw new Error('expected a connected call');
  return { call, handle };
}

describe('[F01] a dialled call: from the signed incoming-call webhook to the pairing service', () => {
  it('[F01] the From of the signed webhook reaches every code entry of the call as its key, the same key for the same number on another call and none for a caller with no number; no line of the app logs the number or the key', async () => {
    const { app, services, watched, facades } = await dialledApp();
    const first = await dial(app, 'a', CALLER);
    const again = await dial(app, 'b', CALLER);
    const other = await dial(app, 'c', OTHER_CALLER);
    const anonymous = await dial(app, 'd', 'anonymous');
    const empty = await dial(app, 'e', '');

    const dialled = [first, again, other, anonymous, empty];
    expect(new Set(dialled.map((call) => call.handle)).size).toBe(dialled.length);
    for (const { call, handle } of dialled) {
      const session = facades.get(handle)?.session;
      if (session === undefined) throw new Error('expected the call to get its facades');
      expect(session.enterCode('000000')).toEqual(NOT_ACCEPTED);
      // The conversation goes on: the code entry is the test's, not the call's end.
      expect(call.endReceived()).toBe(false);
    }

    const key = services.pairing.callerKey(CALLER);
    const otherKey = services.pairing.callerKey(OTHER_CALLER);
    expect(watched.entries).toEqual([
      { call: first.handle, caller: key },
      { call: again.handle, caller: key },
      { call: other.handle, caller: otherKey },
      { call: anonymous.handle, caller: null },
      { call: empty.handle, caller: null },
    ]);
    expect(watched.keysAsked()).toBe(3);

    for (const { call } of dialled) call.hangUp();
    await Promise.all(dialled.map(({ call }) => call.closed));
    await vi.waitFor(() => {
      expect(
        app.capture.records().filter((record) => record['event'] === 'callTornDown'),
      ).toHaveLength(dialled.length);
    });

    expectNotLogged(app.capture, [
      CALLER,
      CALLER.slice(1),
      OTHER_CALLER,
      OTHER_CALLER.slice(1),
      key,
      otherKey,
    ]);
  });
});
