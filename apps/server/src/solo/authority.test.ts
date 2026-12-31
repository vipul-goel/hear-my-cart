/*
 * The simulated cashier's right to act: issued for the basket of a solo demo alone, good for that
 * one basket, five actions and the items of one list, and worth nothing at the register of a staffed
 * lane. Every refusal
 * is tried with everything else valid: the same action is applied as soon as the one thing that is
 * wrong is put right.
 */
import {
  CASHIER_COMMAND_TYPES,
  type CommandResult,
  type LaneLabel,
  type Line,
  type Request,
} from '@hear-my-cart/contracts';
import type { Snapshot } from '@hear-my-cart/domain/events';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../services/bus/index.js';
import { laneLabel, serviceDeps, testCatalog } from '../services/bus/test-support.js';
import { createRegisterCore } from '../services/cashier/index.js';
import { BREAD, COFFEE, RICE, TEA, createPairingDouble } from '../services/cashier/test-support.js';
import type {
  BasketStore,
  CashierAction,
  CashierAdapter,
  CashierCapability,
  RegisterCoreDeps,
} from '../services/ports.js';
import { createRegisterServices } from '../services/register-services.js';
import { grantSoloAuthority } from './authority.js';
import { SOLO_KEY } from './register.js';
import { SOLO_SCANS } from './scan-list.js';
import { SOLO_ACTION_TYPES, type SoloAction, type SoloCapability } from './types.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const REFUSED = rejected('notAllowed');
const KEY = laneLabel('Demo key');

let seeds = 0;

/**
 * The register core of one demo, or of a staffed lane, with a pairing service that takes all. Each
 * core draws its identifiers from a seed of its own, so no two cores give out the same one.
 */
function openCore(mode: RegisterCoreDeps['mode'], label: LaneLabel = KEY) {
  seeds += 1;
  const bench = serviceDeps({ random: createSeededRandom(seeds) });
  const core = createRegisterCore({
    ...bench.deps,
    catalog: testCatalog(),
    bus: createEventBus(bench.deps),
    pairing: createPairingDouble([]),
    faults: null,
    ...(mode === undefined ? {} : { mode }),
  });
  core.store.openLane(label);
  const { store, requests } = core;

  const snapshot = (): Snapshot => {
    const now = store.current(label);
    if (now === null) throw new Error('expected an open basket');
    return now;
  };
  const generation = (): number => snapshot().basket.generation;
  const scope = () => ({ basketId: snapshot().basket.id, generation: generation() });
  const line = (sku: string): Line => {
    const found = snapshot().basket.lines.find((entry) => entry.sku === sku && entry.quantity > 0);
    if (found === undefined) throw new Error(`expected an active ${sku} line`);
    return found;
  };
  /** The register's own path, without the authority. */
  const atRegister = (action: CashierAction): Promise<CommandResult> =>
    core.cashier.act({ kind: 'lane', lane: label }, action);

  return {
    ...core,
    scheduler: bench.scheduler,
    snapshot,
    generation,
    scope,
    line,
    atRegister,
    settle: () => bench.scheduler.advanceByAsync(0),
    async loadSample(): Promise<void> {
      expect(await atRegister({ type: 'LoadSample', generation: generation() })).toEqual(APPLIED);
    },
    /** The shopper's request on an item's line, confirmed. */
    send(sku: string, proposal: Proposal): Request {
      const drafted = requests.draft(scope(), line(sku).lineId, proposal);
      if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
      const submitted = requests.submit(scope(), drafted.value.draftId);
      if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
      return submitted.value;
    },
    /** The request as it stands now, open or closed. */
    now(request: Request): Request {
      const found = requests.request(
        { basketId: request.basketId, generation: request.generation },
        request.requestId,
      );
      if (found === null) throw new Error('expected the request');
      return found;
    },
    /** All that can be seen of the core. */
    seen: () => JSON.stringify({ now: store.current(label), cards: requests.openCards(label) }),
  };
}

type Core = ReturnType<typeof openCore>;

