import { EventIdSchema, type Event } from '@hear-my-cart/contracts';
import type { Paise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type {
  BasketFacts,
  BasketNotice,
  BasketView,
  CallBasketSource,
  LineFacts,
  QueryFacade,
} from '../facade.js';
import { createQueryFacade } from './index.js';
import { SKU, createTestRegister, testCatalog, type TestRegister } from './test-support.js';

const NOT_LINKED: BasketView = { available: false, reason: 'notLinked' };
const STALE: BasketView = { available: false, reason: 'stale' };
const GAP: BasketView = { available: false, reason: 'gap' };

/** The sample basket's total: two instant coffee, rice, bread and tea. */
const SAMPLE_TOTAL = 114_000;
const TEA = 16_000;
const BREAD = 10_000;

function facts(view: BasketView): BasketFacts {
  if (!view.available) throw new Error(`expected an available view, not ${view.reason}`);
  return view;
}

/** A register lane with the sample loaded and the call linked to it, and the call's facade. */
function linkedSample(options: Parameters<typeof createTestRegister>[0] = {}): {
  readonly register: TestRegister;
  readonly query: QueryFacade;
} {
  const register = createTestRegister(options);
  register.loadSample();
  register.source.link(register.scope());
  const query = createQueryFacade({ catalog: register.catalog, source: register.source });
  return { register, query };
}

function listen(query: QueryFacade): BasketNotice[] {
  const notices: BasketNotice[] = [];
  query.onNotice((notice) => {
    notices.push(notice);
  });
  return notices;
}

function label(notice: BasketNotice): string {
  if (notice.kind === 'applied') return `applied ${notice.event.kind}`;
  return notice.view.available ? 'available' : notice.view.reason;
}

function only<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error('expected exactly one item');
  return item;
}

