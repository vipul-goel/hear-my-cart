import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../config/index.js';
import type { PluginContext } from '../plugins.js';
import { REGISTER_SERVICES } from '../register/plugin.js';
import { serviceDeps } from '../services/bus/test-support.js';
import { createFaultSwitch } from '../services/faults.js';
import { createRegisterServices } from '../services/register-services.js';
import {
  composeApp,
  createAppVoiceWiring,
  createVoiceWiring,
  type VoiceWiring,
} from './compose.js';
import {
  CALL_A,
  CALL_B,
  LANE_A,
  callSidOf,
  createTestCallStore,
  linkThroughServices,
  type AcceptedCall,
  type CallStore,
} from './test-support.js';

/*
 * The composition root: the voice wiring it decorates the app's root with, read by the voice
 * plugin as it registers. The services are read as the voice plugin hands over its store of calls.
 */

/** A root instance that only keeps its decorators, and counts how often each is read. */
function decoratedRoot() {
  const decorations = new Map<string, unknown>();
  const reads = new Map<string, number>();
  const root = {
    decorate(name: string, value: unknown) {
      if (decorations.has(name)) throw new Error(`${name} is decorated twice`);
      decorations.set(name, value);
      return root;
    },
    hasDecorator: (name: string) => decorations.has(name),
    getDecorator(name: string) {
      reads.set(name, (reads.get(name) ?? 0) + 1);
      return decorations.get(name);
    },
  };
  return { root: root as unknown as FastifyInstance, decorations, reads };
}

const CALL: AcceptedCall = Object.freeze({ handle: CALL_A, callSid: callSidOf('a') });

function benchContext(): { context: PluginContext; bench: ReturnType<typeof serviceDeps> } {
  const bench = serviceDeps();
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected the default configuration');
  const context: PluginContext = Object.freeze({
    ...bench.deps,
    config: loaded.config,
    webRoot: null,
  });
  return { context, bench };
}

/** A store of calls that records whether anything listened for the end of calls. */
function watchedStore(): { store: CallStore; listening: () => number } {
  const inner = createTestCallStore();
  let listening = 0;
  const store: CallStore = {
    ...inner,
    onEnded(listener) {
      listening += 1;
      return inner.onEnded(listener);
    },
  };
  return { store, listening: () => listening };
}