/** A demo's core with its authority, which acts through an adapter that records each call. */
function openDemo() {
  const core = openCore('solo');
  const handed: { readonly capability: CashierCapability; readonly action: CashierAction }[] = [];
  const cashier: CashierAdapter = {
    act(capability, action) {
      handed.push({ capability, action });
      return core.cashier.act(capability, action);
    },
  };
  /** What the authority reads of the basket, when a test puts something else in its place. */
  let instead: ((real: Snapshot | null) => Snapshot | null) | null = null;
  const store: BasketStore = {
    ...core.store,
    current(label) {
      const real = core.store.current(label);
      return instead === null ? real : instead(real);
    },
  };
  const authority = grantSoloAuthority({ store, requests: core.requests, cashier }, KEY);
  return {
    ...core,
    authority,
    capability: authority.capability,
    handed,
    /** The authority reads this in place of the basket, until null is given. */
    showAuthority(view: ((real: Snapshot | null) => Snapshot | null) | null): void {
      instead = view;
    },
    act: (action: SoloAction): Promise<CommandResult> =>
      authority.act(authority.capability, action),
  };
}

type Demo = ReturnType<typeof openDemo>;

/** A demo with the sample and a request on coffee that its inbox has not acknowledged yet. */
async function demoWithRequest(
  sku = COFFEE,
  proposal: Proposal = { kind: 'setQuantity', quantity: 1 },
): Promise<{ demo: Demo; request: Request }> {
  const demo = openDemo();
  await demo.loadSample();
  return { demo, request: demo.send(sku, proposal) };
}

/** A card action on the request at its version now. */
function onCard<T extends 'CardRendered' | 'ApplyRequest' | 'CloseReview' | 'Discuss' | 'Decline'>(
  type: T,
  { generation, requestId, version }: Request,
) {
  return { type, generation, requestId, requestVersion: version } as const;
}

/** The call answers `notAllowed`, hands nothing to the adapter and changes nothing. */
async function expectRefused(demo: Demo, work: () => Promise<CommandResult>): Promise<void> {
  const before = demo.seen();
  const handed = demo.handed.length;
  expect(await work()).toEqual(REFUSED);
  await demo.settle();
  expect(demo.handed).toHaveLength(handed);
  expect(demo.seen()).toBe(before);
}

describe('[T02] who gets the right to act as the simulated cashier', () => {
  it('[T02] the basket of a solo demo gets one, which names that basket and no lane', () => {
    const demo = openDemo();
    expect(demo.capability).toEqual({ kind: 'solo', scope: demo.scope() });
    expect(Object.keys(demo.capability).sort()).toEqual(['kind', 'scope']);
    expect(Object.isFrozen(demo.capability)).toBe(true);
    expect(Object.isFrozen(demo.capability.scope)).toBe(true);
    expect(Object.isFrozen(demo.authority)).toBe(true);
  });

  it.each([
    ['with no mode', undefined],
    ['as staffed', 'staffed'],
  ] as const)('[T02] a basket of a core built %s gets none: asking throws', (_, mode) => {
    const core = openCore(mode);
    expect(() => grantSoloAuthority(core, KEY)).toThrow();
  });

  it('[T02] the app’s own register gets none: not for a lane, not for a staffed lane under the demo’s own key, and not for a basket that is not there', () => {
    const { deps } = serviceDeps();
    const services = createRegisterServices({ ...deps, faults: null });
    const lane = laneLabel('Lane 1000');
    services.openLane(lane);
    expect(() => grantSoloAuthority(services, lane)).toThrow();
    expect(services.store.hasLane(SOLO_KEY)).toBe(false);
    expect(() => grantSoloAuthority(services, SOLO_KEY)).toThrow();

    services.openLane(SOLO_KEY);
    expect(services.store.current(SOLO_KEY)?.basket.mode).toBe('staffed');
    expect(() => grantSoloAuthority(services, SOLO_KEY)).toThrow();
    // The key itself is no reason: a demo's register gets one under it.
    expect(() => grantSoloAuthority(openCore('solo', SOLO_KEY), SOLO_KEY)).not.toThrow();
  });

  it.each([
    ['of the staffed mode, though it has no lane', { mode: 'staffed' }],
    ['with a lane, though its mode is solo', { lane: KEY }],
  ] as const)('[T02] a basket %s gets none', (_, wrong) => {
    const core = openCore('solo');
    const real = core.snapshot();
    const seen: Snapshot = { ...real, basket: { ...real.basket, ...wrong } };
    const showing: BasketStore = { ...core.store, current: () => seen };
    expect(() => grantSoloAuthority({ ...core, store: showing }, KEY)).toThrow();
    // With the basket as it is, the same call is granted.
    expect(() => grantSoloAuthority(core, KEY)).not.toThrow();
  });
});

