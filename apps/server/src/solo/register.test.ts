/*
 * The register of one solo demo: its own basket, heard by its own call alone, under a key nobody
 * else can have, and gone once the demo is closed. The register is built as the app builds it, from
 * the real bus, store, request service and cashier adapter. The two factories it calls are watched,
 * so that a test can also listen on the demo's own bus and see what its pairing stand-in is asked.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CallHandle, CommandResult, Event, LaneLabel, Request } from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it, vi } from 'vitest';

import { createFakeFacades } from '../../../../tests/support/fake-facade/index.js';
import { drawLaneLabel, laneLabelOf } from '../register/http/labels.js';
import type * as BusModule from '../services/bus/index.js';
import { callHandle, serviceDeps } from '../services/bus/test-support.js';
import type * as CashierModule from '../services/cashier/index.js';
import type { BasketFacts, BasketNotice } from '../services/facade.js';
import type {
  CallMessage,
  CashierAction,
  EventBus,
  LaneMessage,
  PairingService,
  RegisterCore,
  RegisterCoreDeps,
  Unsubscribe,
} from '../services/ports.js';
import { createQueryFacade } from '../services/query/index.js';
import { createRegisterServices, loadCatalog } from '../services/register-services.js';
import { SOLO_KEY, openSoloRegister } from './register.js';
import { SOLO_SCANS } from './scan-list.js';
import type { SoloAction, SoloCard } from './types.js';

interface WatchedBus {
  readonly bus: EventBus;
  /** Every event published on it, the first `basketStarted` included. */
  readonly events: Event[];
  /** How many subscriptions were made on it and not ended, whether or not it would still deliver. */
  readonly standing: () => number;
}
interface WatchedCore {
  /** What the core was built with. */
  readonly deps: RegisterCoreDeps;
  readonly core: RegisterCore;
  /** The name of every method of the pairing service the core called, in order. */
  readonly askedOfPairing: string[];
}
const built = vi.hoisted(() => ({ buses: [] as WatchedBus[], cores: [] as WatchedCore[] }));

vi.mock('../services/bus/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof BusModule>();
  return {
    ...original,
    createEventBus: (deps: Parameters<typeof original.createEventBus>[0]): EventBus => {
      const inner = original.createEventBus(deps);
      const events: Event[] = [];
      const standing = new Set<object>();
      const held = (end: Unsubscribe): Unsubscribe => {
        const subscription = {};
        standing.add(subscription);
        return () => {
          standing.delete(subscription);
          end();
        };
      };
      const bus: EventBus = {
        ...inner,
        publish(draft) {
          const event = inner.publish(draft);
          events.push(event);
          return event;
        },
        subscribeLane: (lane, listener) => held(inner.subscribeLane(lane, listener)),
        subscribeBasket: (scope, listener) => held(inner.subscribeBasket(scope, listener)),
        subscribeCall: (call, listener) => held(inner.subscribeCall(call, listener)),
      };
      built.buses.push({ bus, events, standing: () => standing.size });
      return bus;
    },
  };
});

vi.mock('../services/cashier/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof CashierModule>();
  return {
    ...original,
    createRegisterCore: (deps: RegisterCoreDeps): RegisterCore => {
      const askedOfPairing: string[] = [];
      const pairing = new Proxy<PairingService>(
        { ...deps.pairing },
        {
          get(target, name, receiver): unknown {
            askedOfPairing.push(String(name));
            return Reflect.get(target, name, receiver);
          },
        },
      );
      const core = original.createRegisterCore({ ...deps, pairing });
      built.cores.push({ deps, core, askedOfPairing });
      return core;
    },
  };
});

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL_A = callHandle('callera');
const CALL_B = callHandle('callerb');
const CALL_C = callHandle('callerc');
/** A call that is nobody's here, listening on every bus. */
const STRANGER = callHandle('stranger');
const SAMPLE_PAISE = 114_000;
const ONE_COFFEE_PAISE = 90_000;
const RICE_PAISE = 40_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const COFFEE = 'COF-I';
const RICE = 'RIC';

type Bench = ReturnType<typeof serviceDeps>;