describe('query facade: linking', () => {
  it('[T13] a call with no basket is notLinked, and reads no snapshot', () => {
    const register = createTestRegister();
    register.loadSample();
    const query = createQueryFacade({ catalog: register.catalog, source: register.source });

    expect(query.view()).toEqual(NOT_LINKED);
    expect(register.source.snapshotReads()).toBe(0);
  });

  it('[F02] a scope given at creation starts the view from the register snapshot', () => {
    const { register, query } = linkedSample();
    const view = facts(query.view());

    expect(view.mode).toBe('staffed');
    expect(view.state).toBe('SCANNING');
    expect(view.revision).toBe(register.basket().revision);
    expect(view.totalPaise).toBe(SAMPLE_TOTAL);
    expect(view.lines.map((line) => [line.item.spokenName, line.quantity])).toEqual([
      ['instant coffee', 2],
      ['rice', 1],
      ['bread', 1],
      ['tea', 1],
    ]);
    expect(view.removed).toEqual([]);
    expect(view.changes).toEqual([]);
  });

  it('[T03] line facts come from the register lines and the catalog', () => {
    const { register, query } = linkedSample();
    const view = facts(query.view());

    expect(view.lines[0]).toEqual({
      lineId: register.line(SKU.coffee).lineId,
      version: 1,
      item: {
        sku: 'COF-I',
        variant: 'std',
        name: 'Instant coffee',
        spokenName: 'instant coffee',
        size: '200 g',
        unit: 'packet',
        unitPlural: 'packets',
      },
      quantity: 2,
      unitPricePaise: 24_000,
      discountPaise: 0,
      linePricePaise: 48_000,
      hasOffer: false,
    });
    expect(view.catalog.map((item) => item.sku)).toEqual(['COF-I', 'RIC', 'BRD', 'TEA', 'COF-F']);
    expect(view.pricesComplete).toBe(true);
    expect(view.discountsComplete).toBe(true);
  });

  it('[T03] the completeness of prices and discounts comes from the catalog', () => {
    const cases = [
      [false, true],
      [true, false],
      [false, false],
    ] as const;
    for (const [prices, discounts] of cases) {
      const { query } = linkedSample({ catalog: testCatalog({ prices, discounts }) });
      const view = facts(query.view());
      expect([view.pricesComplete, view.discountsComplete]).toEqual([prices, discounts]);
    }
  });

  it('[T13] a scope given later through onScope starts the view and is announced', () => {
    const register = createTestRegister();
    register.loadSample();
    const query = createQueryFacade({ catalog: register.catalog, source: register.source });
    const notices = listen(query);

    register.source.link(register.scope());

    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL);
    expect(notices).toEqual([{ kind: 'availability', view: query.view() }]);
  });

  it('[T13] the facade subscribes to the events before it reads the snapshot', () => {
    const register = createTestRegister();
    register.loadSample();
    register.source.link(register.scope());
    const calls: string[] = [];
    const source: CallBasketSource = {
      scope: () => register.source.scope(),
      onScope: (listener) => register.source.onScope(listener),
      snapshot: (scope) => {
        calls.push('snapshot');
        return register.source.snapshot(scope);
      },
      events: (scope, listener) => {
        calls.push('events');
        return register.source.events(scope, listener);
      },
    };

    createQueryFacade({ catalog: register.catalog, source });

    expect(calls).toEqual(['events', 'snapshot']);
  });

  it('[T13] a link that ends makes the view notLinked and stops following the basket', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);

    register.source.link(null);

    expect(query.view()).toEqual(NOT_LINKED);
    expect(notices).toEqual([{ kind: 'availability', view: NOT_LINKED }]);
    expect(register.source.eventListeners()).toBe(0);
    register.scan(SKU.tea);
    expect(notices).toHaveLength(1);
    expect(query.view()).toEqual(NOT_LINKED);
  });

  it('[T13] the same scope again changes nothing and reads no snapshot', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);
    const before = query.view();
    const reads = register.source.snapshotReads();

    register.source.link(register.scope());

    expect(notices).toEqual([]);
    expect(register.source.snapshotReads()).toBe(reads);
    expect(query.view()).toBe(before);
  });

  it('[T13] a solo basket is live', () => {
    const { query } = linkedSample({ mode: 'solo' });

    expect(facts(query.view()).mode).toBe('solo');
  });

  it('[T13] a line the catalog cannot name fails closed as a gap', () => {
    const register = createTestRegister();
    register.loadSample();
    register.source.link(register.scope());
    const query = createQueryFacade({
      catalog: testCatalog({ without: SKU.tea }),
      source: register.source,
    });

    expect(query.view()).toEqual(GAP);
  });

  it('[T13] a snapshot of another basket is never taken into the view', () => {
    const register = createTestRegister();
    register.loadSample();
    register.source.link(register.scope());
    const other = createTestRegister({ seed: 99 });
    other.loadSample();
    const source: CallBasketSource = {
      scope: () => register.source.scope(),
      onScope: (listener) => register.source.onScope(listener),
      snapshot: () => other.source.snapshot(other.scope()),
      events: (scope, listener) => register.source.events(scope, listener),
    };

    const query = createQueryFacade({ catalog: register.catalog, source });

    expect(query.view()).toEqual(GAP);
  });
});