describe('[T02] a capability that is not the one issued for the demo', () => {
  const IMPOSTORS: readonly (readonly [string, (demo: Demo, other: Demo) => unknown])[] = [
    ['a copy with the same fields', (demo) => ({ ...demo.capability })],
    ['a deep copy', (demo) => structuredClone(demo.capability)],
    ['an object that inherits from it', (demo) => Object.create(demo.capability) as unknown],
    ['a proxy of it', (demo) => new Proxy(demo.capability, {})],
    ['the capability of another demo', (_, other) => other.capability],
    ['one built by hand for the same basket', (demo) => ({ kind: 'solo', scope: demo.scope() })],
    ['a lane’s capability under the demo’s own key', () => ({ kind: 'lane', lane: KEY })],
    ['nothing at all', () => undefined],
  ];

  it.each(IMPOSTORS)(
    '[T02] %s is refused for every one of the five actions, and the one issued is taken',
    async (_, make) => {
      const { demo, request } = await demoWithRequest();
      const review = await demoWithRequest(RICE, { kind: 'discountReview' });
      const closing = openDemo();
      const scanning = openDemo();
      const scan: SoloAction = { type: 'Scan', generation: scanning.generation(), sku: COFFEE };
      const cases: readonly (readonly [Demo, SoloAction])[] = [
        [scanning, scan],
        [demo, onCard('CardRendered', request)],
        [demo, onCard('ApplyRequest', request)],
        [review.demo, onCard('CloseReview', review.request)],
        [closing, { type: 'Ready', generation: closing.generation() }],
      ];
      expect(cases.map(([, action]) => action.type)).toEqual([...SOLO_ACTION_TYPES]);

      for (const [asked, action] of cases) {
        const presented = make(asked, openDemo()) as SoloCapability;
        await expectRefused(asked, () => asked.authority.act(presented, action));
      }
      // Nothing else was wrong: the capability issued for each demo has its action applied.
      expect(await scanning.act(scan)).toEqual(APPLIED);
      expect(scanning.snapshot().basket.totalPaise).toBe(24_000);
      expect(await review.demo.act(onCard('CloseReview', review.request))).toEqual(APPLIED);
      expect(await closing.act({ type: 'Ready', generation: closing.generation() })).toEqual(
        APPLIED,
      );
      expect(await demo.act(onCard('ApplyRequest', request))).toEqual(APPLIED);
    },
  );

  it('[T02] two demos: neither one’s capability acts on the other’s basket, by either one’s authority', async () => {
    const first = await demoWithRequest();
    const second = await demoWithRequest();
    for (const [own, other] of [
      [first, second],
      [second, first],
    ] as const) {
      const before = other.demo.seen();
      await expectRefused(own.demo, () =>
        own.demo.authority.act(other.demo.capability, onCard('ApplyRequest', own.request)),
      );
      // The demo's own capability reaches its own register only, where the other's request is none.
      expect(await own.demo.act(onCard('ApplyRequest', other.request))).toEqual(
        rejected('notFound'),
      );
      expect(other.demo.seen()).toBe(before);
      expect(other.demo.handed).toEqual([]);
      own.demo.handed.length = 0;
    }
  });
});

/**
 * One action of every type a cashier has, valid on a basket with the sample and an open request on
 * coffee; `LoadSample` is valid on an empty one.
 */
