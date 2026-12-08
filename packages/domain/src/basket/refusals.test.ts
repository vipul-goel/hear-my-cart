import { LineIdSchema, type Basket, type Line } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import type { Catalog } from '../catalog/index.js';
import type { Paise } from '../money/index.js';
import {
  applyLineOffer,
  closeBasket,
  loadSample,
  markReady,
  scanItem,
  setLineQuantity,
  type CloseReason,
} from './index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  catalogFrom,
  expectRefusal,
  line,
  lineById,
  scene,
  type Scene,
} from './test-support.js';

/** Sets a line's quantity, naming the version given. */
function setTo(s: Scene, basket: Basket, target: Line, absoluteQuantity: number, version?: number) {
  return setLineQuantity(
    basket,
    {
      lineId: target.lineId,
      expectedLineVersion: version ?? target.version,
      absoluteQuantity,
    },
    s.command(),
  );
}

/** Applies the offer to a line, naming the version given. */
function offerOn(s: Scene, basket: Basket, target: Line, version?: number) {
  return applyLineOffer(
    basket,
    s.catalog,
    { lineId: target.lineId, expectedLineVersion: version ?? target.version },
    s.command(),
  );
}

/** The demo fixture with one catalog item's unit price changed. */
function pricedAt(sku: string, unitPricePaise: number): unknown {
  return {
    ...basketFixture,
    catalog: basketFixture.catalog.map((entry) =>
      entry.sku === sku ? { ...entry, unitPricePaise } : entry,
    ),
  };
}

const CLOSE_REASONS: CloseReason[] = ['checkoutCompleted', 'laneCancelled', 'laneReset'];