describe('query facade: events', () => {
  it('[T13] an applied event updates the view before its listeners hear it', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);
    const totals: number[] = [];
    query.onNotice(() => {
      totals.push(facts(query.view()).totalPaise);
    });

    const scan = register.scan(SKU.bread);

    expect(notices).toEqual([{ kind: 'applied', event: only(scan) }]);
    expect(totals).toEqual([SAMPLE_TOTAL + BREAD]);
  });

  it('[T13] state changes are applied and reported in register order', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);

    register.ready();
    expect(facts(query.view()).state).toBe('READY');
    const edit = register.setQuantity(SKU.coffee, 1);

    expect(edit.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
    expect(notices.map(label)).toEqual([
      'applied basketStateChanged',
      'applied basketStateChanged',
      'applied lineChanged',
    ]);
    expect(facts(query.view()).state).toBe('SCANNING');
    expect(facts(query.view()).totalPaise).toBe(90_000);
  });

  it('[T13] a replayed event is ignored and never reported', () => {
    const { register, query } = linkedSample();
    const scan = register.scan(SKU.bread);
    const view = query.view();
    const notices = listen(query);

    register.source.deliver(scan);
    register.source.deliver(scan);

    expect(notices).toEqual([]);
    expect(query.view()).toBe(view);
  });

  it('[T13] an event older than the view is ignored and never reported', () => {
    const { register, query } = linkedSample();
    const scan = only(register.scan(SKU.bread));
    const started = register.history()[0];
    if (started === undefined) throw new Error('expected the basket start event');
    const view = query.view();
    const notices = listen(query);
    const copy: Event = { ...scan, eventId: EventIdSchema.parse(`evt-${'q'.repeat(16)}`) };

    register.source.deliver([started, copy]);

    expect(notices).toEqual([]);
    expect(query.view()).toBe(view);
  });

  it('[T13] a reordered older revision never replaces a newer one', () => {
    const { register, query } = linkedSample();
    register.source.holdEvents();
    const first = register.setQuantity(SKU.coffee, 1);
    const second = register.applyOffer(SKU.rice);

    register.source.deliver(second);
    expect(facts(query.view()).totalPaise).toBe(86_000);
    const notices = listen(query);
    register.source.deliver(first);

    expect(facts(query.view()).totalPaise).toBe(86_000);
    expect(notices).toEqual([]);
  });

  it('[T13] request, pairing and blocked-close events change nothing and are not reported', () => {
    const { register, query } = linkedSample();
    const view = query.view();
    const notices = listen(query);

    register.pairing();
    expect(notices).toEqual([]);
    expect(query.view()).toEqual(view);

    // The event still counted: the next one applies without a gap.
    const scan = register.scan(SKU.tea);
    expect(notices).toEqual([{ kind: 'applied', event: only(scan) }]);
  });
});