const EVERY_ACTION = {
  LoadSample: (core) => ({ type: 'LoadSample', generation: core.generation() }),
  Scan: (core) => ({ type: 'Scan', generation: core.generation(), sku: TEA }),
  SetQuantity: (core) => ({
    type: 'SetQuantity',
    generation: core.generation(),
    lineId: core.line(TEA).lineId,
    expectedLineVersion: core.line(TEA).version,
    absoluteQuantity: 2,
  }),
  ApplyRiceOffer: (core) => ({
    type: 'ApplyRiceOffer',
    generation: core.generation(),
    lineId: core.line(RICE).lineId,
    expectedLineVersion: core.line(RICE).version,
  }),
  IssueCode: (core) => ({ type: 'IssueCode', generation: core.generation() }),
  AcceptPair: (core) => ({
    type: 'AcceptPair',
    generation: core.generation(),
    offerId: 'offer-1' as Extract<CashierAction, { type: 'AcceptPair' }>['offerId'],
  }),
  RejectPair: (core) => ({
    type: 'RejectPair',
    generation: core.generation(),
    offerId: 'offer-1' as Extract<CashierAction, { type: 'RejectPair' }>['offerId'],
  }),
  CardRendered: (_, request) => onCard('CardRendered', request),
  ApplyRequest: (_, request) => onCard('ApplyRequest', request),
  Discuss: (_, request) => onCard('Discuss', request),
  Decline: (_, request) => onCard('Decline', request),
  CloseReview: (_, request) => onCard('CloseReview', request),
  Ready: (core) => ({ type: 'Ready', generation: core.generation() }),
  End: (core) => ({ type: 'End', generation: core.generation(), state: 'SCANNING' }),
  Reset: (core) => ({ type: 'Reset', generation: core.generation() }),
  Heartbeat: () => ({ type: 'Heartbeat' }),
} satisfies {
  readonly [T in CashierAction['type']]: (
    core: Pick<Core, 'generation' | 'line'>,
    request: Request,
  ) => Extract<CashierAction, { readonly type: T }>;
};
const EVERY_TYPE = Object.keys(EVERY_ACTION) as CashierAction['type'][];
const SOLO_TYPES: ReadonlySet<string> = new Set(SOLO_ACTION_TYPES);
const OTHER_TYPES = EVERY_TYPE.filter((type) => !SOLO_TYPES.has(type));