describe('refusals leave lines, revision, total and state exactly as they were', () => {
  it('[T03] a quantity of -1, 100, 1.5, NaN, an infinity or a non-number is quantityOutOfRange', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const ready = s.ready(sample).basket;
    const readyCoffee = line(ready, COFFEE);

    for (const quantity of [
      -1,
      100,
      1.5,
      -0.5,
      99.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '2' as unknown as number,
    ]) {
      expectRefusal(sample, (basket) => setTo(s, basket, coffee, quantity), 'quantityOutOfRange');
      expectRefusal(
        ready,
        (basket) => setTo(s, basket, readyCoffee, quantity),
        'quantityOutOfRange',
      );
    }
  });

  it('[T03] an unknown SKU is unknownItem', () => {
    const s = scene();
    for (const basket of [s.empty(), s.sample(), s.ready(s.sample()).basket]) {
      for (const sku of ['XYZ', '', 'cof-i', 'COF-I ']) {
        expectRefusal(
          basket,
          (current) => scanItem(current, s.catalog, sku, s.command(), s.ids),
          'unknownItem',
        );
      }
    }
  });

  it('[T03] a scan that would take a line past 99 is quantityOutOfRange', () => {
    const s = scene();
    const full = s.setQuantity(s.sample(), COFFEE, 99).basket;
    expectRefusal(
      full,
      (basket) => scanItem(basket, s.catalog, COFFEE, s.command(), s.ids),
      'quantityOutOfRange',
    );
    expect(line(full, COFFEE).quantity).toBe(99);
  });

  it('[T03] setting the quantity a line already has is noChange', () => {
    const s = scene();
    const sample = s.sample();
    const ready = s.ready(sample).basket;
    expectRefusal(sample, (basket) => setTo(s, basket, line(sample, COFFEE), 2), 'noChange');
    expectRefusal(sample, (basket) => setTo(s, basket, line(sample, RICE), 1), 'noChange');
    expectRefusal(ready, (basket) => setTo(s, basket, line(ready, COFFEE), 2), 'noChange');
  });

  it('[F02] a stale expected version is lineChanged, for a quantity and for the offer', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const rice = line(sample, RICE);
    const scanned = s.scan(sample, COFFEE).basket;
    const discounted = s.offer(sample, RICE).basket;

    expectRefusal(scanned, (basket) => setTo(s, basket, coffee, 1), 'lineChanged');
    expectRefusal(
      scanned,
      (basket) => setTo(s, basket, coffee, 1, coffee.version + 2),
      'lineChanged',
    );
    expectRefusal(discounted, (basket) => offerOn(s, basket, rice), 'lineChanged');
    expectRefusal(discounted, (basket) => setTo(s, basket, rice, 0), 'lineChanged');
    expectRefusal(sample, (basket) => offerOn(s, basket, rice, 0), 'lineChanged');
  });

  it('[F02] a line ID the basket does not have is lineNotFound', () => {
    const s = scene();
    const sample = s.sample();
    const stranger = { ...line(sample, COFFEE), lineId: LineIdSchema.parse('line-stranger') };
    const fromOtherBasket = line(s.sample(), COFFEE);

    expectRefusal(sample, (basket) => setTo(s, basket, stranger, 1), 'lineNotFound');
    expectRefusal(sample, (basket) => offerOn(s, basket, stranger), 'lineNotFound');
    expectRefusal(sample, (basket) => setTo(s, basket, fromOtherBasket, 1), 'lineNotFound');
  });

  it('[F02] every edit of a CLOSED basket is basketClosed', () => {
    const s = scene();
    const open = s.sample();
    const closedBaskets = [
      s.close(open, 'laneReset').basket,
      s.close(open, 'laneCancelled').basket,
      s.close(s.ready(open).basket, 'checkoutCompleted').basket,
    ];
    const coffee = line(open, COFFEE);
    const rice = line(open, RICE);

    for (const closed of closedBaskets) {
      expect(closed.state).toBe('CLOSED');
      expectRefusal(
        closed,
        (basket) => scanItem(basket, s.catalog, COFFEE, s.command(), s.ids),
        'basketClosed',
      );
      expectRefusal(closed, (basket) => setTo(s, basket, coffee, 1), 'basketClosed');
      expectRefusal(closed, (basket) => offerOn(s, basket, rice), 'basketClosed');
      expectRefusal(
        closed,
        (basket) => loadSample(basket, s.catalog, s.command(), s.ids),
        'basketClosed',
      );
      expectRefusal(closed, (basket) => markReady(basket), 'basketClosed');
      for (const reason of CLOSE_REASONS) {
        expectRefusal(closed, (basket) => closeBasket(basket, reason), 'basketClosed');
      }
    }
  });

  it('[F02] a sample load after revision 0 is notAtRevisionZero', () => {
    const s = scene();
    const afterOneScan = s.scan(s.empty(), BREAD).basket;
    const afterReady = s.ready(s.empty()).basket;
    for (const basket of [s.sample(), afterOneScan, afterReady]) {
      expect(basket.revision).toBeGreaterThan(0);
      expectRefusal(
        basket,
        (current) => loadSample(current, s.catalog, s.command(), s.ids),
        'notAtRevisionZero',
      );
    }
  });

  it('[F02] a sample load from a catalog with no sample lines is emptySample', () => {
    const s = scene();
    const noSample = catalogFrom({ ...basketFixture, sampleLines: [] });
    const fresh = s.empty();
    expectRefusal(
      fresh,
      (basket) => loadSample(basket, noSample, s.command(), s.ids),
      'emptySample',
    );
    expect(loadSample(fresh, s.catalog, s.command(), s.ids).ok).toBe(true);
  });

  it('[T03] an amount outside the safe range is amountUnsafe', () => {
    const pricey = catalogFrom(pricedAt(COFFEE, Number.MAX_SAFE_INTEGER));
    const s = scene({ catalog: pricey });
    const fresh = s.empty();

    // Two packets of coffee at the largest safe price: the line amount is unsafe.
    expectRefusal(
      fresh,
      (basket) => loadSample(basket, pricey, s.command(), s.ids),
      'amountUnsafe',
    );

    const oneCoffee = s.scan(fresh, COFFEE).basket;
    expect(oneCoffee.totalPaise).toBe(Number.MAX_SAFE_INTEGER);
    const coffee = line(oneCoffee, COFFEE);
    expectRefusal(
      oneCoffee,
      (basket) => scanItem(basket, pricey, COFFEE, s.command(), s.ids),
      'amountUnsafe',
    );
    expectRefusal(oneCoffee, (basket) => setTo(s, basket, coffee, 2), 'amountUnsafe');
    // One more loaf of bread: each line is safe but the total is not.
    expectRefusal(
      oneCoffee,
      (basket) => scanItem(basket, pricey, BREAD, s.command(), s.ids),
      'amountUnsafe',
    );
  });

  it('[T03] a negative or fractional price from any catalog is refused, never coerced', () => {
    const real = catalogFrom(basketFixture);
    for (const unitPricePaise of [-24000, 240.5, Number.NaN]) {
      const broken: Catalog = {
        ...real,
        item: (sku, variant) => {
          const found = real.item(sku, variant);
          return found === null ? null : { ...found, unitPricePaise: unitPricePaise as Paise };
        },
      };
      const s = scene({ catalog: broken });
      expectRefusal(
        s.empty(),
        (basket) => scanItem(basket, broken, COFFEE, s.command(), s.ids),
        'amountUnsafe',
      );
      expectRefusal(
        s.empty(),
        (basket) => loadSample(basket, broken, s.command(), s.ids),
        'amountUnsafe',
      );
    }
  });

  it('[F02] guards apply in order: basket closed, line exists, version, removed, then the rule', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bread = line(sample, BREAD);
    const removed = s.setQuantity(sample, BREAD, 0).basket;
    const tombstone = lineById(removed, bread.lineId);
    const closed = s.close(removed, 'laneReset').basket;
    const stranger = { ...coffee, lineId: LineIdSchema.parse('line-stranger') };

    // Closed before anything else, even an unknown line, an unknown item or a revision past 0.
    expectRefusal(closed, (basket) => setTo(s, basket, stranger, 100, 9), 'basketClosed');
    expectRefusal(closed, (basket) => offerOn(s, basket, stranger, 9), 'basketClosed');
    expectRefusal(
      closed,
      (basket) => scanItem(basket, s.catalog, 'XYZ', s.command(), s.ids),
      'basketClosed',
    );
    expectRefusal(
      closed,
      (basket) =>
        loadSample(basket, catalogFrom({ ...basketFixture, sampleLines: [] }), s.command(), s.ids),
      'basketClosed',
    );
    // A missing line before a stale version or a bad quantity.
    expectRefusal(removed, (basket) => setTo(s, basket, stranger, 100, 9), 'lineNotFound');
    // A stale version before the removed line or the quantity.
    expectRefusal(
      removed,
      (basket) => setTo(s, basket, tombstone, 100, bread.version),
      'lineChanged',
    );
    // A removed line before the quantity rule or the offer rule.
    expectRefusal(removed, (basket) => setTo(s, basket, tombstone, 100), 'lineRemoved');
    expectRefusal(removed, (basket) => setTo(s, basket, tombstone, 0), 'lineRemoved');
    expectRefusal(removed, (basket) => offerOn(s, basket, tombstone), 'lineRemoved');
    // Then the rule of the operation.
    expectRefusal(removed, (basket) => setTo(s, basket, coffee, 100), 'quantityOutOfRange');
    expectRefusal(removed, (basket) => offerOn(s, basket, coffee), 'offerNotApplicable');
    // A revision past 0 before an empty sample.
    expectRefusal(
      removed,
      (basket) =>
        loadSample(basket, catalogFrom({ ...basketFixture, sampleLines: [] }), s.command(), s.ids),
      'notAtRevisionZero',
    );
  });
});