/** The demo of one call, and everything that can be seen and heard of it. */
function openDemo(bench: Bench, call: CallHandle = CALL_A) {
  const buses = built.buses.length;
  const cores = built.cores.length;
  const register = openSoloRegister({ ...bench.deps, catalog: loadCatalog(), call });
  const own = built.buses[buses];
  const core = built.cores[cores];
  if (own === undefined || core === undefined) throw new Error('expected a register of its own');
  expect([built.buses.length, built.cores.length]).toEqual([buses + 1, cores + 1]);

  const announcements: Announcement[] = [];
  const events: Event[] = [];
  const cards: SoloCard[] = [];
  const lane: LaneMessage[] = [];
  const callHeard: CallMessage[] = [];
  const strangerHeard: CallMessage[] = [];
  register.onAnnouncement((announcement) => announcements.push(announcement));
  register.onEvent((event) => events.push(event));
  register.onCard((card) => cards.push(card));
  own.bus.subscribeLane(SOLO_KEY, (message) => lane.push(message));
  own.bus.subscribeCall(call, (message) => callHeard.push(message));
  own.bus.subscribeCall(STRANGER, (message) => strangerHeard.push(message));

  const { scope, requests, authority } = register;
  const act = (action: SoloAction): Promise<CommandResult> =>
    authority.act(authority.capability, action);
  const scan = (sku: string): Promise<CommandResult> =>
    act({ type: 'Scan', generation: scope.generation, sku });

  return {
    register,
    scope,
    core,
    bus: own.bus,
    /** Every event of the demo's bus, its `basketStarted` included. */
    published: own.events,
    /** The subscriptions on the demo's bus that stand now; three are made above, past the register. */
    standing: own.standing,
    announcements,
    events,
    cards,
    lane,
    callHeard,
    strangerHeard,
    act,
    total: () => register.snapshot()?.basket.totalPaise,
    scan,
    /** The scans of the simulated cashier, one after the other: the whole sample bill. */
    async scanAll(): Promise<void> {
      for (const sku of SOLO_SCANS) expect(await scan(sku)).toEqual(APPLIED);
    },
    /** The shopper's request on an item's line, confirmed. */
    send(sku: string, proposal: Proposal): Request {
      const line = register
        .snapshot()
        ?.basket.lines.find((entry) => entry.sku === sku && entry.quantity > 0);
      if (line === undefined) throw new Error(`expected an active ${sku} line`);
      const drafted = requests.draft(scope, line.lineId, proposal);
      if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
      const submitted = requests.submit(scope, drafted.value.draftId);
      if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
      return submitted.value;
    },
    /** A card action on the open request, at its version now. */
    onCard(type: 'CardRendered' | 'ApplyRequest' | 'CloseReview'): Promise<CommandResult> {
      const open = requests.openRequest(scope);
      if (open === null) throw new Error('expected an open request');
      const { generation, requestId, version } = open;
      return act({ type, generation, requestId, requestVersion: version });
    },
    ready: () => act({ type: 'Ready', generation: scope.generation }),
    /** How much was said so far, to any listener. */
    said: () =>
      [own.events, announcements, events, cards, lane, callHeard, strangerHeard].map(
        (heard) => heard.length,
      ),
    /** All that can be seen of the demo now, and how much it has said. */
    seen(): string {
      return JSON.stringify([register.snapshot(), requests.openRequest(scope), this.said()]);
    },
  };
}

type Demo = ReturnType<typeof openDemo>;

