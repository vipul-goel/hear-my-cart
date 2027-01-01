/*
 * The solo demos at the composition root: what the app hands them, what they are handed of a call,
 * and how the end of a call ends its demo. The factory of the demos and the factory of register
 * cores are watched as the app calls them; every other part is the real one, except that the demos
 * of most tests below are stand-ins that only record what they are asked. How a call goes over to
 * its demo is tested in `solo-calls.test.ts`.
 */
import type { CallHandle } from '@hear-my-cart/contracts';
import { createSeededRandom, err, ok } from '@hear-my-cart/domain/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp, type App } from '../app.js';
import { createLogger } from '../logging/index.js';
import { callHandle, serviceDeps } from '../services/bus/test-support.js';
import type * as CashierModule from '../services/cashier/index.js';
import {
  SOLO_SIGNALS,
  type BasketView,
  type SoloDemo,
  type SoloMode,
  type VoiceFacades,
} from '../services/facade.js';
import { createFaultSwitch } from '../services/faults.js';
import type { RegisterCoreDeps, RegisterServices } from '../services/ports.js';
import { createRegisterServices } from '../services/register-services.js';
import { RECEIPT_DELAY_MS } from '../solo/actor/index.js';
import type * as SoloModule from '../solo/index.js';
import { createSimulatedCashier, createSoloMode, type SoloModeDeps } from '../solo/index.js';
import { createVoiceWiring, type VoiceWiring } from './compose.js';
import {
  APPLIED,
  CALL_A,
  CALL_B,
  COFFEE,
  LANE_A,
  LANE_B,
  callSidOf,
  countingBus,
  createTestCallStore,
  scanWholeBill,
  servicesOfApp,
  type AcceptedCall,
} from './test-support.js';

/** What was built in this file, in order: the demos of an app, and register cores. */
const built = vi.hoisted(
  () =>
    [] as (
      | { readonly what: 'demos'; readonly deps: SoloModeDeps; readonly mode: SoloMode }
      | { readonly what: 'core'; readonly deps: RegisterCoreDeps }
    )[],
);

vi.mock('../solo/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof SoloModule>();
  return {
    ...original,
    createSoloMode: (deps: SoloModeDeps): SoloMode => {
      const mode = original.createSoloMode(deps);
      built.push({ what: 'demos', deps, mode });
      return mode;
    },
  };
});

vi.mock('../services/cashier/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof CashierModule>();
  return {
    ...original,
    createRegisterCore: (deps: RegisterCoreDeps) => {
      built.push({ what: 'core', deps });
      return original.createRegisterCore(deps);
    },
  };
});

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  built.length = 0;
});

/* ------------------------------------------------------------------------------------------ *
 * What the app hands the demos
 * ------------------------------------------------------------------------------------------ */

/** The real app, and the one set of demos and the one register core it was built with. */
async function startApp() {
  const { deps, scheduler } = serviceDeps();
  const { config } = deps;
  const app = await buildApp({
    ...deps,
    config: config as App['context']['config'],
    webRoot: null,
  });
  apps.push(app);
  const demos = built.flatMap((entry) => (entry.what === 'demos' ? [entry] : []));
  const cores = built.flatMap((entry) => (entry.what === 'core' ? [entry.deps] : []));
  const [made] = demos;
  const [core] = cores;
  if (made === undefined || demos.length !== 1) throw new Error('expected one set of demos');
  if (core === undefined || cores.length !== 1) throw new Error('expected one register core');
  const { deps: handed, mode } = made;
  return { app, scheduler, handed, mode, core, services: servicesOfApp(app.fastify) };
}

/** Every object and function that can be reached from a value through what its objects hold. */
function reachableFrom(root: unknown): ReadonlySet<unknown> {
  const seen = new Set<unknown>();
  const waiting: unknown[] = [root];
  while (waiting.length > 0) {
    const value = waiting.pop();
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Map) {
      for (const [key, held] of value as Map<unknown, unknown>) waiting.push(key, held);
    }
    if (value instanceof Set) waiting.push(...(value as Set<unknown>));
    for (const key of Reflect.ownKeys(value)) {
      const property = Reflect.getOwnPropertyDescriptor(value, key);
      if (property !== undefined && 'value' in property) waiting.push(property.value as unknown);
    }
    waiting.push(Object.getPrototypeOf(value) as unknown);
  }
  return seen;
}

/** The parts of the app's register services that can be reached from a value, by name. */
function servicesReachedFrom(root: unknown, services: RegisterServices): string[] {
  const reached = reachableFrom(root);
  const parts: Readonly<Record<string, unknown>> = { ...services, services };
  return Object.keys(parts).filter((name) => reached.has(parts[name]));
}