describe('query facade: gaps and snapshots', () => {
  it('[T13] a missed event withholds facts until a snapshot makes the view whole', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);
    register.source.snapshotsFrom('none');
    register.source.holdEvents();
    register.scan(SKU.tea);
    register.source.deliver(register.scan(SKU.bread));

    expect(query.view()).toEqual(GAP);
    expect(notices).toEqual([{ kind: 'availability', view: GAP }]);

    register.source.snapshotsFrom('register');
    const view = facts(query.view());
    expect(view.totalPaise).toBe(SAMPLE_TOTAL + TEA + BREAD);
    expect(notices).toEqual([
      { kind: 'availability', view: GAP },
      { kind: 'availability', view },
    ]);
  });

  it('[T13] an event that reveals a gap makes the facade read a snapshot at once', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);
    register.source.holdEvents();
    register.scan(SKU.tea);
    const later = register.scan(SKU.bread);
    const reads = register.source.snapshotReads();

    register.source.deliver(later);

    // The register's snapshot already includes the event, so the view is whole again at once.
    expect(register.source.snapshotReads()).toBe(reads + 1);
    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL + TEA + BREAD);
    expect(register.source.snapshotReads()).toBe(reads + 1);
    expect(notices).toEqual([{ kind: 'availability', view: query.view() }]);
  });

  it('[T13] while the view is not whole, every later event and every read asks again', () => {
    const { register, query } = linkedSample();
    register.source.snapshotsFrom('none');
    register.source.holdEvents();
    register.scan(SKU.tea);
    const second = register.scan(SKU.bread);
    const third = register.scan(SKU.bread);
    const reads = register.source.snapshotReads();

    register.source.deliver(second);
    register.source.deliver(third);
    expect(register.source.snapshotReads()).toBe(reads + 2);

    expect(query.view()).toEqual(GAP);
    expect(query.view()).toEqual(GAP);
    expect(register.source.snapshotReads()).toBe(reads + 4);
  });

  it('[T13] a whole view reads no snapshot', () => {
    const { register, query } = linkedSample();
    const reads = register.source.snapshotReads();

    query.view();
    register.scan(SKU.tea);
    query.view();

    expect(register.source.snapshotReads()).toBe(reads);
  });

  it('[T13] an event of a later generation leaves a gap until the scope changes', () => {
    const { register, query } = linkedSample();
    const previous = register.scope();
    const next = register.reset();
    expect(facts(query.view()).state).toBe('CLOSED');
    const started = register.history(next)[0];
    if (started === undefined) throw new Error('expected the basket start event');

    register.source.deliver([started], previous);
    expect(query.view()).toEqual(GAP);
    expect(query.view()).toEqual(GAP);

    register.source.link(next);
    const view = facts(query.view());
    expect(view.revision).toBe(0);
    expect(view.lines).toEqual([]);
    expect(view.totalPaise).toBe(0);
    expect(view.changes).toEqual([]);
  });

  it('[T13] a stale source withholds facts until it is live again', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);

    const stale = register.health('stale');
    expect(query.view()).toEqual(STALE);
    expect(notices).toEqual([
      { kind: 'applied', event: only(stale) },
      { kind: 'availability', view: STALE },
    ]);

    const scan = register.scan(SKU.tea);
    expect(notices.at(-1)).toEqual({ kind: 'applied', event: only(scan) });
    expect(query.view()).toEqual(STALE);

    const live = register.health('live');
    const view = facts(query.view());
    expect(view.totalPaise).toBe(SAMPLE_TOTAL + TEA);
    expect(notices.slice(-2)).toEqual([
      { kind: 'applied', event: only(live) },
      { kind: 'availability', view },
    ]);
  });

  it('[T13] a snapshot taken while the source is stale gives a stale view', () => {
    const register = createTestRegister();
    register.loadSample();
    register.health('stale');
    register.source.link(register.scope());
    const query = createQueryFacade({ catalog: register.catalog, source: register.source });

    expect(query.view()).toEqual(STALE);
    register.health('live');
    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL);
  });
});