/** A staffed register as the app has it, with one lane, the sample on it and a call linked to it. */
async function openStaffed(bench: Bench) {
  const services = createRegisterServices({ ...bench.deps, faults: null });
  const lane = laneLabelOf(1000);
  const heard: unknown[] = [];
  services.bus.subscribeLane(lane, (message) => heard.push(message));
  for (const call of [CALL_A, CALL_B, CALL_C, STRANGER]) {
    services.bus.subscribeCall(call, (message) => heard.push(message));
  }
  const scope = services.openLane(lane);
  services.bus.link(CALL_C, { lane, ...scope });
  const act = (action: CashierAction): Promise<CommandResult> =>
    services.cashier.act({ kind: 'lane', lane }, action);
  expect(await act({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
  return {
    services,
    lane,
    act,
    send(): Request {
      const coffee = services.store.current(lane)?.basket.lines.find((l) => l.sku === COFFEE);
      if (coffee === undefined) throw new Error('expected the coffee line');
      const drafted = services.requests.draft(scope, coffee.lineId, {
        kind: 'setQuantity',
        quantity: 1,
      });
      if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
      const submitted = services.requests.submit(scope, drafted.value.draftId);
      if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
      return submitted.value;
    },
    total: () => services.store.current(lane)?.basket.totalPaise,
    seen: () =>
      JSON.stringify([
        services.store.current(lane),
        services.requests.openCards(lane),
        services.pairing.laneView(lane),
        heard.length,
      ]),
  };
}

const settle = (bench: Bench): Promise<void> => bench.scheduler.advanceByAsync(0);

/** Lets this many promise callbacks run, with no timer and no time. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
}

/** The statuses of the request outcomes the call heard, and the kind of anything else. */
const spoken = (announcements: readonly Announcement[]): string[] =>
  announcements.map((said) => (said.kind === 'requestStatus' ? said.request.status : said.kind));

describe('[F01] the basket of a solo demo', () => {
  it('[F01] a demo starts empty, solo and of no lane, and its scans come to ₹1,140', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    expect(demo.register.snapshot()).toEqual({
      sequence: 0,
      sourceHealth: 'live',
      basket: {
        id: demo.scope.basketId,
        generation: demo.scope.generation,
        mode: 'solo',
        lane: null,
        revision: 0,
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
        sourceHealth: 'live',
      },
    });

    const totals: unknown[] = [];
    for (const sku of SOLO_SCANS) {
      expect(await demo.scan(sku)).toEqual(APPLIED);
      totals.push(demo.total());
    }
    expect(totals).toEqual([24_000, 64_000, 88_000, 98_000, SAMPLE_PAISE]);
    const basket = demo.register.snapshot()?.basket;
    expect(basket?.totalPaise).toBe(SAMPLE_PAISE);
    expect(basket?.lines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      ['BRD', 1],
      ['TEA', 1],
    ]);
    // Each scan is one change of the bill, of its own.
    expect(demo.events.map((event) => event.kind)).toEqual(SOLO_SCANS.map(() => 'lineChanged'));
  });

  it('[F07] its source is always live: a day without a word changes nothing', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    await demo.scanAll();
    await bench.scheduler.advanceByAsync(ONE_DAY_MS);
    expect(demo.register.snapshot()).toMatchObject({
      sourceHealth: 'live',
      basket: { sourceHealth: 'live', totalPaise: SAMPLE_PAISE },
    });
    expect(demo.events).toHaveLength(SOLO_SCANS.length);
  });

  it('[F06] the five actions of its simulated cashier take it from empty through the two checkpoints to Ready', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    await demo.scanAll();
    demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
    expect(await demo.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect(demo.total()).toBe(ONE_COFFEE_PAISE);
    demo.send(RICE, { kind: 'discountReview' });
    expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
    expect(await demo.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect(demo.total()).toBe(86_000);
    demo.send(COFFEE, { kind: 'priceReview' });
    expect(await demo.onCard('CloseReview')).toEqual(APPLIED);
    expect(await demo.ready()).toEqual(APPLIED);
    expect(demo.register.snapshot()?.basket).toMatchObject({ state: 'READY', totalPaise: 86_000 });

    expect(spoken(demo.announcements)).toEqual([
      ...['QUEUED', 'DELIVERED', 'VERIFIED'],
      ...['QUEUED', 'DELIVERED', 'VERIFIED'],
      ...['QUEUED', 'REVIEWED_NO_CHANGE'],
      'basketReady',
    ]);
    expect(demo.cards.map(({ delivery, card }) => `${delivery} ${card.status}`)).toEqual([
      ...['new QUEUED', 'update DELIVERED', 'update APPROVED_PENDING', 'update VERIFIED'],
      ...['new QUEUED', 'update DELIVERED', 'update APPROVED_PENDING', 'update VERIFIED'],
      ...['new QUEUED', 'update REVIEWED_NO_CHANGE'],
    ]);
  });
});

describe('[F02] the latest changes of a fresh demo', () => {
  /** The call's own view of a demo's bill, which follows the bill from the moment a test says. */
  function followBill(demo: Demo) {
    let scope: BasketScope | null = null;
    const listeners = new Set<(scope: BasketScope | null) => void>();
    const { register } = demo;
    const query = createQueryFacade({
      catalog: loadCatalog(),
      source: {
        scope: () => scope,
        onScope(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        snapshot: () => register.snapshot(),
        events: (_, listener) => register.onEvent(listener),
      },
    });
    const notices: BasketNotice[] = [];
    query.onNotice((notice) => notices.push(notice));
    return {
      notices,
      view: () => query.view(),
      follow(): void {
        scope = demo.scope;
        for (const listener of listeners) listener(scope);
      },
      facts(): BasketFacts {
        const view = query.view();
        if (!view.available) throw new Error(`expected the bill, not ${view.reason}`);
        return view;
      },
    };
  }
  const NOT_LINKED = { available: false, reason: 'notLinked' };

  it('[F02] the empty bill can be read before the first scan; each scan is told as one change, and so is what a request changes later', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const bill = followBill(demo);
    expect(bill.view()).toEqual(NOT_LINKED);

    bill.follow();
    expect(bill.facts()).toMatchObject({ mode: 'solo', lines: [], totalPaise: 0, changes: [] });
    expect(bill.notices).toEqual([{ kind: 'availability', view: bill.facts() }]);

    /** The quantity before and after, and the item, of each of the latest changes. */
    const changes = () =>
      bill
        .facts()
        .changes.map(({ before, after }) => [
          before?.quantity ?? null,
          after.quantity,
          after.item.sku,
        ]);
    for (const [count, sku] of SOLO_SCANS.entries()) {
      expect(await demo.scan(sku)).toEqual(APPLIED);
      expect(bill.notices).toHaveLength(count + 2);
      expect(changes().at(-1)?.[2]).toBe(sku);
    }
    expect(bill.facts().totalPaise).toBe(SAMPLE_PAISE);
    expect(changes()).toEqual([
      [1, 2, COFFEE],
      [null, 1, 'BRD'],
      [null, 1, 'TEA'],
    ]);

    demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
    expect(await demo.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect(bill.facts().totalPaise).toBe(ONE_COFFEE_PAISE);
    expect(changes().at(-1)).toEqual([2, 1, COFFEE]);
  });

  it('[F02] the demo the dialog is tested with starts as a real one stands once all is scanned, but for the latest changes', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const bill = followBill(demo);
    await demo.scanAll();
    bill.follow();
    const fake = createFakeFacades({ clock: bench.scheduler, start: 'unpaired' });
    expect(fake.query.view()).toEqual(NOT_LINKED);
    expect(fake.session.startSolo().ok).toBe(true);

    const view = fake.query.view();
    expect(view).toMatchObject({
      available: true,
      mode: 'solo',
      totalPaise: SAMPLE_PAISE,
      changes: [],
    });
    // All but the line IDs, which each makes for itself, and the numbers that count the writes: the
    // bill of the fake is there from the start, and the real one took five scans, two of the coffee.
    const withoutIds = (facts: BasketFacts) => ({
      ...facts,
      revision: null,
      lines: facts.lines.map((line) => ({ ...line, lineId: null, version: null })),
    });
    if (!view.available) throw new Error('expected the bill of the fake demo');
    expect(withoutIds(view)).toEqual(withoutIds(bill.facts()));
  });
});

describe('[T02] who hears a solo demo', () => {
  it('[T02] its one call hears every announcement, and no other call hears any, even on the demo’s own bus', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    await demo.scanAll();
    demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
    expect(await demo.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect(await demo.ready()).toEqual(APPLIED);

    expect(spoken(demo.announcements)).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED', 'basketReady']);
    expect(demo.callHeard).toEqual(
      demo.announcements.map((announcement) => ({ kind: 'announcement', announcement })),
    );
    expect(demo.strangerHeard).toEqual([]);
  });

  it('[T02] a listener that unsubscribed hears nothing more, and the others go on', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const heard: unknown[] = [];
    const ends = [
      demo.register.onEvent((event) => heard.push(event)),
      demo.register.onAnnouncement((announcement) => heard.push(announcement)),
      demo.register.onCard((card) => heard.push(card)),
    ];
    await demo.scanAll();
    expect(heard).toHaveLength(5);
    for (const end of ends) end();
    demo.send(COFFEE, { kind: 'remove' });
    expect(heard).toHaveLength(5);
    expect([demo.events.length, demo.announcements.length, demo.cards.length]).toEqual([6, 1, 1]);
  });
});