describe('[T02] what the simulated cashier may ask', () => {
  it('[T02] five actions and no other: a scan, receipt, approval, a review closed with no change, and Ready', () => {
    expect([...SOLO_ACTION_TYPES]).toEqual([
      'Scan',
      'CardRendered',
      'ApplyRequest',
      'CloseReview',
      'Ready',
    ]);
    // The list above this test names every command of a cashier but the session's own.
    expect([...EVERY_TYPE, 'ExtendSession'].sort()).toEqual([...CASHIER_COMMAND_TYPES].sort());
    expect(OTHER_TYPES).toHaveLength(EVERY_TYPE.length - 5);
  });

  const LISTED = new Set<string>(SOLO_SCANS);
  const scanOf = (demo: Demo, sku: string): SoloAction => ({
    type: 'Scan',
    generation: demo.generation(),
    sku,
  });

  it.each([...LISTED])('[T02] a scan of %s, an item of the list, is taken', async (sku) => {
    const demo = openDemo();
    expect(await demo.act(scanOf(demo, sku))).toEqual(APPLIED);
    expect(demo.line(sku).quantity).toBe(1);
  });

  it('[T02] a scan of any other item of the store is refused, though the register itself would take it', async () => {
    const others = testCatalog().items.filter(({ sku }) => !LISTED.has(sku));
    expect(others.length).toBeGreaterThan(0);
    for (const { sku } of others) {
      const demo = openDemo();
      await expectRefused(demo, () => demo.act(scanOf(demo, sku)));
      expect(await demo.atRegister(scanOf(demo, sku))).toEqual(APPLIED);
    }
  });

  it.each(['cof-i', ' COF-I', 'COF-I\n', '', 'constructor', undefined, ['COF-I']])(
    '[T02] a scan of something that is no item of the list, %j, is refused',
    async (sku) => {
      const demo = openDemo();
      await expectRefused(demo, () => demo.act(scanOf(demo, sku as string)));
    },
  );

  it('[T02] an item that changes once it was checked, by a later write or at every read, never brings another item to the register', async () => {
    const [other] = testCatalog().items.filter(({ sku }) => !LISTED.has(sku));
    if (other === undefined) throw new Error('expected an item that is not on the list');
    const demo = openDemo();
    const action = scanOf(demo, COFFEE);
    const asked = demo.act(action);
    Object.assign(action, { sku: other.sku });
    expect(await asked).toEqual(APPLIED);

    let reads = 0;
    const shifty = {
      type: 'Scan',
      generation: demo.generation(),
      get sku(): string {
        reads += 1;
        return reads === 1 ? RICE : other.sku;
      },
    } as const;
    expect(await demo.act(shifty)).toEqual(APPLIED);
    expect(reads).toBe(1);
    expect(demo.snapshot().basket.lines.map((line) => line.sku)).toEqual([COFFEE, RICE]);
  });

  it.each(OTHER_TYPES)(
    '[T02] %s is refused with the demo’s own capability, though the register itself would take it',
    async (type) => {
      const { demo, request } = await demoWithRequest();
      // The sample is taken only by an empty basket.
      const asked = type === 'LoadSample' ? openDemo() : demo;
      const action = EVERY_ACTION[type](asked, request);
      await expectRefused(asked, () => asked.act(action as SoloAction));
      expect(await asked.atRegister(action)).toEqual(APPLIED);
    },
  );

  it.each(['ExtendSession', 'Refund', 'ready', 'READY', '', 'constructor'])(
    '[T02] a type the register has no action for, “%s”, is refused too',
    async (type) => {
      const { demo } = await demoWithRequest();
      const action = { type, generation: demo.generation() } as unknown as SoloAction;
      await expectRefused(demo, () => demo.act(action));
    },
  );

  it('[T02] an action that is changed into End once it was checked as Ready does not end the checkout', async () => {
    const demo = openDemo();
    await demo.loadSample();
    const action = { type: 'Ready', generation: demo.generation() };
    const asked = demo.act(action as SoloAction);
    Object.assign(action, { type: 'End', state: 'SCANNING' });
    await asked;
    await demo.settle();
    expect(demo.snapshot().basket.state).not.toBe('CLOSED');
  });

  /** An action whose type is another one each time it is read, in this order; the last one stays. */
  const SHIFTY: readonly (readonly [
    string,
    (types: readonly string[], rest: object) => { readonly action: object; reads: () => number },
  ])[] = [
    [
      'a getter',
      (types, rest) => {
        let reads = 0;
        const action = {
          ...rest,
          get type(): string | undefined {
            reads += 1;
            return types[Math.min(reads, types.length) - 1];
          },
        };
        return { action, reads: () => reads };
      },
    ],
    [
      'a proxy',
      (types, rest) => {
        let reads = 0;
        const action = new Proxy(
          { type: 'Ready', ...rest },
          {
            get(target, name, receiver): unknown {
              if (name !== 'type') return Reflect.get(target, name, receiver);
              reads += 1;
              return types[Math.min(reads, types.length) - 1];
            },
          },
        );
        return { action, reads: () => reads };
      },
    ],
  ];

  it.each(SHIFTY)(
    '[T02] %s whose type changes after any number of reads never brings another action to the register',
    async (_, make) => {
      for (const other of ['End', 'Reset'] as const) {
        for (let honest = 0; honest <= 4; honest += 1) {
          const demo = openDemo();
          await demo.loadSample();
          const types = [...Array.from({ length: honest }, () => 'Ready'), other];
          const { action, reads } = make(types, {
            generation: demo.generation(),
            state: 'SCANNING',
          });
          const result = await demo.act(action as SoloAction);
          await demo.settle();

          expect(reads()).toBeGreaterThan(0);
          // What reached the adapter is what was checked, for good: it can change no more.
          for (const { action: taken } of demo.handed) {
            expect(Object.getOwnPropertyDescriptor(taken, 'type')).toMatchObject({
              value: 'Ready',
              writable: false,
            });
          }
          const { state, generation, totalPaise } = demo.snapshot().basket;
          expect([generation, totalPaise]).toEqual([1, 114_000]);
          expect(state).toBe(result.outcome === 'applied' ? 'READY' : 'SCANNING');
          // One that is another action from the first read on is refused like any other.
          if (honest === 0) {
            expect(result).toEqual(REFUSED);
            expect(demo.handed).toEqual([]);
          }
        }
      }
    },
  );
});