describe('query facade: lines and latest changes', () => {
  it('[F02] a removed line moves from the lines to the removed lines', () => {
    const { register, query } = linkedSample();
    const bread = register.line(SKU.bread);

    register.setQuantity(SKU.bread, 0);
    let view = facts(query.view());
    expect(view.lines.map((line) => line.item.sku)).toEqual(['COF-I', 'RIC', 'TEA']);
    expect(view.removed.map((line) => [line.lineId, line.quantity, line.linePricePaise])).toEqual([
      [bread.lineId, 0, 0],
    ]);
    expect(view.totalPaise).toBe(SAMPLE_TOTAL - BREAD);

    register.scan(SKU.bread);
    view = facts(query.view());
    const again = view.lines.find((line) => line.item.sku === SKU.bread);
    expect(again?.lineId).not.toBe(bread.lineId);
    expect(view.removed.map((line) => line.lineId)).toEqual([bread.lineId]);
  });

  /** Whether each line the view shows has an offer, by SKU: on the bill, then removed. */
  function offers(query: QueryFacade): {
    readonly lines: readonly (readonly [string, boolean])[];
    readonly removed: readonly (readonly [string, boolean])[];
  } {
    const { lines, removed } = facts(query.view());
    const told = (line: LineFacts): readonly [string, boolean] => [line.item.sku, line.hasOffer];
    return { lines: lines.map(told), removed: removed.map(told) };
  }

  it('[F07] a line has an offer when the catalog has one for its item: the rice and no other, also with the offer already on it', () => {
    const { register, query } = linkedSample();
    register.scan(SKU.filterCoffee);
    const onlyRice = [
      ['COF-I', false],
      ['RIC', true],
      ['BRD', false],
      ['TEA', false],
      ['COF-F', false],
    ];

    expect(offers(query)).toEqual({ lines: onlyRice, removed: [] });
    register.applyOffer(SKU.rice);
    expect(facts(query.view()).lines[1]?.discountPaise).toBe(4000);
    expect(offers(query)).toEqual({ lines: onlyRice, removed: [] });
  });

  it('[F07] a removed line still says whether its item has an offer, and so does the line it is scanned again as', () => {
    const { register, query } = linkedSample();

    register.setQuantity(SKU.rice, 0);
    register.setQuantity(SKU.tea, 0);
    const removed = [
      ['RIC', true],
      ['TEA', false],
    ];
    const left = [
      ['COF-I', false],
      ['BRD', false],
    ];
    expect(offers(query)).toEqual({ lines: left, removed });

    register.scan(SKU.rice);
    register.scan(SKU.tea);
    expect(offers(query)).toEqual({ lines: [...left, ...removed], removed });
  });

  /** What the catalog says of its items, short: the SKU, the price of one unit and the offer. */
  const storeOf = (view: BasketFacts): (readonly [string, number, number | null])[] | null =>
    view.store?.map(({ item, unitPricePaise, offerPaise }) => [
      item.sku,
      unitPricePaise,
      offerPaise,
    ]) ?? null;

  const WHOLE_STORE = [
    ['COF-I', 24_000, null],
    ['RIC', 40_000, 4_000],
    ['BRD', 10_000, null],
    ['TEA', 16_000, null],
    ['COF-F', 26_000, null],
  ];

  it('[F02] the view has the price and the offer of every item the store has, on the bill or not, and no change of the bill changes them', () => {
    const { register, query } = linkedSample();
    const before = facts(query.view());
    expect(storeOf(before)).toEqual(WHOLE_STORE);
    expect(before.store?.map(({ item }) => item)).toEqual(before.catalog);
    expect(before.store?.map((each) => Object.keys(each).sort())).toEqual(
      WHOLE_STORE.map(() => ['item', 'offerPaise', 'unitPricePaise']),
    );

    register.applyOffer(SKU.rice);
    register.setQuantity(SKU.bread, 0);
    register.scan(SKU.filterCoffee);
    expect(storeOf(facts(query.view()))).toEqual(WHOLE_STORE);
  });

  it('[F02] one price or offer that cannot be read or is no amount makes the whole of the store’s list unknown, never without an offer; the bill is told as before', () => {
    const { register, query } = linkedSample();
    const { catalog, source } = register;
    const whole = facts(query.view());
    // Values that the types rule out, as a catalog from elsewhere could hold them.
    const pricedAt = (value: number | undefined): typeof catalog.items =>
      catalog.items.map((item) =>
        item.sku === SKU.filterCoffee ? { ...item, unitPricePaise: value as Paise } : item,
      );
    const offering =
      (value: number | undefined): typeof catalog.offerFor =>
      (...asked) => {
        const offer = catalog.offerFor(...asked);
        return offer === null ? null : { ...offer, discountPaise: value as Paise };
      };
    const missing = undefined;
    const broken = [
      { ...catalog, items: pricedAt(Number.NaN) },
      { ...catalog, items: pricedAt(-1) },
      { ...catalog, items: pricedAt(missing) },
      { ...catalog, offerFor: offering(0.5) },
      { ...catalog, offerFor: offering(missing) },
    ];
    for (const each of broken) {
      const view = facts(createQueryFacade({ catalog: each, source }).view());
      expect(view).toEqual({ ...whole, store: null });
    }
  });

  it('[F02] a store’s list that could not be read is read again for the next view, and is then the same for every later one', () => {
    const { register } = linkedSample();
    let failing = true;
    let reads = 0;
    const query = createQueryFacade({
      catalog: {
        ...register.catalog,
        offerFor: (...asked) => {
          if (failing) throw new Error('the offers cannot be read');
          reads += 1;
          return register.catalog.offerFor(...asked);
        },
      },
      source: register.source,
    });
    expect(facts(query.view()).store).toBeNull();
    failing = false;
    register.setQuantity(SKU.coffee, 1);
    const healed = facts(query.view());
    expect(storeOf(healed)).toEqual(WHOLE_STORE);
    expect(reads).toBeGreaterThan(0);
    register.setQuantity(SKU.coffee, 3);
    expect(facts(query.view()).store).toBe(healed.store);
  });

  it('[F07] a catalog whose offers cannot be read: no line has a known offer, what the store offers is unknown, and every other fact is given as before', () => {
    const { register, query } = linkedSample();
    let reads = 0;
    const failing = createQueryFacade({
      catalog: {
        ...register.catalog,
        offerFor: () => {
          reads += 1;
          throw new Error('the offers cannot be read');
        },
      },
      source: register.source,
    });
    const notices = listen(failing);
    register.applyOffer(SKU.rice);
    register.setQuantity(SKU.bread, 0);

    const whole = facts(query.view());
    const view = facts(failing.view());
    const unknown = (line: LineFacts): LineFacts => ({ ...line, hasOffer: false });
    expect(reads).toBeGreaterThan(0);
    expect(whole.lines.map((line) => line.hasOffer)).toContain(true);
    expect(view).toEqual({
      ...whole,
      lines: whole.lines.map(unknown),
      removed: whole.removed.map(unknown),
      changes: whole.changes.map((change) => ({
        ...change,
        before: change.before === null ? null : unknown(change.before),
        after: unknown(change.after),
      })),
      store: null,
    });
    expect(notices.map(label)).toEqual(['applied lineChanged', 'applied lineChanged']);
  });

  it('[F07] the offer is on the line alone: no item the view gives, on a line or in the catalog, carries it', () => {
    const { query } = linkedSample();
    const view = facts(query.view());

    for (const item of [...view.lines.map((line) => line.item), ...view.catalog]) {
      expect(Object.keys(item).sort()).toEqual([
        'name',
        'size',
        'sku',
        'spokenName',
        'unit',
        'unitPlural',
        'variant',
      ]);
    }
  });

  it('[F02] latest changes keep the last three line writes since the link, oldest first', () => {
    const { register, query } = linkedSample();

    register.scan(SKU.bread);
    register.setQuantity(SKU.coffee, 1);
    register.applyOffer(SKU.rice);
    register.scan(SKU.filterCoffee);
    register.setQuantity(SKU.bread, 0);

    const view = facts(query.view());
    const revision = register.basket().revision;
    expect(
      view.changes.map((change) => [
        change.revision,
        change.cause,
        change.before?.quantity ?? null,
        change.before?.discountPaise ?? null,
        change.after.item.sku,
        change.after.quantity,
        change.after.discountPaise,
      ]),
    ).toEqual([
      [revision - 2, 'riceOffer', 1, 0, 'RIC', 1, 4000],
      [revision - 1, 'scan', null, null, 'COF-F', 1, 0],
      [revision, 'setQuantity', 2, 0, 'BRD', 0, 0],
    ]);
  });

  it('[F02] latest changes hold nothing from before the link', () => {
    const register = createTestRegister();
    register.loadSample();
    register.scan(SKU.bread);
    register.setQuantity(SKU.coffee, 1);
    register.source.link(register.scope());
    const query = createQueryFacade({ catalog: register.catalog, source: register.source });

    expect(facts(query.view()).changes).toEqual([]);

    register.scan(SKU.tea);
    expect(facts(query.view()).changes.map((change) => change.after.item.sku)).toEqual(['TEA']);
  });

  it('[F02] latest changes hold nothing from an earlier generation', () => {
    const { register, query } = linkedSample();
    register.scan(SKU.bread);
    register.setQuantity(SKU.coffee, 1);
    expect(facts(query.view()).changes).toHaveLength(2);

    register.source.link(register.reset());
    expect(facts(query.view()).changes).toEqual([]);

    register.scan(SKU.rice);
    const change = only(facts(query.view()).changes);
    expect(change.before).toBeNull();
    expect(change.after.item.sku).toBe(SKU.rice);
  });

  it('[F02] a sample loaded after the link counts as one addition per line', () => {
    const register = createTestRegister();
    register.source.link(register.scope());
    const query = createQueryFacade({ catalog: register.catalog, source: register.source });

    register.loadSample();

    const view = facts(query.view());
    expect(
      view.changes.map((change) => [
        change.revision,
        change.cause,
        change.before,
        change.after.item.sku,
        change.after.quantity,
      ]),
    ).toEqual([
      [1, 'scan', null, 'RIC', 1],
      [1, 'scan', null, 'BRD', 1],
      [1, 'scan', null, 'TEA', 1],
    ]);
  });

  it('[F02] a gap made whole lists the net change of each line the view missed', () => {
    const { register, query } = linkedSample();
    register.source.holdEvents();
    register.setQuantity(SKU.coffee, 1);
    register.applyOffer(SKU.rice);
    register.source.deliver(register.scan(SKU.tea));

    const view = facts(query.view());
    const revision = register.basket().revision;
    expect(
      view.changes.map((change) => [
        change.revision,
        change.cause,
        change.before?.quantity ?? null,
        change.after.item.sku,
        change.after.quantity,
        change.after.discountPaise,
      ]),
    ).toEqual([
      [revision, 'setQuantity', 2, 'COF-I', 1, 0],
      [revision, 'riceOffer', 1, 'RIC', 1, 4000],
      [revision, 'setQuantity', 1, 'TEA', 2, 0],
    ]);
  });
});