describe('[T02] two demos and a staffed lane at the same time', () => {
  /** Two demos and one staffed lane over one clock, scheduler, random source and logger. */
  async function world() {
    const bench = serviceDeps();
    const first = openDemo(bench, CALL_A);
    const second = openDemo(bench, CALL_B);
    const staffed = await openStaffed(bench);
    return { bench, first, second, staffed };
  }

  it('[T02] each demo is scanned to ₹1,140 by itself, and all that one does changes and reaches neither the other nor the staffed lane', async () => {
    const { bench, first, second, staffed } = await world();
    await second.scanAll();
    second.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    staffed.send();
    const before = [second.seen(), staffed.seen()];
    const step = async (work: () => unknown): Promise<void> => {
      const seen = first.seen();
      await work();
      await settle(bench);
      expect(first.seen()).not.toBe(seen);
      expect([second.seen(), staffed.seen()]).toEqual(before);
    };

    for (const sku of SOLO_SCANS) await step(() => first.scan(sku));
    expect(first.total()).toBe(SAMPLE_PAISE);
    await step(() => first.send(COFFEE, { kind: 'setQuantity', quantity: 1 }));
    await step(() => first.onCard('CardRendered'));
    await step(() => first.onCard('ApplyRequest'));
    expect([first.total(), second.total(), staffed.total()]).toEqual([
      ONE_COFFEE_PAISE,
      SAMPLE_PAISE,
      SAMPLE_PAISE,
    ]);
    await step(() => first.ready());
    await step(() => {
      first.register.close();
    });

    // The others go on from where they were.
    expect(await second.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect([second.total(), staffed.total()]).toEqual([ONE_COFFEE_PAISE, SAMPLE_PAISE]);
    expect(bench.capture.records()).toEqual([]);
  });

  it('[T02] all that happens on the staffed lane changes and reaches neither demo', async () => {
    const { bench, first, second, staffed } = await world();
    for (const demo of [first, second]) {
      await demo.scanAll();
      demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    }
    const before = [first.seen(), second.seen()];
    const step = async (work: () => unknown): Promise<void> => {
      const seen = staffed.seen();
      await work();
      await settle(bench);
      expect(staffed.seen()).not.toBe(seen);
      expect([first.seen(), second.seen()]).toEqual(before);
    };

    await step(() => staffed.act({ type: 'Scan', generation: 1, sku: 'TEA' }));
    await step(() => staffed.act({ type: 'IssueCode', generation: 1 }));
    const request = staffed.send();
    await step(() =>
      staffed.act({
        type: 'ApplyRequest',
        generation: 1,
        requestId: request.requestId,
        requestVersion: request.version,
      }),
    );
    expect(staffed.total()).toBe(106_000);
    await step(() => staffed.act({ type: 'Ready', generation: 1 }));
    await step(() => staffed.act({ type: 'Reset', generation: 1 }));
    await step(() => {
      staffed.services.closeLane(staffed.lane);
    });
    expect(await first.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    expect([first.total(), second.total()]).toEqual([ONE_COFFEE_PAISE, SAMPLE_PAISE]);
  });
});

describe('[T02] the key a demo’s register holds its basket under', () => {
  it('[T02] no staffed lane can have it: it is none of the labels a lane request can draw', () => {
    const drawn = new Set<LaneLabel>();
    const numbers = new Set<number>();
    // Every number the draw can ask its random source for, one after the other.
    let next = 0;
    let most = Number.POSITIVE_INFINITY;
    const random = {
      nextUint32: () => next,
      nextInt(maxExclusive: number) {
        most = maxExclusive;
        return next;
      },
    };
    for (; next < most; next += 1) {
      const label = drawLaneLabel(random, () => false);
      if (label === null) throw new Error('expected a label');
      numbers.add(next);
      drawn.add(label);
    }
    expect(drawn.size).toBe(9_000);
    expect(numbers.size).toBe(9_000);
    expect(drawn.has(laneLabelOf(1000))).toBe(true);
    expect(drawn.has(SOLO_KEY)).toBe(false);
    expect([...drawn].every((label) => label.startsWith('Lane '))).toBe(true);
    expect(SOLO_KEY.startsWith('Lane ')).toBe(false);
  });

  const holdsKey = (value: unknown): boolean =>
    JSON.stringify(value).toLowerCase().includes(SOLO_KEY.toLowerCase());

  it('[T02] it is in no snapshot, event, card, announcement or log line of a whole demo', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    // A listener that fails has the demo's bus write log lines.
    demo.register.onCard(() => {
      throw new Error('a listener fails');
    });
    const snapshots: unknown[] = [demo.register.snapshot()];
    const step = async (work: () => unknown): Promise<void> => {
      await work();
      await settle(bench);
      snapshots.push(demo.register.snapshot(), demo.register.requests.openRequest(demo.scope));
    };
    await step(() => demo.scanAll());
    await step(() => demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 }));
    await step(() => demo.ready());
    await step(() => demo.onCard('CardRendered'));
    await step(() => demo.onCard('ApplyRequest'));
    await step(() => demo.ready());
    expect(demo.register.snapshot()?.basket.state).toBe('READY');
    demo.register.close();

    const heard = {
      snapshots,
      events: demo.published,
      cards: demo.cards,
      lane: demo.lane,
      announcements: demo.announcements,
      call: demo.callHeard,
      scope: demo.scope,
      capability: demo.register.authority.capability,
      lines: bench.capture.lines,
    };
    for (const [what, said] of Object.entries(heard)) {
      expect(Array.isArray(said) ? said.length : 1, what).toBeGreaterThan(0);
      expect(holdsKey(said), what).toBe(false);
    }
  });

  it('[T02] the same search finds it where a staffed lane would carry it', () => {
    const { deps } = serviceDeps();
    const { openLane, store } = createRegisterServices({ ...deps, faults: null });
    openLane(SOLO_KEY);
    expect(holdsKey(store.current(SOLO_KEY))).toBe(true);
  });

  it('[T02] no other source file of the server holds it, in any case, so no spoken template and no log text can say it', () => {
    const serverSource = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const code = readdirSync(serverSource, { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.[cm]?[jt]sx?$/.test(name) && !/(?:\.test|-support)\.ts$/.test(name))
      .map((name) => join(serverSource, name));
    const holding = code
      .filter((file) => readFileSync(file, 'utf8').toLowerCase().includes(SOLO_KEY.toLowerCase()))
      .map((file) => relative(serverSource, file).split(sep).join('/'));
    // The one file that names it is found, so the search works.
    expect(holding).toEqual(['solo/register.ts']);
    // The walk covers the spoken templates, and every part that logs.
    const parts = new Set(code.map((file) => relative(serverSource, file).split(sep)[0]));
    expect([...parts]).toEqual(
      expect.arrayContaining(['logging', 'register', 'services', 'solo', 'voice', 'wiring']),
    );
    expect(code.some((file) => file.includes(join('voice', 'templates')))).toBe(true);
  });
});