describe('[F10] the composition root', () => {
  it('[F10] it decorates the root with the voice wiring only, and reads the register’s services once, when the voice plugin attaches', () => {
    const { root, decorations, reads } = decoratedRoot();
    const { context, bench } = benchContext();

    composeApp(root, context);

    expect(decorations.size).toBe(1);
    const [wiring] = [...decorations.values()] as [VoiceWiring];
    // The register plugin shares its services only after the composition root has run.
    const services = createRegisterServices({ ...bench.deps, faults: createFaultSwitch() });
    root.decorate(REGISTER_SERVICES, services);
    expect(reads.get(REGISTER_SERVICES)).toBeUndefined();

    const { store, listening } = watchedStore();
    wiring.attach(store);
    wiring.attach(store);
    expect(reads.get(REGISTER_SERVICES)).toBe(1);
    expect(listening()).toBe(1);

    const facades = wiring.facadesFor(CALL);
    expect(facades).toBeDefined();
    services.openLane(LANE_A);
    expect(facades?.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
    expect(facades?.query.view()).toEqual({ available: false, reason: 'notLinked' });
    expect(bench.capture.records().filter((record) => Number(record['level']) >= 40)).toEqual([]);
  });

  it('[F10] on a root without the register’s services, the wiring listens to nothing and gives no call its facades', () => {
    const { root, decorations } = decoratedRoot();
    const { context, bench } = benchContext();
    composeApp(root, context);
    const [wiring] = [...decorations.values()] as [VoiceWiring];

    const { store, listening } = watchedStore();
    wiring.attach(store);
    expect(listening()).toBe(0);
    expect(wiring.facadesFor(CALL)).toBeUndefined();
    expect(bench.capture.records()).toEqual([]);
  });

  it('[F10] a wiring with no services listens to nothing and gives no call its facades', () => {
    const bench = serviceDeps();
    const wiring = createVoiceWiring({
      services: () => null,
      scheduler: bench.scheduler,
      logger: bench.deps.logger,
    });
    const { store, listening } = watchedStore();
    wiring.attach(store);
    expect(listening()).toBe(0);
    expect(wiring.facadesFor(CALL)).toBeUndefined();
  });

  it('[F10] facades asked for before the store of calls is attached are none', () => {
    const bench = serviceDeps();
    const services = createRegisterServices({ ...bench.deps, faults: null });
    const wiring = createVoiceWiring({
      services: () => services,
      scheduler: bench.scheduler,
      logger: bench.deps.logger,
    });
    expect(wiring.facadesFor(CALL)).toBeUndefined();
  });

  it('[F10] two wirings of one app, each with its own store of calls, reach the same lanes, start their own solo demos, and end only their own calls', async () => {
    const { context, bench } = benchContext();
    const services = createRegisterServices({ ...bench.deps, faults: createFaultSwitch() });
    /** A wiring of its own for one call, which has connected. */
    const wired = (call: AcceptedCall) => {
      const store = createTestCallStore();
      const wiring = createAppVoiceWiring(context, () => services);
      wiring.attach(store);
      store.connected(call);
      const session = wiring.facadesFor(call)?.session;
      if (session === undefined) throw new Error('expected the facades of the call');
      return { session, hangUp: () => store.end(call.callSid, 'socket') };
    };
    const solo = wired(CALL);
    const staffed = wired({ handle: CALL_B, callSid: callSidOf('b') });
    services.openLane(LANE_A);
    await linkThroughServices(services, LANE_A, CALL_B);
    expect(staffed.session.standing()).toEqual({ state: 'linked', lane: LANE_A });

    expect(solo.session.startSolo()).toEqual({ ok: true, value: null });
    expect(solo.session.standing()).toEqual({ state: 'solo' });
    expect(solo.hangUp()).toBe('ended');
    expect(staffed.session.standing()).toEqual({ state: 'linked', lane: LANE_A });
    expect(services.pairing.linkOf(CALL_B)).toMatchObject({ lane: LANE_A });

    expect(staffed.hangUp()).toBe('ended');
    expect(services.pairing.linkOf(CALL_B)).toBeNull();
    expect(bench.capture.records().filter((record) => Number(record['level']) >= 40)).toEqual([]);
  });
});

describe('[F10] attaching the wiring never throws', () => {
  it('[F10] services that cannot be read are logged, and every call then gets no facades', () => {
    const bench = serviceDeps();
    const wiring = createVoiceWiring({
      services: () => {
        throw new Error('the services cannot be read');
      },
      scheduler: bench.scheduler,
      logger: bench.deps.logger,
    });
    const { store, listening } = watchedStore();

    expect(() => {
      wiring.attach(store);
    }).not.toThrow();
    expect(listening()).toBe(0);
    expect(wiring.facadesFor(CALL)).toBeUndefined();
    expect(bench.capture.records().map((record) => record['msg'])).toEqual([
      'the voice wiring could not be attached',
    ]);
  });

  it('[F10] a store that refuses a listener for the end of calls is logged, and every call then gets no facades', () => {
    const bench = serviceDeps();
    const services = createRegisterServices({ ...bench.deps, faults: null });
    const wiring = createVoiceWiring({
      services: () => services,
      scheduler: bench.scheduler,
      logger: bench.deps.logger,
    });
    const store: CallStore = {
      ...createTestCallStore(),
      onEnded() {
        throw new Error('no listener is taken');
      },
    };

    expect(() => {
      wiring.attach(store);
    }).not.toThrow();
    expect(wiring.facadesFor(CALL)).toBeUndefined();
    expect(bench.capture.records().map((record) => record['msg'])).toEqual([
      'the end of calls cannot be heard',
    ]);
  });

  it('[F10] a call asked for twice is a programming mistake: the second request throws and the first facades stay the call’s', () => {
    const bench = serviceDeps();
    const services = createRegisterServices({ ...bench.deps, faults: null });
    const wiring = createVoiceWiring({
      services: () => services,
      scheduler: bench.scheduler,
      logger: bench.deps.logger,
    });
    wiring.attach(createTestCallStore());
    const first = wiring.facadesFor(CALL);
    expect(first).toBeDefined();
    expect(() => wiring.facadesFor(CALL)).toThrow();
    expect(first?.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
  });
});