describe('[F01] what the app hands its solo demos', () => {
  it('[F01] configuration, logger, clock, scheduler, random source and the factory of the simulated cashier, and nothing else', async () => {
    const { app, handed } = await startApp();
    const { config, logger, clock, scheduler, random } = app.context;
    expect(Object.keys(handed).sort()).toEqual(
      ['config', 'logger', 'clock', 'scheduler', 'random', 'createCashier'].sort(),
    );
    expect(Reflect.ownKeys(handed)).toHaveLength(6);
    expect(handed.config).toBe(config);
    expect(handed.logger).toBe(logger);
    expect(handed.clock).toBe(clock);
    expect(handed.scheduler).toBe(scheduler);
    expect(handed.random).toBe(random);
    expect(handed.createCashier).toBe(createSimulatedCashier);
  });

  it('[F01] nothing it hands over is, or holds, any part of the register’s services, or the app that shares them', async () => {
    const { app, handed, services } = await startApp();
    // A development app has every part, the fault switch included.
    expect(Object.values(services)).not.toContain(null);
    expect(servicesReachedFrom(handed, services)).toEqual([]);
    expect(reachableFrom(handed).has(app.fastify)).toBe(false);

    // The same search finds each part where it is handed over, however deep, and through the app.
    for (const [name, part] of Object.entries(services) as [string, unknown][]) {
      const planted = { ...handed, logger: { a: new Map([['b', [{ [Symbol('c')]: part }]]]) } };
      expect(servicesReachedFrom(planted, services)).toContain(name);
    }
    expect(servicesReachedFrom({ ...handed, root: app.fastify }, services)).toContain('services');
  });

  it('[F01] the demos are built before the app has any register, and never again', async () => {
    const { app, services, scheduler } = await startApp();
    expect(built.map((entry) => entry.what)).toEqual(['demos', 'core']);
    services.openLane(LANE_A);
    const wiring = app.fastify.getDecorator<VoiceWiring>('voiceWiring');
    expect(wiring.facadesFor({ handle: CALL_A, callSid: callSidOf('a') })).toBeDefined();
    await scheduler.advanceByAsync(0);
    expect(built.map((entry) => entry.what)).toEqual(['demos', 'core']);
  });

  it('[F01] the app’s own register is built with no mode, so every lane opened in the app is staffed, also after a Reset', async () => {
    const { core, services } = await startApp();
    expect('mode' in core).toBe(false);
    for (const lane of [LANE_A, LANE_B]) {
      services.openLane(lane);
      expect(services.store.current(lane)?.basket).toMatchObject({ mode: 'staffed', lane });
      const reset = services.cashier.act({ kind: 'lane', lane }, { type: 'Reset', generation: 1 });
      expect(await reset).toEqual(APPLIED);
      expect(services.store.current(lane)?.basket).toMatchObject({
        mode: 'staffed',
        lane,
        generation: 2,
      });
    }
  });

  it('[F01] 1 at the welcome gives a call of the app its own demo, with a register built then and an empty bill that its simulated cashier scans; a staffed lane beside it, and the app’s bus, see nothing of it or of a change in it', async () => {
    const { app, scheduler, core, services } = await startApp();
    const { bus, cashier, pairing, requests, store } = services;
    const lane = { kind: 'lane', lane: LANE_A } as const;
    services.openLane(LANE_A);
    expect(await cashier.act(lane, { type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await cashier.act(lane, { type: 'IssueCode', generation: 1 })).toEqual(APPLIED);
    const delivered: unknown[] = [];
    bus.subscribeLane(LANE_A, (message) => delivered.push(message));
    bus.subscribeCall(CALL_A, (message) => delivered.push(message));
    const staffed = () =>
      structuredClone({
        lane: store.current(LANE_A),
        pairing: pairing.laneView(LANE_A),
        cards: requests.openCards(LANE_A),
        link: pairing.linkOf(CALL_A),
        call: pairing.callPairing(CALL_A),
        otherLane: store.hasLane(LANE_B),
        delivered,
      });
    const before = staffed();
    expect(before.lane?.basket).toMatchObject({ generation: 1, totalPaise: 114_000 });

    const wiring = app.fastify.getDecorator<VoiceWiring>('voiceWiring');
    const facades = wiring.facadesFor({ handle: CALL_A, callSid: callSidOf('a') });
    if (facades === undefined) throw new Error('expected the call to get its facades');
    expect(built.map((entry) => entry.what)).toEqual(['demos', 'core']);
    expect(facades.session.startSolo()).toEqual({ ok: true, value: null });
    expect(facades.session.standing()).toEqual({ state: 'solo' });
    // One more register was built, at the start: a solo one, on a bus of its own.
    const cores = built.flatMap((entry) => (entry.what === 'core' ? [entry.deps] : []));
    expect(cores.map(({ mode }) => mode)).toEqual([undefined, 'solo']);
    expect(cores[0]).toBe(core);
    expect(cores[1]?.bus).not.toBe(core.bus);

    // The bill can be read as soon as the start answers, and nothing is on it yet.
    expect(facades.query.view()).toMatchObject({
      available: true,
      mode: 'solo',
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
      changes: [],
    });
    await scanWholeBill(facades, () => scheduler.advanceByAsync(0));
    expect(facades.query.view()).toMatchObject({ state: 'SCANNING', totalPaise: 114_000 });
    expect(staffed()).toEqual(before);

    sendOneCoffee(CALL_A, facades);
    await scheduler.advanceByAsync(0);
    expect(facades.session.soloSignal('advance')).toEqual({ ok: true, value: null });
    await scheduler.advanceByAsync(0);
    expect(facades.query.view()).toMatchObject({ totalPaise: 90_000 });
    expect(staffed()).toEqual(before);
    expect(built).toHaveLength(3);

    // The same look at the lane shows a change that is made there.
    expect(await cashier.act(lane, { type: 'Scan', generation: 1, sku: COFFEE })).toEqual(APPLIED);
    expect(staffed()).not.toEqual(before);
    expect(delivered).not.toEqual([]);
    expect(facades.query.view()).toMatchObject({ totalPaise: 90_000 });
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A call and its demo
 * ------------------------------------------------------------------------------------------ */

/**
 * One thing that was asked of the demos, with all its arguments, or a step of a call's end at the
 * register's services.
 */
type Asked = readonly [what: string, ...args: unknown[]];

/** What a test has fail: a step of a call's end, by name. */
type Failing =
  | 'the mute of the demo'
  | 'the close of the demo'
  | 'the hang-up at the requests'
  | 'the hang-up at pairing'
  | 'the end of a subscription';

/** The bill of a stand-in: no staffed call of this file ever has this view. */
const DEMO_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });
const NONE = (): null => null;
const NO_SUBSCRIPTION = (): (() => void) => () => undefined;

/**
 * The voice wiring over real register services, with the steps of a call's end at the services
 * recorded. Its demos are stand-ins that start for every call and only record what they are asked,
 * unless a test gives others, or null for a wiring without any. Anything asked of them but `start`
 * throws.
 */
function createWorld(given?: SoloMode | null) {
  const { scheduler, capture, deps } = serviceDeps();
  const real = createRegisterServices({ ...deps, faults: createFaultSwitch() });
  const asked: Asked[] = [];
  const failing = new Set<Failing>();
  const fail = (step: Failing): void => {
    if (failing.has(step)) throw new Error('a step of the end fails');
  };
  const counted = countingBus(real.bus);
  const services: RegisterServices = {
    ...real,
    bus: {
      ...counted.bus,
      subscribeCall(call, listener) {
        const end = counted.bus.subscribeCall(call, listener);
        return () => {
          asked.push(['the call’s own facades close', call]);
          end();
          fail('the end of a subscription');
        };
      },
    },
    requests: {
      ...real.requests,
      callEnded(scope) {
        asked.push(['requests hear the hang-up']);
        fail('the hang-up at the requests');
        real.requests.callEnded(scope);
      },
    },
    pairing: {
      ...real.pairing,
      callEnded(call) {
        asked.push(['pairing hears the hang-up', call]);
        fail('the hang-up at pairing');
        return real.pairing.callEnded(call);
      },
    },
  };

  let busy = false;
  /** Runs inside the start of a stand-in. */
  let duringStart: () => void = () => undefined;
  /** Every demo the stand-ins gave, in order. */
  const demos: SoloDemo[] = [];
  const standIn = (call: CallHandle): SoloDemo => {
    const ended = new Set<string>();
    // A second mute or close of a demo does nothing, so only the first is recorded.
    const end = (what: string): void => {
      if (!ended.has(what)) asked.push([what, call]);
      ended.add(what);
    };
    return {
      query: { view: () => DEMO_VIEW, onNotice: NO_SUBSCRIPTION, close: () => undefined },
      draft: {
        create: () => ({ ok: false, error: 'unavailable' }),
        createAddition: () => ({ ok: false, error: 'unavailable' }),
        createTopic: () => ({ ok: false, error: 'unavailable' }),
        current: NONE,
        targetVersion: NONE,
        discard: () => undefined,
      },
      request: {
        open: NONE,
        latest: NONE,
        submit: () => ({ ok: false, error: 'notLinked' }),
        withdraw: () => Promise.resolve({ ok: false, error: 'notLinked' }),
      },
      signal(...args) {
        asked.push(['signal', call, ...args]);
        return ok(null);
      },
      onMessage: NO_SUBSCRIPTION,
      busy: () => busy,
      mute() {
        end('mute');
        fail('the mute of the demo');
      },
      close() {
        end('close');
        fail('the close of the demo');
      },
    };
  };
  const solo: SoloMode = {
    start(...args) {
      asked.push(['start', ...args]);
      if (given) return given.start(...args);
      duringStart();
      const demo = standIn(args[0]);
      demos.push(demo);
      return ok(demo);
    },
  };
  const offered = new Proxy(solo, {
    get(target, name, receiver): unknown {
      if (!(name in target)) throw new Error(`The demos do not offer ${String(name)}.`);
      return Reflect.get(target, name, receiver);
    },
  });
  const store = createTestCallStore();
  const wiring = createVoiceWiring({
    services: () => services,
    scheduler,
    logger: deps.logger,
    ...(given === null ? {} : { solo: offered }),
  });
  wiring.attach(store);

  return {
    services: real,
    scheduler,
    capture,
    asked,
    failing,
    wiring,
    demos,
    /** The solo mode the wiring was given, as it was made and as it was handed over. */
    modes: [solo, offered],
    subscriptions: counted.standing,
    setBusy(value: boolean): void {
      busy = value;
    },
    whileStarting(work: () => void): void {
      duringStart = work;
    },
    connect(handle: CallHandle, letter: string) {
      const call: AcceptedCall = Object.freeze({ handle, callSid: callSidOf(letter) });
      store.connected(call);
      const facades = wiring.facadesFor(call);
      if (facades === undefined) throw new Error('expected the call to get its facades');
      const heard: unknown[] = [];
      facades.session.onMessage((message) => heard.push(message));
      return { handle, facades, heard, hangUp: () => store.end(call.callSid, 'socket') };
    },
    /** The cashier's Issue code: the six digits a caller types. */
    async issueCode(lane: typeof LANE_A): Promise<string> {
      const { generation } = real.store.current(lane)?.basket ?? { generation: 0 };
      expect(
        await real.cashier.act({ kind: 'lane', lane }, { type: 'IssueCode', generation }),
      ).toEqual(APPLIED);
      const code = real.pairing.laneView(lane)?.state.code;
      if (code === null || code === undefined) throw new Error('expected an issued code');
      return code;
    },
    async acceptCaller(lane: typeof LANE_A): Promise<void> {
      const view = real.pairing.laneView(lane);
      const offer = view?.offer;
      if (view === null || offer === null || offer === undefined) {
        throw new Error('expected an offer');
      }
      expect(
        await real.cashier.act(
          { kind: 'lane', lane },
          { type: 'AcceptPair', generation: view.generation, offerId: offer.offerId },
        ),
      ).toEqual(APPLIED);
    },
    outcomes: () =>
      capture
        .records()
        .filter((record) => record['event'] === 'callTornDown')
        .map((record) => [record['call'], record['outcome']]),
    failuresLogged: () =>
      capture.records().filter((record) => Number(record['level']) >= 50).length,
  };
}

type World = ReturnType<typeof createWorld>;

/** A call linked to lane A through its own facades, with the sample on the lane. */
async function linkedCall(world: World) {
  world.services.openLane(LANE_A);
  const call = world.connect(CALL_A, 'a');
  const { session } = call.facades;
  expect(session.enterCode(await world.issueCode(LANE_A)).ok).toBe(true);
  expect(session.confirmLane().ok).toBe(true);
  await world.acceptCaller(LANE_A);
  expect(session.standing()).toEqual({ state: 'linked', lane: LANE_A });
  expect(
    await world.services.cashier.act(
      { kind: 'lane', lane: LANE_A },
      { type: 'LoadSample', generation: 1 },
    ),
  ).toEqual(APPLIED);
  return call;
}

/**
 * A call in a demo that pairing holds as linked to lane A all the same. No call can get there by
 * its facades, which take no pairing step in a demo: the link is made at the services, so that
 * every step of the call's end has something to do, and can fail.
 */
async function demoCallWithLink(world: World) {
  world.services.openLane(LANE_A);
  const call = world.connect(CALL_A, 'a');
  expect(call.facades.session.startSolo()).toEqual({ ok: true, value: null });
  const { pairing } = world.services;
  expect(pairing.enterCode(CALL_A, await world.issueCode(LANE_A), null).ok).toBe(true);
  expect(pairing.shopperConfirm(CALL_A).ok).toBe(true);
  await world.acceptCaller(LANE_A);
  expect(pairing.linkOf(CALL_A)).not.toBeNull();
  expect(call.facades.session.standing()).toEqual({ state: 'solo' });
  world.asked.length = 0;
  return call;
}

/** The shopper's request for one coffee on the call's bill, confirmed, and its approval. */
async function approvedRequest(world: World, facades: VoiceFacades): Promise<unknown[]> {
  const coffee = world.services.store
    .current(LANE_A)
    ?.basket.lines.find((line) => line.sku === COFFEE);
  if (coffee === undefined) throw new Error('expected the coffee line');
  const drafted = facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
  if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
  const { draftId, lineVersion } = drafted.value.draft;
  const sent = facades.request.submit({
    id: 'confirmation-1',
    call: CALL_A,
    subject: { kind: 'draft', draftId },
    targetVersion: lineVersion,
    state: 'consumed',
  });
  if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
  const { generation, requestId, version } = sent.value;
  expect(
    await world.services.cashier.act(
      { kind: 'lane', lane: LANE_A },
      { type: 'ApplyRequest', generation, requestId, requestVersion: version },
    ),
  ).toEqual(APPLIED);
  await world.scheduler.advanceByAsync(0);
  return [drafted, sent, facades.request.latest()];
}

describe('[F01] what the solo demos are handed of a call', () => {
  it('[F01] nothing as it connects, and its handle alone as it starts its demo; another call stays as it was', async () => {
    const world = createWorld();
    const solo = world.connect(CALL_B, 'b');
    const other = world.connect(CALL_A, 'a');
    expect(world.asked).toEqual([]);

    expect(solo.facades.session.startSolo()).toEqual({ ok: true, value: null });
    // Every argument of the start is recorded, so there was one.
    expect(world.asked).toEqual([['start', CALL_B]]);
    expect(solo.facades.query.view()).toBe(DEMO_VIEW);
    expect(solo.facades.session.standing()).toEqual({ state: 'solo' });

    expect(other.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
    world.services.openLane(LANE_A);
    const code = await world.issueCode(LANE_A);
    expect(solo.facades.session.enterCode(code)).toEqual({ ok: false, error: 'solo' });
    expect(other.facades.session.enterCode(code).ok).toBe(true);
    expect(world.asked).toHaveLength(1);
  });

  it('[F01] nothing of a whole staffed call, also when it asks for a demo; 9 and 8 of a solo call come to its demo as signals', async () => {
    const world = createWorld();
    const staffed = await linkedCall(world);
    await approvedRequest(world, staffed.facades);
    expect(world.services.store.current(LANE_A)?.basket.totalPaise).toBe(90_000);
    expect(
      await world.services.cashier.act(
        { kind: 'lane', lane: LANE_A },
        { type: 'Ready', generation: 1 },
      ),
    ).toEqual(APPLIED);
    expect(staffed.facades.query.view()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
    expect(staffed.facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    for (const signal of SOLO_SIGNALS) staffed.facades.session.soloSignal(signal);
    expect(world.asked).toEqual([]);

    const solo = world.connect(CALL_B, 'b');
    solo.facades.session.startSolo();
    solo.facades.session.soloSignal('advance');
    solo.facades.session.soloSignal('reviewTotal');
    expect(world.asked).toEqual([
      ['start', CALL_B],
      ['signal', CALL_B, 'advance'],
      ['signal', CALL_B, 'reviewTotal'],
    ]);
    // What the voice side holds of the wiring has no other way in.
    expect(Object.keys(world.wiring).sort()).toEqual(['attach', 'facadesFor']);
    expect(Object.keys(solo.facades).sort()).toEqual(['draft', 'query', 'request', 'session']);
  });
});

/*
 * What the voice side is given, searched for the two objects it must never have: the demo of a
 * call, which can be muted and closed, and the solo mode, which can start one for any call.
 *
 * The walk follows every property, symbol, prototype, map and set of what voice code receives, and
 * of what it is answered and told. So it shows that neither object lies anywhere in that data. It
 * cannot look inside a function: the facades do hold the demo in their closures, as they must. What
 * voice code can do through a closure is call it, so the second test fixes the list of functions
 * there are, all frozen in place; none of them is a demo's `mute`, `close` or `busy` or the mode's
 * `start`, and the walk over the answers shows that none gives either object back.
 */
describe('[F01] neither a demo nor the solo mode is ever given to the voice side', () => {
  /** Everything one call's dialog receives from before its demo to after it, and the wiring. */
  async function everythingGiven() {
    const world = createWorld();
    const line = 'line-1' as Parameters<VoiceFacades['draft']['create']>[0];
    const draftId = 'draft-1' as Parameters<VoiceFacades['draft']['discard']>[0];
    const consent = {
      id: 'confirmation-1',
      call: CALL_A,
      subject: { kind: 'draft', draftId },
      targetVersion: 1,
      state: 'consumed',
    } as const;
    const { facades, heard } = world.connect(CALL_A, 'a');
    const { query, draft, request, session } = facades;
    const told: unknown[] = [];
    query.onNotice((notice) => told.push(notice));
    const answers = async (): Promise<unknown[]> => [
      ...[query.view(), draft.current(), request.open(), request.latest(), session.standing()],
      ...[draft.create(line, { kind: 'remove' }), draft.targetVersion(draftId)],
      ...[request.submit(consent), await request.withdraw(consent)],
      ...SOLO_SIGNALS.map((signal) => session.soloSignal(signal)),
      ...[session.enterCode('000'), session.confirmLane(), session.rejectLane()],
      ...[query.onNotice(() => undefined), session.onMessage(() => undefined)],
    ];
    const before = { facades: { ...facades }, answers: await answers() };
    const started = session.startSolo();
    const after = { facades, answers: await answers(), again: session.startSolo() };
    const [demo] = world.demos;
    if (demo === undefined || told.length === 0) throw new Error('expected a demo, and its notice');
    const given = { wiring: world.wiring, before, started, after, told, heard };
    const [mode, modeAsHanded] = world.modes;
    const sought = { demo, mode, modeAsHanded };
    return { given, sought };
  }

  it('[F01] neither is in anything a call’s dialog or the voice plugin receives, before or after the demo started', async () => {
    const { given, sought } = await everythingGiven();
    const names = Object.keys(sought) as (keyof typeof sought)[];
    const findIn = (root: unknown): string[] => {
      const reached = reachableFrom(root);
      return names.filter((name) => reached.has(sought[name]));
    };
    expect(names).toHaveLength(3);
    expect(findIn(given)).toEqual([]);
    // It did reach the functions of the facades and of the wiring, and what the demo answered.
    const reached = reachableFrom(given);
    const functions = [given.after.facades.session, given.wiring].flatMap(
      (held) => Object.values(held) as unknown[],
    );
    expect(functions).toHaveLength(9);
    for (const one of [...functions, DEMO_VIEW]) expect(reached.has(one)).toBe(true);

    // The same search finds each of them in an answer, in a map, under a symbol, as a prototype,
    // and as a property of one of the functions.
    for (const name of names) {
      const object: object | undefined = sought[name];
      if (object === undefined) throw new Error(`expected the ${name}`);
      for (const planted of [
        { ok: true, value: object },
        new Map([['call', [object]]]),
        { [Symbol('held')]: object },
        Object.create(object) as unknown,
        Object.assign(() => undefined, { held: object }),
      ]) {
        expect(findIn({ ...given, planted })).toEqual([name]);
      }
    }
    // What it cannot find, as said above: an object that only a function holds.
    expect(findIn({ planted: () => sought.demo })).toEqual([]);
  });

  it('[F01] the functions it can call are these and no others, before and after the demo started', async () => {
    const { given } = await everythingGiven();
    const FACADES = {
      query: ['close', 'onNotice', 'view'],
      draft: ['create', 'createAddition', 'createTopic', 'current', 'discard', 'targetVersion'],
      request: ['latest', 'open', 'submit', 'withdraw'],
      session: [
        ...['confirmLane', 'enterCode', 'onMessage', 'rejectLane', 'soloSignal', 'standing'],
        'startSolo',
      ],
    };
    const { facades } = given.after;
    for (const listed of [given.before.facades, facades]) {
      expect(Reflect.ownKeys(listed).sort()).toEqual(Object.keys(FACADES).sort());
      for (const [group, methods] of Object.entries(FACADES)) {
        const own = listed[group as keyof VoiceFacades];
        expect(Reflect.ownKeys(own).sort(), group).toEqual(methods);
        expect(Object.values(own).every((method) => typeof method === 'function')).toBe(true);
        expect(Object.isFrozen(own), group).toBe(true);
      }
    }
    expect(Object.isFrozen(facades)).toBe(true);
    expect(Reflect.ownKeys(given.wiring).sort()).toEqual(['attach', 'facadesFor']);
    expect(Object.isFrozen(given.wiring)).toBe(true);
  });

  it('[F01] nor is the app’s own solo mode in the wiring the app shares, or in the facades it gives', async () => {
    const { app, mode } = await startApp();
    const wiring = app.fastify.getDecorator<VoiceWiring>('voiceWiring');
    const facades = wiring.facadesFor({ handle: CALL_A, callSid: callSidOf('a') });
    const started = facades?.session.startSolo();
    expect(started).toBeDefined();
    expect(reachableFrom({ wiring, facades, started }).has(mode)).toBe(false);
    expect(reachableFrom({ wiring, facades, started, planted: [mode] }).has(mode)).toBe(true);
  });
});

describe('[T02] the end of a call and its solo demo', () => {
  it('[T02] the end of a call mutes its demo first, and closes it before the call’s own facades, once, and no other call’s', () => {
    const world = createWorld();
    const call = world.connect(CALL_A, 'a');
    const other = world.connect(CALL_B, 'b');
    call.facades.session.startSolo();
    other.facades.session.startSolo();
    world.asked.length = 0;

    expect(call.hangUp()).toBe('ended');
    expect(world.asked).toEqual([
      ['mute', CALL_A],
      ['pairing hears the hang-up', CALL_A],
      ['close', CALL_A],
      ['the call’s own facades close', CALL_A],
    ]);
    expect(call.hangUp()).toBe('already-ended');
    world.scheduler.advanceBy(60_000);
    expect(world.asked).toHaveLength(4);
    expect(world.outcomes()).toEqual([[CALL_A, 'ended']]);
    expect(other.facades.session.standing()).toEqual({ state: 'solo' });
  });

  const AT_THE_SERVICES: readonly Failing[] = [
    'the hang-up at the requests',
    'the hang-up at pairing',
    'the end of a subscription',
  ];

  it.each<Failing>(['the mute of the demo', 'the close of the demo', ...AT_THE_SERVICES])(
    '[T02] when %s throws, the demo is still muted and closed once, and the call’s own facades are closed too',
    async (step) => {
      const world = createWorld();
      const call = await demoCallWithLink(world);
      expect(world.subscriptions()).toBeGreaterThan(0);
      world.failing.add(step);

      expect(call.hangUp()).toBe('ended');
      await world.scheduler.advanceByAsync(0);
      expect(world.asked.filter(([what]) => what === 'mute' || what === 'close')).toEqual([
        ['mute', CALL_A],
        ['close', CALL_A],
      ]);
      expect(world.asked.at(-1)).toEqual(['the call’s own facades close', CALL_A]);
      expect(world.outcomes()).toHaveLength(1);
      expect(world.subscriptions()).toBe(0);
      expect(call.facades.session.standing().state).toBe('unpaired');
      expect(call.facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
      // The failure was seen, and logged.
      expect(world.failuresLogged()).toBeGreaterThan(0);
    },
  );

  it.each(AT_THE_SERVICES)(
    '[T02] when %s throws at the end of a staffed call, its facades are still closed, and no demo hears of it',
    async (step) => {
      const world = createWorld();
      const call = await linkedCall(world);
      expect(world.subscriptions()).toBeGreaterThan(0);
      world.asked.length = 0;
      const heard = call.heard.length;
      world.failing.add(step);

      expect(call.hangUp()).toBe('ended');
      await world.scheduler.advanceByAsync(0);
      const ofDemos = ['start', 'signal', 'mute', 'close'];
      expect(world.asked.filter(([what]) => ofDemos.includes(what))).toEqual([]);
      expect(world.outcomes()).toHaveLength(1);
      // Nothing reaches the facades, they follow no basket, and nothing listens.
      expect(world.subscriptions()).toBe(0);
      expect(call.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
      expect(call.facades.session.standing().state).toBe('unpaired');
      world.services.bus.announce({ kind: 'call', callHandle: CALL_A }, { kind: 'basketReady' });
      expect(call.heard).toHaveLength(heard);
      expect(world.failuresLogged()).toBeGreaterThan(0);
    },
  );

  it('[T02] an end that comes while a demo is busy mutes the call at once, and waits with the rest for the scheduler’s next turn', async () => {
    const world = createWorld();
    const call = world.connect(CALL_A, 'a');
    call.facades.session.startSolo();
    world.asked.length = 0;

    world.setBusy(true);
    expect(call.hangUp()).toBe('ended');
    expect(world.asked).toEqual([['mute', CALL_A]]);
    expect(world.outcomes()).toEqual([]);
    expect(call.facades.session.standing().state).toBe('unpaired');
    expect(call.facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    world.setBusy(false);
    expect(world.asked).toEqual([['mute', CALL_A]]);

    await world.scheduler.advanceByAsync(0);
    expect(world.asked).toEqual([
      ['mute', CALL_A],
      ['pairing hears the hang-up', CALL_A],
      ['close', CALL_A],
      ['the call’s own facades close', CALL_A],
    ]);
    expect(world.outcomes()).toEqual([[CALL_A, 'endedLater']]);
  });

  it('[T02] a staffed call that ends while the demo of another is busy waits too, muted, and leaves that demo alone', async () => {
    const world = createWorld();
    const staffed = await linkedCall(world);
    const solo = world.connect(CALL_B, 'b');
    solo.facades.session.startSolo();
    world.asked.length = 0;

    world.setBusy(true);
    expect(staffed.hangUp()).toBe('ended');
    expect(world.asked).toEqual([]);
    expect(world.outcomes()).toEqual([]);
    // Pairing still has the link, so only facades that are muted say that the call is unpaired.
    expect(world.services.pairing.callPairing(CALL_A).state).toBe('linked');
    expect(staffed.facades.session.standing().state).toBe('unpaired');
    await world.scheduler.advanceByAsync(0);
    expect(world.asked).toEqual([
      ['requests hear the hang-up'],
      ['pairing hears the hang-up', CALL_A],
      ['the call’s own facades close', CALL_A],
    ]);
    expect(world.outcomes()).toEqual([[CALL_A, 'endedLater']]);
    expect(solo.facades.session.standing()).toEqual({ state: 'solo' });
  });

  it('[T02] a call that hangs up inside the start of its demo does not get it: the demo is muted and closed at once, and the rest of the end comes later', async () => {
    const world = createWorld();
    const call = world.connect(CALL_A, 'a');
    world.whileStarting(() => {
      expect(call.hangUp()).toBe('ended');
    });
    expect(call.facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    expect(world.asked).toEqual([
      ['start', CALL_A],
      ['mute', CALL_A],
      ['close', CALL_A],
    ]);
    expect(world.outcomes()).toEqual([]);
    await world.scheduler.advanceByAsync(0);
    expect(world.asked.slice(3)).toEqual([
      ['pairing hears the hang-up', CALL_A],
      ['the call’s own facades close', CALL_A],
    ]);
    expect(world.outcomes()).toEqual([[CALL_A, 'endedLater']]);
    expect(world.subscriptions()).toBe(0);
  });

  it('[T02] a mute of the demo that throws still mutes the call’s own facades at once, while the rest of its end waits', async () => {
    const world = createWorld();
    const call = await demoCallWithLink(world);
    world.setBusy(true);
    world.failing.add('the mute of the demo');
    expect(call.hangUp()).toBe('ended');
    expect(world.outcomes()).toEqual([]);
    // Pairing still has the link, so only facades that are muted say that the call is unpaired.
    expect(world.services.pairing.callPairing(CALL_A).state).toBe('linked');
    expect(call.facades.session.standing().state).toBe('unpaired');
    await world.scheduler.advanceByAsync(0);
    expect(world.outcomes()).toEqual([[CALL_A, 'endedLater']]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The app's own demos, and demos that refuse
 * ------------------------------------------------------------------------------------------ */

const CALL_C = callHandle('callerc');

/** Demos none of which can be built: every start is refused, and nothing is made for it. */
const REFUSING: SoloMode = { start: () => err('unavailable') };

/**
 * A world with the app's own demos, on the clock, scheduler and log of that world. They draw from a
 * random source of their own, so that what they draw changes no identifier of a staffed call.
 */
function createOwnWorld() {
  const { deps } = serviceDeps({ random: createSeededRandom(11) });
  let demos: SoloMode | null = null;
  const world = createWorld({
    start(call) {
      if (demos === null) throw new Error('expected the demos of the world');
      return demos.start(call);
    },
  });
  const { scheduler, capture } = world;
  demos = createSoloMode({
    ...deps,
    clock: scheduler,
    scheduler,
    logger: createLogger({ destination: capture.destination }),
    createCashier: createSimulatedCashier,
  });
  return { demos, world, settle: () => scheduler.advanceByAsync(0) };
}

const coresBuilt = (): number => built.filter((entry) => entry.what === 'core').length;

/** The request for one coffee on the bill the call has now, confirmed. */
function sendOneCoffee(call: CallHandle, facades: VoiceFacades): void {
  const view = facades.query.view();
  if (!view.available) throw new Error(`expected the bill, not ${view.reason}`);
  const coffee = view.lines.find((line) => line.item.sku === COFFEE);
  if (coffee === undefined) throw new Error('expected the coffee line');
  const drafted = facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
  if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
  const { draftId, lineVersion } = drafted.value.draft;
  const sent = facades.request.submit({
    id: 'confirmation-of-the-demo',
    call,
    subject: { kind: 'draft', draftId },
    targetVersion: lineVersion,
    state: 'consumed',
  });
  if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
}

/**
 * 1, then 9, 8 and a scan on this call at this standing: the start is refused for this reason and
 * the signals as `notSolo`, the call and lane A stay as they were, and no register is built.
 */
function expectRefused(
  world: World,
  call: ReturnType<World['connect']>,
  state: string,
  refusal: 'unavailable' | 'callBusy',
): void {
  const { session, query } = call.facades;
  const seen = () =>
    JSON.stringify([
      session.standing(),
      query.view(),
      world.services.store.current(LANE_A),
      world.services.pairing.laneView(LANE_A),
      call.heard,
      world.subscriptions(),
    ]);
  const before = seen();
  const cores = coresBuilt();
  world.asked.length = 0;
  expect(session.standing().state).toBe(state);
  expect(session.startSolo()).toEqual({ ok: false, error: refusal });
  for (const signal of SOLO_SIGNALS) {
    expect(session.soloSignal(signal)).toEqual({ ok: false, error: 'notSolo' });
  }
  expect(seen()).toBe(before);
  // Only a live unpaired call is put to the demos, by its handle alone: the one they can refuse.
  expect(world.asked).toEqual(refusal === 'unavailable' ? [['start', call.handle]] : []);
  expect(coresBuilt()).toBe(cores);
}

describe('[F01] a start that is refused', () => {
  it('[F01] by demos that refuse, it is unavailable on an unpaired call and callBusy on any other, 8 and 9 are never a solo call’s, and none of it changes anything', async () => {
    const world = createWorld(REFUSING);
    world.services.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const { session } = call.facades;
    const cores = coresBuilt();

    expectRefused(world, call, 'unpaired', 'unavailable');
    expect(session.enterCode(await world.issueCode(LANE_A)).ok).toBe(true);
    expectRefused(world, call, 'reserved', 'callBusy');
    expect(session.rejectLane().ok).toBe(true);
    expectRefused(world, call, 'unpaired', 'unavailable');
    expect(session.enterCode(await world.issueCode(LANE_A)).ok).toBe(true);
    expect(session.confirmLane().ok).toBe(true);
    expectRefused(world, call, 'confirmed', 'callBusy');
    await world.acceptCaller(LANE_A);
    expectRefused(world, call, 'linked', 'callBusy');
    // No register was built for any of it.
    expect(coresBuilt()).toBe(cores);
    expect(world.failuresLogged()).toBe(0);
  });

  it('[F01] with the app’s own demos, it is callBusy on a reserved, confirmed, linked or ended call, which no demo hears of, and nothing is built or changed', async () => {
    const { world, settle } = createOwnWorld();
    world.services.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const { session } = call.facades;
    const cores = coresBuilt();

    expect(session.enterCode(await world.issueCode(LANE_A)).ok).toBe(true);
    expectRefused(world, call, 'reserved', 'callBusy');
    expect(session.confirmLane().ok).toBe(true);
    expectRefused(world, call, 'confirmed', 'callBusy');
    await world.acceptCaller(LANE_A);
    expectRefused(world, call, 'linked', 'callBusy');
    expect(call.hangUp()).toBe('ended');
    expectRefused(world, call, 'unpaired', 'callBusy');
    const early = world.connect(CALL_B, 'b');
    expect(early.hangUp()).toBe('ended');
    expectRefused(world, early, 'unpaired', 'callBusy');

    await settle();
    expect(coresBuilt()).toBe(cores);
    expect(world.failuresLogged()).toBe(0);
  });
});

describe('[F01] a call in one of the app’s own demos', () => {
  it('[F01] an unpaired call starts one, and 9 and 8 then reach its own simulated cashier; the call linked to a staffed lane beside it, and that lane, stay as they were', async () => {
    const { world, settle } = createOwnWorld();
    const staffed = await linkedCall(world);
    const seen = () =>
      JSON.stringify([
        staffed.facades.session.standing(),
        staffed.facades.query.view(),
        staffed.heard,
        world.services.store.current(LANE_A),
        world.services.pairing.laneView(LANE_A),
        world.services.requests.openCards(LANE_A),
      ]);
    const before = seen();
    const cores = coresBuilt();

    const call = world.connect(CALL_B, 'b');
    const { session, query } = call.facades;
    expect(session.startSolo()).toEqual({ ok: true, value: null });
    expect(session.standing()).toEqual({ state: 'solo' });
    expect(coresBuilt()).toBe(cores + 1);
    await scanWholeBill(call.facades, settle);
    expect(query.view()).toMatchObject({ mode: 'solo', state: 'SCANNING', totalPaise: 114_000 });

    expect(session.soloSignal('advance')).toEqual({ ok: false, error: 'nothingWaiting' });
    expect(session.soloSignal('reviewTotal')).toEqual({ ok: true, value: null });
    await settle();
    expect(query.view()).toMatchObject({ mode: 'solo', state: 'READY', totalPaise: 114_000 });
    expect(call.heard).toEqual([{ kind: 'announcement', announcement: { kind: 'basketReady' } }]);

    expect(seen()).toBe(before);
    expect(world.failuresLogged()).toBe(0);
    // The lane's own cashier marks it ready, and the same look shows that.
    expect(
      await world.services.cashier.act(
        { kind: 'lane', lane: LANE_A },
        { type: 'Ready', generation: 1 },
      ),
    ).toEqual(APPLIED);
    expect(seen()).not.toBe(before);
  });
});

describe('[F01] what a staffed call is told while the app has solo demos', () => {
  /**
   * Every answer and message of one staffed call, from its connection to its end, after another
   * that ended early and that asked for a demo first when `start` says so. `meanwhile` runs between
   * the steps of both.
   */
  async function transcript(
    world: World,
    start: boolean,
    meanwhile: () => Promise<void> = () => Promise.resolve(),
  ): Promise<string> {
    const said: unknown[] = [];
    world.services.openLane(LANE_B);
    const early = world.connect(CALL_B, 'b');
    if (start) early.facades.session.startSolo();
    const { query, session, draft, request } = early.facades;
    query.onNotice((notice) => said.push(notice));
    said.push(session.standing(), query.view(), session.enterCode('000'), session.standing());
    await meanwhile();
    said.push(session.confirmLane(), session.rejectLane(), draft.current(), request.open());
    said.push(early.hangUp(), session.standing(), session.enterCode('000000'));
    await meanwhile();

    const call = await linkedCall(world);
    call.facades.query.onNotice((notice) => said.push(notice));
    await meanwhile();
    said.push(call.facades.query.view(), await approvedRequest(world, call.facades));
    await meanwhile();
    said.push(call.facades.query.view(), call.facades.draft.current());
    said.push(call.hangUp(), call.facades.query.view(), call.heard, early.heard);
    return JSON.stringify(said);
  }

  it('[F01] after a start that was refused, exactly what it is told with no solo demos at all', async () => {
    const world = createWorld(REFUSING);
    const without = createWorld(null);
    const said = await transcript(world, true);
    expect(world.asked).toContainEqual(['start', CALL_B]);
    expect(said).toBe(await transcript(without, false));
    expect(said).toContain('VERIFIED');
    expect(without.asked.filter(([what]) => what === 'start')).toEqual([]);
  });

  it('[F01] while the demo of another call starts, changes its bill and is marked ready, exactly what it is told with no solo demos at all', async () => {
    const { world, settle } = createOwnWorld();
    const solo = world.connect(CALL_C, 'c');
    const { session, query } = solo.facades;
    const steps: (() => void | Promise<void>)[] = [
      async () => {
        expect(session.startSolo()).toEqual({ ok: true, value: null });
        await scanWholeBill(solo.facades, settle);
      },
      () => {
        sendOneCoffee(CALL_C, solo.facades);
      },
      () => {
        expect(session.soloSignal('advance')).toEqual({ ok: true, value: null });
      },
      () => {
        expect(query.view()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
        expect(session.soloSignal('reviewTotal')).toEqual({ ok: true, value: null });
      },
    ];
    const said = await transcript(world, false, async () => {
      await steps.shift()?.();
      await settle();
    });
    // The demo took every step, and its own call heard of each.
    expect(steps).toHaveLength(0);
    expect(query.view()).toMatchObject({ mode: 'solo', state: 'READY', totalPaise: 90_000 });
    expect(JSON.stringify(solo.heard)).toMatch(/QUEUED.*DELIVERED.*VERIFIED.*basketReady/);

    const without = createWorld(null);
    expect(said).toBe(await transcript(without, false));
    expect(said).toContain('VERIFIED');
    expect(without.asked.filter(([what]) => what === 'start')).toEqual([]);
    expect(world.failuresLogged()).toBe(0);
  });
});

describe('[F01] the end of a call that asked for a demo', () => {
  it('[F01] the app’s own demos offer a start and nothing else', () => {
    expect(Reflect.ownKeys(createOwnWorld().demos)).toEqual(['start']);
  });

  it('[F01] a call that was refused one ends as any other', () => {
    const world = createWorld(REFUSING);
    const call = world.connect(CALL_A, 'a');
    const other = world.connect(CALL_B, 'b');
    expect(call.facades.session.startSolo()).toEqual({ ok: false, error: 'unavailable' });
    expect(call.facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
    expect(call.hangUp()).toBe('ended');
    expect(other.hangUp()).toBe('ended');
    expect(world.outcomes()).toEqual([
      [CALL_A, 'ended'],
      [CALL_B, 'ended'],
    ]);
    expect(world.subscriptions()).toBe(0);
    expect(world.scheduler.pendingCount()).toBe(0);
  });

  it('[F01] a call whose demo started ends once, with no subscription and no timer left, though a request was waiting', async () => {
    const { world, settle } = createOwnWorld();
    const call = world.connect(CALL_A, 'a');
    expect(call.facades.session.startSolo()).toEqual({ ok: true, value: null });
    await scanWholeBill(call.facades, settle);
    sendOneCoffee(CALL_A, call.facades);
    await world.scheduler.advanceByAsync(RECEIPT_DELAY_MS);
    expect(call.facades.request.open()?.status).toBe('DELIVERED');
    expect(world.subscriptions()).toBeGreaterThan(0);
    expect(world.scheduler.pendingCount()).toBeGreaterThan(0);
    const heard = call.heard.length;

    expect(call.hangUp()).toBe('ended');
    expect(world.outcomes()).toEqual([[CALL_A, 'ended']]);
    expect(world.subscriptions()).toBe(0);
    expect(world.scheduler.pendingCount()).toBe(0);
    expect(call.facades.session.standing().state).toBe('unpaired');

    // Past the time at which the request would have expired, nothing more is heard or logged.
    expect(call.hangUp()).toBe('already-ended');
    await world.scheduler.advanceByAsync(120_000);
    expect(call.heard).toHaveLength(heard);
    expect(world.outcomes()).toEqual([[CALL_A, 'ended']]);
    expect(world.failuresLogged()).toBe(0);
  });
});