describe('[T02] pairing in the register of a demo', () => {
  it('[T02] a whole demo asks its pairing service for nothing', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    await demo.scanAll();
    demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
    expect(await demo.onCard('ApplyRequest')).toEqual(APPLIED);
    await settle(bench);
    demo.send(COFFEE, { kind: 'priceReview' });
    expect(await demo.onCard('CloseReview')).toEqual(APPLIED);
    expect(await demo.ready()).toEqual(APPLIED);
    expect(demo.core.askedOfPairing).toEqual([]);

    // The count does see a call: a code asked for at the register itself is refused by pairing.
    const atRegister = { kind: 'lane', lane: SOLO_KEY } as const;
    expect(
      await demo.core.core.cashier.act(atRegister, { type: 'IssueCode', generation: 1 }),
    ).toEqual(rejected('notFound'));
    expect(demo.core.askedOfPairing).toEqual(['issueCode']);
    expect(demo.lane.some((message) => message.kind === 'pairing')).toBe(false);
  });

  it('[T02] it issues no code, takes none, links no call and tells nobody anything', () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const { pairing } = demo.core.deps;
    const before = demo.seen();
    const offer = 'offer-1' as Parameters<PairingService['cashierAccept']>[2];
    const check = { ...demo.scope, settlingRequest: null };
    const { generation } = demo.scope;

    const refusals = [
      pairing.laneOpened(SOLO_KEY, demo.scope),
      pairing.issueCode(SOLO_KEY, generation, check),
      pairing.cashierAccept(SOLO_KEY, generation, offer),
      pairing.cashierReject(SOLO_KEY, generation, offer),
      pairing.basketClosed(SOLO_KEY, demo.scope),
      pairing.laneReset(SOLO_KEY, demo.scope),
      pairing.laneClosed(SOLO_KEY),
      ...['000000', '123456', ''].map((code) => pairing.enterCode(CALL_A, code, null)),
      pairing.shopperConfirm(CALL_A),
      pairing.shopperReject(CALL_A),
    ];
    expect(refusals.filter((result) => result.ok)).toEqual([]);
    expect(pairing.laneView(SOLO_KEY)).toBeNull();
    expect(pairing.linkOf(CALL_A)).toBeNull();
    expect(pairing.callPairing(CALL_A)).toMatchObject({ state: 'unpaired', failedAttempts: 0 });
    expect(() => pairing.callerKey('+15005550006')).toThrow();
    pairing.callEnded(CALL_A);
    expect(demo.seen()).toBe(before);
    expect(bench.scheduler.pendingCount()).toBe(0);
  });
});