describe('[T02] a basket that is not the one the capability was issued for', () => {
  it('[T02] after a Reset nothing is taken, for the new basket or for the old one', async () => {
    const { demo, request } = await demoWithRequest();
    expect(await demo.atRegister({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    await demo.loadSample();
    const fresh = demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(demo.snapshot().basket).toMatchObject({ mode: 'solo', lane: null, generation: 2 });

    await expectRefused(demo, () => demo.act(onCard('CardRendered', fresh)));
    await expectRefused(demo, () => demo.act(onCard('ApplyRequest', fresh)));
    await expectRefused(demo, () => demo.act({ type: 'Ready', generation: 2 }));
    await expectRefused(demo, () => demo.act({ type: 'Ready', generation: 1 }));
    await expectRefused(demo, () => demo.act({ type: 'Scan', generation: 2, sku: TEA }));
    await expectRefused(demo, () => demo.act({ type: 'Scan', generation: 1, sku: TEA }));
    await expectRefused(demo, () => demo.act(onCard('ApplyRequest', demo.now(request))));
    // The register itself would take the approval in the new basket.
    expect(await demo.atRegister(onCard('ApplyRequest', fresh))).toEqual(APPLIED);
  });

  it('[T02] after the demo closed nothing is taken, and the register is not even asked', async () => {
    const { demo, request } = await demoWithRequest();
    demo.store.closeLane(KEY);
    for (const action of [
      onCard('CardRendered', request),
      onCard('ApplyRequest', request),
      { type: 'Ready', generation: 1 } as const,
      { type: 'Scan', generation: 1, sku: TEA } as const,
    ]) {
      await expectRefused(demo, () => demo.act(action));
    }
  });

  it('[T02] a later basket under the same key is another basket, though its generation is the same', async () => {
    const { demo } = await demoWithRequest();
    demo.store.closeLane(KEY);
    demo.store.openLane(KEY);
    await demo.loadSample();
    const fresh = demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(fresh.generation).toBe(demo.capability.scope.generation);

    await expectRefused(demo, () => demo.act(onCard('ApplyRequest', fresh)));
    await expectRefused(demo, () => demo.act({ type: 'Ready', generation: fresh.generation }));
    await expectRefused(demo, () =>
      demo.act({ type: 'Scan', generation: fresh.generation, sku: TEA }),
    );
    expect(await demo.atRegister(onCard('ApplyRequest', fresh))).toEqual(APPLIED);
  });

  const other = openCore('solo').scope().basketId;
  it.each([
    ['another ID', { id: other }],
    ['another generation', { generation: 2 }],
    ['the staffed mode', { mode: 'staffed' }],
    ['a lane', { lane: KEY }],
  ] as const)(
    '[T02] a basket that differs only by %s is refused, and the same basket without it is taken',
    async (_, wrong) => {
      const { demo, request } = await demoWithRequest();
      demo.showAuthority((real) =>
        real === null ? null : { ...real, basket: { ...real.basket, ...wrong } },
      );
      await expectRefused(demo, () => demo.act(onCard('ApplyRequest', request)));
      await expectRefused(demo, () => demo.act({ type: 'Scan', generation: 1, sku: TEA }));
      demo.showAuthority(null);
      expect(await demo.act(onCard('ApplyRequest', request))).toEqual(APPLIED);
    },
  );
});

describe('[F06] the five actions, through the register’s own path', () => {
  it('[F06] a scan puts one unit on the bill each time, and is taken again after a removal', async () => {
    const demo = openDemo();
    const scan: SoloAction = { type: 'Scan', generation: demo.generation(), sku: COFFEE };
    expect(await demo.act(scan)).toEqual(APPLIED);
    expect(await demo.act(scan)).toEqual(APPLIED);
    expect(demo.handed.map(({ action }) => action)).toEqual([scan, scan]);
    expect(demo.line(COFFEE).quantity).toBe(2);
    const request = demo.send(COFFEE, { kind: 'remove' });
    expect(await demo.act(onCard('ApplyRequest', request))).toEqual(APPLIED);
    await demo.settle();
    expect(demo.snapshot().basket.totalPaise).toBe(0);
    expect(await demo.act(scan)).toEqual(APPLIED);
    expect(demo.line(COFFEE).quantity).toBe(1);
    expect(demo.snapshot().basket.totalPaise).toBe(24_000);
  });

  it('[F06] each is handed to the adapter once, as it was asked, for the demo’s own key', async () => {
    const { demo, request } = await demoWithRequest();
    const action = onCard('CardRendered', request);
    expect(await demo.act(action)).toEqual(APPLIED);
    expect(demo.handed).toEqual([{ capability: { kind: 'lane', lane: KEY }, action }]);
  });

  it('[F06] a receipt makes the request DELIVERED once, and changes nothing on the bill', async () => {
    const { demo, request } = await demoWithRequest();
    expect(request.status).toBe('QUEUED');
    expect(await demo.act(onCard('CardRendered', request))).toEqual(APPLIED);
    expect(demo.now(request).status).toBe('DELIVERED');
    expect(await demo.act(onCard('CardRendered', request))).toEqual(rejected('alreadyApplied'));
    expect(demo.snapshot().basket.totalPaise).toBe(114_000);
  });

  it.each([
    ['a quantity', COFFEE, { kind: 'setQuantity', quantity: 1 }, 90_000],
    ['a removal', BREAD, { kind: 'remove' }, 104_000],
    ['the rice offer', RICE, { kind: 'discountReview' }, 110_000],
  ] as const)(
    '[F06] an approval of %s is verified by the register update it makes, once',
    async (_, sku, proposal, total) => {
      const { demo, request } = await demoWithRequest(sku, proposal);
      expect(await demo.act(onCard('ApplyRequest', request))).toEqual(APPLIED);
      await demo.settle();
      expect(demo.now(request)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      expect(demo.snapshot().basket.totalPaise).toBe(total);

      expect(await demo.act(onCard('ApplyRequest', request))).not.toEqual(APPLIED);
      await demo.settle();
      expect(demo.snapshot().basket.totalPaise).toBe(total);
    },
  );

  it('[F06] an approval gets every check a cashier’s gets: an old version, a withdrawn request and a review with nothing to apply are refused by the register', async () => {
    const { demo, request } = await demoWithRequest();
    const old = onCard('ApplyRequest', request);
    expect(await demo.act(onCard('CardRendered', request))).toEqual(APPLIED);
    expect(await demo.act(old)).toEqual(rejected('staleVersion'));
    const delivered = demo.now(request);
    const withdrawn = await demo.requests.withdraw(
      demo.scope(),
      request.requestId,
      delivered.version,
    );
    expect(withdrawn.ok).toBe(true);
    expect(await demo.act(onCard('ApplyRequest', delivered))).not.toEqual(APPLIED);

    const price = demo.send(BREAD, { kind: 'priceReview' });
    expect(await demo.act(onCard('ApplyRequest', price))).toEqual(rejected('notAllowed'));
    await demo.settle();
    // The register refused these itself: each one reached it.
    expect(demo.handed.map(({ action }) => action.type)).toEqual([
      'CardRendered',
      'ApplyRequest',
      'ApplyRequest',
      'ApplyRequest',
    ]);
    expect(demo.snapshot().basket.totalPaise).toBe(114_000);
  });

  it.each([
    ['a price review', BREAD, { kind: 'priceReview' }],
    ['a discount review with no offer', TEA, { kind: 'discountReview' }],
  ] as const)(
    '[F06] %s is closed as reviewed, no change, with the bill as it was',
    async (_, sku, proposal) => {
      const { demo, request } = await demoWithRequest(sku, proposal);
      const { basket } = demo.snapshot();
      expect(await demo.act(onCard('CloseReview', request))).toEqual(APPLIED);
      await demo.settle();
      expect(demo.now(request).status).toBe('REVIEWED_NO_CHANGE');
      expect(demo.snapshot().basket).toEqual(basket);
    },
  );

  it('[F06] Ready is refused while a request is open, and marks the checkout ready once it is closed', async () => {
    const { demo, request } = await demoWithRequest();
    const ready: SoloAction = { type: 'Ready', generation: request.generation };
    expect(await demo.act(ready)).toEqual(rejected('requestOpen'));
    expect(demo.snapshot().basket.state).toBe('SCANNING');

    expect(await demo.act(onCard('ApplyRequest', request))).toEqual(APPLIED);
    await demo.settle();
    expect(await demo.act(ready)).toEqual(APPLIED);
    expect(demo.snapshot().basket).toMatchObject({ state: 'READY', totalPaise: 90_000 });
  });
});

describe('[T02] the simulated cashier’s right at the register of staffed lanes', () => {
  it.each(EVERY_TYPE)(
    '[T02] the solo capability, cast to a lane’s, is refused for %s by the adapter of a staffed register, and no open lane changes',
    async (type) => {
      const demo = openDemo();
      const { deps, scheduler } = serviceDeps();
      const services = createRegisterServices({ ...deps, faults: null });
      // Two lanes, the second under the very label of the demo's key.
      const lanes = [laneLabel('Lane 1000'), KEY];
      const capability = demo.capability as unknown as CashierCapability;
      const sent: Request[] = [];
      for (const lane of lanes) {
        const at = services.openLane(lane);
        if (type === 'LoadSample') continue;
        expect(
          await services.cashier.act({ kind: 'lane', lane }, { type: 'LoadSample', generation: 1 }),
        ).toEqual(APPLIED);
        const coffee = services.store.current(lane)?.basket.lines.find((l) => l.sku === COFFEE);
        if (coffee === undefined) throw new Error('expected the coffee line');
        const drafted = services.requests.draft(at, coffee.lineId, { kind: 'remove' });
        if (!drafted.ok) throw new Error('expected a draft');
        const submitted = services.requests.submit(at, drafted.value.draftId);
        if (!submitted.ok) throw new Error('expected a request');
        sent.push(submitted.value);
      }
      const seen = () =>
        JSON.stringify(
          lanes.map((lane) => [
            services.store.current(lane),
            services.requests.openCards(lane),
            services.pairing.laneView(lane),
          ]),
        );
      const heard: unknown[] = [];
      for (const lane of lanes) services.bus.subscribeLane(lane, (message) => heard.push(message));
      const before = seen();

      for (const lane of lanes) {
        const view = {
          generation: () => 1,
          line(sku: string): Line {
            const lines = services.store.current(lane)?.basket.lines;
            const found = lines?.find((entry) => entry.sku === sku);
            if (found === undefined) throw new Error(`expected a ${sku} line`);
            return found;
          },
        };
        const request = sent[lanes.indexOf(lane)] ?? ({} as Request);
        const action = EVERY_ACTION[type](view, request);
        expect(await services.cashier.act(capability, action)).toEqual(rejected('sessionExpired'));
      }
      await scheduler.advanceByAsync(0);
      expect(seen()).toBe(before);
      expect(heard).toEqual([]);
    },
  );

  it('[T02] the types keep the two rights apart, and the five actions from every other', async () => {
    const { demo, request } = await demoWithRequest();
    const { capability } = demo;
    const lane: CashierCapability = { kind: 'lane', lane: KEY };
    const asLane = (value: CashierCapability): unknown => value;
    const asSolo = (value: SoloCapability): unknown => value;
    const asAction = (value: SoloAction): unknown => value;
    // Each value is taken where it belongs, so the refusals below are for what it is.
    expect([asLane(lane), asSolo(capability)]).toEqual([lane, capability]);
    asAction({ type: 'Ready', generation: 1 });

    // @ts-expect-error -- a solo capability is no cashier's capability
    asLane(capability);
    // @ts-expect-error -- a cashier's capability is no solo capability
    asSolo(lane);
    // @ts-expect-error -- nothing built by hand is a solo capability, whatever its fields
    asSolo({ kind: 'solo', scope: demo.scope() });
    // @ts-expect-error -- Decline is not one of the five actions
    asAction(onCard('Decline', request));
    // @ts-expect-error -- and neither is Reset
    asAction({ type: 'Reset', generation: 1 });
    // @ts-expect-error -- the register's own adapter takes no solo capability
    expect(await demo.cashier.act(capability, { type: 'Ready', generation: 1 })).toEqual(
      rejected('sessionExpired'),
    );
    // @ts-expect-error -- the authority takes no lane's capability
    expect(await demo.authority.act(lane, { type: 'Ready', generation: 1 })).toEqual(REFUSED);
  });
});