describe('query facade: notices and closing', () => {
  it('[T13] a notice raised while listeners run is delivered after the current one', () => {
    const { register, query } = linkedSample();
    const first: string[] = [];
    const second: string[] = [];
    query.onNotice((notice) => {
      first.push(label(notice));
      if (notice.kind === 'availability' && !notice.view.available) {
        register.source.snapshotsFrom('register');
        query.view();
      }
    });
    query.onNotice((notice) => {
      second.push(label(notice));
    });
    register.source.snapshotsFrom('none');
    register.source.holdEvents();
    register.scan(SKU.tea);

    register.source.deliver(register.scan(SKU.bread));

    expect(first).toEqual(['gap', 'available']);
    expect(second).toEqual(['gap', 'available']);
    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL + TEA + BREAD);
  });

  it('[T13] a listener that throws does not stop the others, and the source hears it', () => {
    const { register, query } = linkedSample();
    query.onNotice(() => {
      throw new Error('a listener failed');
    });
    const notices = listen(query);

    expect(() => register.scan(SKU.tea)).toThrow('a listener failed');
    expect(notices.map(label)).toEqual(['applied lineChanged']);
    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL + TEA);

    expect(() => register.health('stale')).toThrow('a listener failed');
    expect(notices.map(label)).toEqual([
      'applied lineChanged',
      'applied sourceHealthChanged',
      'stale',
    ]);
  });

  it('[T13] view() never throws, even when a listener fails on the snapshot it caused', () => {
    const { register, query } = linkedSample();
    register.source.snapshotsFrom('none');
    register.source.holdEvents();
    register.scan(SKU.tea);
    register.source.deliver(register.scan(SKU.bread));
    query.onNotice(() => {
      throw new Error('a listener failed');
    });
    const notices = listen(query);
    register.source.snapshotsFrom('register');

    let view: BasketView = GAP;
    expect(() => {
      view = query.view();
    }).not.toThrow();
    expect(facts(view).totalPaise).toBe(SAMPLE_TOTAL + TEA + BREAD);
    expect(notices).toEqual([{ kind: 'availability', view }]);
  });

  it('[T13] view() never throws when the snapshot cannot be read', () => {
    const register = createTestRegister();
    register.loadSample();
    register.source.link(register.scope());
    let failing = false;
    const source: CallBasketSource = {
      scope: () => register.source.scope(),
      onScope: (listener) => register.source.onScope(listener),
      snapshot: (scope) => {
        if (failing) throw new Error('the store failed');
        return register.source.snapshot(scope);
      },
      events: (scope, listener) => register.source.events(scope, listener),
    };
    const query = createQueryFacade({ catalog: register.catalog, source });
    register.source.holdEvents();
    register.scan(SKU.tea);
    failing = true;
    expect(() => {
      register.source.deliver(register.scan(SKU.bread));
    }).toThrow('the store failed');

    expect(query.view()).toEqual(GAP);
    failing = false;
    expect(facts(query.view()).totalPaise).toBe(SAMPLE_TOTAL + TEA + BREAD);
  });

  it('[T13] a snapshot that cannot be read at the link leaves a gap until a read heals it', () => {
    const register = createTestRegister();
    register.loadSample();
    let failing = true;
    const source: CallBasketSource = {
      scope: () => register.source.scope(),
      onScope: (listener) => register.source.onScope(listener),
      snapshot: (scope) => {
        if (failing) throw new Error('the store failed');
        return register.source.snapshot(scope);
      },
      events: (scope, listener) => register.source.events(scope, listener),
    };

    register.source.link(register.scope());
    const atCreation = createQueryFacade({ catalog: register.catalog, source });
    expect(atCreation.view()).toEqual(GAP);
    failing = false;
    expect(facts(atCreation.view()).totalPaise).toBe(SAMPLE_TOTAL);
    atCreation.close();

    failing = true;
    register.source.link(null);
    const later = createQueryFacade({ catalog: register.catalog, source });
    const notices = listen(later);
    expect(() => {
      register.source.link(register.scope());
    }).toThrow('the store failed');
    expect(later.view()).toEqual(GAP);
    expect(notices).toEqual([{ kind: 'availability', view: GAP }]);
    failing = false;
    const view = facts(later.view());
    expect(view.totalPaise).toBe(SAMPLE_TOTAL);
    expect(notices).toEqual([
      { kind: 'availability', view: GAP },
      { kind: 'availability', view },
    ]);
  });

  it('[T13] a source that cannot deliver the events leaves the call following nothing', () => {
    const register = createTestRegister();
    register.loadSample();
    register.source.link(register.scope());
    const source: CallBasketSource = {
      scope: () => register.source.scope(),
      onScope: (listener) => register.source.onScope(listener),
      snapshot: (scope) => register.source.snapshot(scope),
      events: () => {
        throw new Error('the bus failed');
      },
    };

    const query = createQueryFacade({ catalog: register.catalog, source });

    expect(query.view()).toEqual(NOT_LINKED);
    expect(register.source.snapshotReads()).toBe(0);
  });

  it('[T13] an unsubscribed listener hears nothing more', () => {
    const { register, query } = linkedSample();
    const heard: BasketNotice[] = [];
    const stop = query.onNotice((notice) => {
      heard.push(notice);
    });

    register.scan(SKU.tea);
    stop();
    stop();
    register.scan(SKU.tea);

    expect(heard.map(label)).toEqual(['applied lineChanged']);
  });

  it('[T13] close ends every subscription, says notLinked, and may be called again', () => {
    const { register, query } = linkedSample();
    const notices = listen(query);

    query.close();

    expect(query.view()).toEqual(NOT_LINKED);
    expect(register.source.eventListeners()).toBe(0);
    expect(register.source.scopeListeners()).toBe(0);
    const reads = register.source.snapshotReads();
    register.scan(SKU.tea);
    register.source.link(null);
    register.source.link(register.scope());
    expect(notices).toEqual([]);
    expect(query.view()).toEqual(NOT_LINKED);
    expect(register.source.snapshotReads()).toBe(reads);
    expect(() => {
      query.close();
    }).not.toThrow();
    const late: BasketNotice[] = [];
    query.onNotice((notice) => {
      late.push(notice);
    })();
    expect(late).toEqual([]);
  });
});