describe('[T02] the end of a demo', () => {
  /** The states a demo can be closed in, each with a timer that waits on the scheduler, or none. */
  const STATES: readonly (readonly [string, number, (demo: Demo, bench: Bench) => unknown])[] = [
    ['empty', 0, () => undefined],
    ['with one item scanned', 0, (demo) => demo.scan(COFFEE)],
    ['with all scanned', 0, (demo) => demo.scanAll()],
    [
      'with a draft',
      1,
      async (demo) => {
        await demo.scanAll();
        const line = demo.register.snapshot()?.basket.lines[0];
        if (line === undefined) throw new Error('expected a line');
        const { requests } = demo.register;
        expect(requests.draft(demo.scope, line.lineId, { kind: 'remove' }).ok).toBe(true);
      },
    ],
    [
      'with a request its cashier has not seen',
      2,
      async (demo) => {
        await demo.scanAll();
        demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
      },
    ],
    [
      'with a request that waits for 9',
      1,
      async (demo) => {
        await demo.scanAll();
        demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
        expect(await demo.onCard('CardRendered')).toEqual(APPLIED);
      },
    ],
    [
      'marked ready',
      0,
      async (demo) => {
        await demo.scanAll();
        expect(await demo.ready()).toEqual(APPLIED);
      },
    ],
  ];

  it.each(STATES)(
    '[T02] closed %s, it has no basket and no timer, and no later write, action or deadline has any effect',
    async (_, timers, reach) => {
      const bench = serviceDeps();
      const demo = openDemo(bench);
      await reach(demo, bench);
      expect(bench.scheduler.pendingCount()).toBe(timers);
      const { register, scope } = demo;
      const { requests } = register;
      const line = register.snapshot()?.basket.lines[0];
      const open = requests.openRequest(scope);

      register.close();
      const said = demo.said();
      const expectGone = (): void => {
        expect(register.snapshot()).toBeNull();
        expect(bench.scheduler.pendingCount()).toBe(0);
        expect(requests.openRequest(scope)).toBeNull();
        expect(demo.said()).toEqual(said);
      };
      expectGone();

      for (const sku of SOLO_SCANS) expect(await demo.scan(sku)).toEqual(rejected('notAllowed'));
      expect(await demo.ready()).toEqual(rejected('notAllowed'));
      if (line !== undefined) {
        expect(requests.draft(scope, line.lineId, { kind: 'remove' })).toEqual({
          ok: false,
          error: 'unknownBasket',
        });
      }
      if (open !== null) {
        const { generation, requestId, version } = open;
        for (const type of ['CardRendered', 'ApplyRequest', 'CloseReview'] as const) {
          expect(await demo.act({ type, generation, requestId, requestVersion: version })).toEqual(
            rejected('notAllowed'),
          );
        }
        expect(await requests.withdraw(scope, requestId, version)).toEqual({
          ok: false,
          error: 'unknownBasket',
        });
        expect(requests.request(scope, requestId)).toBeNull();
      }
      requests.callEnded(scope);
      expectGone();

      // Past every deadline, and a second close.
      await bench.scheduler.advanceByAsync(ONE_DAY_MS);
      expect(() => {
        register.close();
      }).not.toThrow();
      await bench.scheduler.advanceByAsync(ONE_DAY_MS);
      expectGone();
      expect(bench.capture.records()).toEqual([]);
    },
  );

  it('[T02] a draft read back before the close cannot be sent after it', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    await demo.scanAll();
    const { requests } = demo.register;
    const line = demo.register.snapshot()?.basket.lines[0];
    if (line === undefined) throw new Error('expected a line');
    const drafted = requests.draft(demo.scope, line.lineId, { kind: 'remove' });
    if (!drafted.ok) throw new Error('expected a draft');
    demo.register.close();
    expect(requests.submit(demo.scope, drafted.value.draftId)).toEqual({
      ok: false,
      error: 'unknownBasket',
    });
    expect(demo.cards).toEqual([]);
  });

  it('[T02] nothing its register would still announce reaches the call', () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const announce = (): void => {
      demo.core.deps.bus.announce({ kind: 'basket', ...demo.scope }, { kind: 'basketReady' });
      demo.core.deps.bus.announce({ kind: 'call', callHandle: CALL_A }, { kind: 'basketReady' });
    };
    announce();
    expect(spoken(demo.announcements)).toEqual(['basketReady', 'basketReady']);
    demo.register.close();
    announce();
    expect(demo.announcements).toHaveLength(2);
    expect(demo.callHeard).toHaveLength(2);
  });

  it('[T02] every subscription made through the register ends with it, also one ended before, and no listener hears anything after it', async () => {
    const bench = serviceDeps();
    const demo = openDemo(bench);
    const { register, bus, scope } = demo;
    const heard: unknown[] = [];
    const hear = (said: unknown): void => {
      heard.push(said);
    };
    const before = demo.standing();
    const ended = [register.onEvent(hear), register.onAnnouncement(hear), register.onCard(hear)];
    expect(demo.standing()).toBe(before + 3);
    for (const end of ended) end();
    expect(demo.standing()).toBe(before);
    // Each of these is heard until the close.
    const late = [register.onEvent(hear), register.onAnnouncement(hear), register.onCard(hear)];
    await demo.scanAll();
    demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(heard).toHaveLength(8);
    const [card] = demo.cards;
    if (card === undefined) throw new Error('expected a card');

    register.close();
    // All that still stands is this file's own listeners, made on the bus past the register.
    expect(demo.standing()).toBe(3);
    const direct: unknown[] = [];
    bus.subscribeBasket(scope, (event) => direct.push(event));
    bus.subscribeCall(CALL_A, (message) => direct.push(message));
    bus.subscribeLane(SOLO_KEY, (message) => direct.push(message));
    const counts = [demo.events.length, demo.announcements.length, demo.cards.length];
    // The bus itself would still deliver to whoever is subscribed to it.
    bus.announce({ kind: 'call', callHandle: CALL_A }, { kind: 'basketReady' });
    bus.card(SOLO_KEY, 'update', card.card);
    bus.publish({ kind: 'sourceHealthChanged', ...scope, payload: { sourceHealth: 'stale' } });
    expect(direct).toHaveLength(3);
    expect(heard).toHaveLength(8);
    expect([demo.events.length, demo.announcements.length, demo.cards.length]).toEqual(counts);

    for (const end of [...ended, ...late]) end();
    register.close();
    expect(demo.standing()).toBe(6);
  });

  it('[T02] closing one demo, once or twice, leaves the timers and the basket of the other', async () => {
    const bench = serviceDeps();
    const first = openDemo(bench, CALL_A);
    const second = openDemo(bench, CALL_B);
    for (const demo of [first, second]) {
      await demo.scanAll();
      demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    }
    const pending = bench.scheduler.pendingCount();
    const before = second.seen();
    first.register.close();
    first.register.close();
    expect(bench.scheduler.pendingCount()).toBe(pending / 2);
    expect(second.seen()).toBe(before);

    const said = first.said();
    await bench.scheduler.advanceByAsync(ONE_DAY_MS);
    expect(first.said()).toEqual(said);
    expect(spoken(second.announcements)).toEqual(['QUEUED', 'receiptOutstanding', 'EXPIRED']);
  });

  /** A write settles within this many turns of the promise queue, as the last case checks. */
  const TURNS = 20;

  it('[T02] a close while an item is being scanned, at any moment of it, leaves nothing behind', async () => {
    const answers = new Set<string>();
    const closedAt = new Set<number | undefined>();
    for (let count = 0; count <= TURNS; count += 1) {
      const bench = serviceDeps();
      const demo = openDemo(bench);
      const write = demo.scan(RICE);
      if (count > 0) await turns(count);
      closedAt.add(demo.total());
      demo.register.close();
      const said = demo.said();
      const result = await write;
      answers.add(result.outcome === 'rejected' ? result.reason : result.outcome);
      await bench.scheduler.advanceByAsync(ONE_DAY_MS);
      expect(demo.register.snapshot()).toBeNull();
      expect(demo.said()).toEqual(said);
      expect(bench.scheduler.pendingCount()).toBe(0);
      expect(bench.capture.records()).toEqual([]);
    }
    // The first close came before the write, and the last one after its answer.
    expect([...closedAt]).toEqual([0, RICE_PAISE]);
    expect([...answers]).toEqual(['sessionExpired', 'applied']);
  });

  it('[T02] a close while an approved change is being written, at any moment of it, says nothing more and leaves nothing behind', async () => {
    const closedIn = new Set<string>();
    for (let count = 0; count <= TURNS; count += 1) {
      const bench = serviceDeps();
      const demo = openDemo(bench);
      await demo.scanAll();
      demo.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
      const approval = demo.onCard('ApplyRequest');
      if (count > 0) await turns(count);
      const status = demo.register.requests.openRequest(demo.scope)?.status ?? 'closed';
      closedIn.add(`${status} at ${String(demo.total())}`);
      demo.register.close();
      const said = demo.said();
      await approval;
      await bench.scheduler.advanceByAsync(ONE_DAY_MS);
      expect(demo.register.snapshot()).toBeNull();
      expect(demo.said()).toEqual(said);
      expect(bench.scheduler.pendingCount()).toBe(0);
      expect(bench.capture.records()).toEqual([]);
    }
    // Before the approval, before its write, once it is written but not verified, and after that.
    expect([...closedIn]).toEqual([
      `QUEUED at ${String(SAMPLE_PAISE)}`,
      `APPROVED_PENDING at ${String(SAMPLE_PAISE)}`,
      `APPROVED_PENDING at ${String(ONE_COFFEE_PAISE)}`,
      `closed at ${String(ONE_COFFEE_PAISE)}`,
    ]);
  });
});
