import { BasketIdSchema, LineIdSchema, type BasketState } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { STANDARD_VARIANT } from '../catalog/index.js';
import type { IdSource } from '../kernel/index.js';
import {
  activeLineFor,
  applyLineOffer,
  createBasket,
  findLine,
  isEditable,
  loadSample,
  scanItem,
  setLineQuantity,
} from './index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  LANE,
  RICE,
  TEA,
  applied,
  expectRefusal,
  expectValidChange,
  line,
  lineById,
  scene,
  seededIds,
} from './test-support.js';

describe('a new basket', () => {
  it('[T03] an empty basket has no lines and a total of 0, at revision 0, scanning and live', () => {
    const basket = scene().empty();
    expect(basket.lines).toEqual([]);
    expect(basket.totalPaise).toBe(0);
    expect(basket.revision).toBe(0);
    expect(basket.state).toBe('SCANNING');
    expect(basket.sourceHealth).toBe('live');
  });

  it('[F02] each basket starts with one basketStarted event at revision 0 naming its mode and lane', () => {
    const staffedId = BasketIdSchema.parse('basket-staffed');
    const staffed = createBasket({ id: staffedId, generation: 4, mode: 'staffed', lane: LANE });
    expectValidChange(staffed, null);
    expect(staffed.basket).toMatchObject({ id: staffedId, generation: 4, lane: LANE });
    expect(staffed.events).toEqual([
      {
        basketId: staffedId,
        generation: 4,
        revision: 0,
        kind: 'basketStarted',
        payload: { mode: 'staffed', lane: LANE },
      },
    ]);

    const soloId = BasketIdSchema.parse('basket-solo');
    const solo = createBasket({ id: soloId, generation: 0, mode: 'solo', lane: null });
    expectValidChange(solo, null);
    expect(solo.basket).toMatchObject({ id: soloId, mode: 'solo', lane: null });
    expect(solo.events).toEqual([
      {
        basketId: soloId,
        generation: 0,
        revision: 0,
        kind: 'basketStarted',
        payload: { mode: 'solo', lane: null },
      },
    ]);
  });

  it('[F02] an init the basket record would reject throws instead of returning a basket', () => {
    const id = BasketIdSchema.parse('basket-mixed');
    expect(() => createBasket({ id, generation: 1, mode: 'solo', lane: LANE })).toThrow(
      /basket record/,
    );
    expect(() => createBasket({ id, generation: 1, mode: 'staffed', lane: null })).toThrow(
      /basket record/,
    );
    expect(() => createBasket({ id, generation: -1, mode: 'staffed', lane: LANE })).toThrow(
      /basket record/,
    );
  });
});

describe('scans', () => {
  it('[T03] scans of one item aggregate on one active line with the same ID, its version rising each time', () => {
    const s = scene();
    const once = s.scan(s.empty(), COFFEE).basket;
    const twice = s.scan(once, COFFEE).basket;

    expect(twice.lines).toHaveLength(1);
    const first = line(once, COFFEE);
    const second = line(twice, COFFEE);
    expect(second.lineId).toBe(first.lineId);
    expect([first.quantity, second.quantity]).toEqual([1, 2]);
    expect([first.version, second.version]).toEqual([1, 2]);
    expect(second.extendedNetPaise).toBe(48000);
    expect(twice.totalPaise).toBe(48000);
  });

  it('[T03] a new line takes the next ID from the source, version 1, quantity 1 and no discount', () => {
    const s = scene({ seed: 21 });
    const twin = seededIds(21);

    const withRice = s.scan(s.empty(), RICE).basket;
    expect(withRice.lines).toEqual([
      {
        lineId: twin.lineId(),
        sku: RICE,
        variant: STANDARD_VARIANT,
        version: 1,
        size: '5 kg',
        quantity: 1,
        unitPricePaise: 40000,
        discountPaise: 0,
        extendedNetPaise: 40000,
      },
    ]);

    const withBread = s.scan(withRice, BREAD).basket;
    expect(line(withBread, BREAD).lineId).toBe(twin.lineId());
    expect(withBread.totalPaise).toBe(50000);
  });

  it('[T03] a scan on the sample basket adds to the sample line of that item', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const after = s.scan(sample, COFFEE).basket;

    expect(after.lines).toHaveLength(4);
    expect(line(after, COFFEE)).toEqual({
      ...coffee,
      version: coffee.version + 1,
      quantity: 3,
      extendedNetPaise: 72000,
    });
    expect(after.totalPaise).toBe(138000);
  });

  it('[T03] filter coffee scanned on the sample basket is a separate line and instant coffee is unchanged', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const after = s.scan(sample, FILTER_COFFEE).basket;

    expect(after.lines).toHaveLength(5);
    expect(line(after, COFFEE)).toEqual(coffee);
    expect(line(after, FILTER_COFFEE)).toMatchObject({
      variant: STANDARD_VARIANT,
      size: '200 g',
      version: 1,
      quantity: 1,
      unitPricePaise: 26000,
      discountPaise: 0,
      extendedNetPaise: 26000,
    });
    expect(line(after, FILTER_COFFEE).lineId).not.toBe(coffee.lineId);
    expect(after.totalPaise).toBe(140000);
  });
});

describe('removal', () => {
  it('[T03] quantity 0 leaves a tombstone in place with its ID, no discount and a net of 0', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const removed = s.setQuantity(sample, COFFEE, 0).basket;

    expect(removed.lines).toHaveLength(4);
    expect(removed.lines[0]).toEqual({
      ...coffee,
      version: coffee.version + 1,
      quantity: 0,
      discountPaise: 0,
      extendedNetPaise: 0,
    });
    expect(activeLineFor(removed, COFFEE)).toBeNull();
    expect(lineById(removed, coffee.lineId).quantity).toBe(0);
    expect(removed.totalPaise).toBe(66000);
  });

  it('[T03] a removed line is never edited again: a quantity or the offer is lineRemoved', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const removed = s.setQuantity(sample, RICE, 0).basket;
    const tombstone = lineById(removed, rice.lineId);

    for (const absoluteQuantity of [0, 1, 5]) {
      expectRefusal(
        removed,
        (basket) =>
          setLineQuantity(
            basket,
            {
              lineId: tombstone.lineId,
              expectedLineVersion: tombstone.version,
              absoluteQuantity,
            },
            s.command(),
          ),
        'lineRemoved',
      );
    }
    expectRefusal(
      removed,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: tombstone.lineId, expectedLineVersion: tombstone.version },
          s.command(),
        ),
      'lineRemoved',
    );
  });

  it('[T03] scanning a removed item again creates a new line with a new ID and no discount; the tombstone stays', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const removed = s.setQuantity(s.offer(sample, RICE).basket, RICE, 0).basket;
    const readded = s.scan(removed, RICE).basket;
    const fresh = line(readded, RICE);

    expect(fresh.lineId).not.toBe(rice.lineId);
    expect(fresh).toMatchObject({
      version: 1,
      quantity: 1,
      discountPaise: 0,
      extendedNetPaise: 40000,
    });
    expect(lineById(readded, rice.lineId)).toMatchObject({
      quantity: 0,
      discountPaise: 0,
      extendedNetPaise: 0,
    });
    expect(readded.lines.map((entry) => entry.lineId)).toEqual([
      ...removed.lines.map((entry) => entry.lineId),
      fresh.lineId,
    ]);
    expect(readded.totalPaise).toBe(114000);
  });
});

describe('the rice offer', () => {
  it('[T03] the offer puts a 4000 paise discount on the rice line', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const discounted = s.offer(sample, RICE).basket;

    expect(line(discounted, RICE)).toEqual({
      ...rice,
      version: rice.version + 1,
      discountPaise: 4000,
      extendedNetPaise: 36000,
    });
    expect(discounted.totalPaise).toBe(110000);
  });

  it('[T03] applying the offer twice leaves one discount of 4000 paise, never 8000', () => {
    const s = scene();
    const sample = s.sample();
    const before = line(sample, RICE);
    const discounted = s.offer(sample, RICE).basket;
    const rice = line(discounted, RICE);

    expectRefusal(
      discounted,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: rice.lineId, expectedLineVersion: rice.version },
          s.command(),
        ),
      'offerNotApplicable',
    );
    expectRefusal(
      discounted,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: before.lineId, expectedLineVersion: before.version },
          s.command(),
        ),
      'lineChanged',
    );
    expect(line(discounted, RICE).discountPaise).toBe(4000);
    expect(discounted.totalPaise).toBe(110000);
  });

  it('[T03] at quantity 3 the discount is still 4000 and the line nets 116000, in either order', () => {
    const s = scene();
    const sample = s.sample();
    const quantityFirst = s.offer(s.setQuantity(sample, RICE, 3).basket, RICE).basket;
    const offerFirst = s.setQuantity(s.offer(sample, RICE).basket, RICE, 3).basket;

    for (const basket of [quantityFirst, offerFirst]) {
      expect(line(basket, RICE)).toMatchObject({
        quantity: 3,
        discountPaise: 4000,
        extendedNetPaise: 116000,
      });
      expect(basket.totalPaise).toBe(190000);
    }
  });

  it('[T03] the offer stays with the line through quantity changes and scans', () => {
    const s = scene();
    let basket = s.offer(s.sample(), RICE).basket;
    for (const quantity of [2, 5, 1]) {
      basket = s.setQuantity(basket, RICE, quantity).basket;
      expect(line(basket, RICE)).toMatchObject({
        quantity,
        discountPaise: 4000,
        extendedNetPaise: quantity * 40000 - 4000,
      });
    }
    basket = s.scan(basket, RICE).basket;
    expect(line(basket, RICE)).toMatchObject({
      quantity: 2,
      discountPaise: 4000,
      extendedNetPaise: 76000,
    });
  });

  it('[T03] the offer is not applied to a rice line with quantity 0', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const removed = s.setQuantity(sample, RICE, 0).basket;
    const tombstone = lineById(removed, rice.lineId);

    expectRefusal(
      removed,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: tombstone.lineId, expectedLineVersion: tombstone.version },
          s.command(),
        ),
      'lineRemoved',
    );
    expect(tombstone.discountPaise).toBe(0);
  });

  it('[T03] removing the line removes its discount and the total falls by its net of 36000', () => {
    const s = scene();
    const discounted = s.offer(s.sample(), RICE).basket;
    const rice = line(discounted, RICE);
    const removed = s.setQuantity(discounted, RICE, 0).basket;

    expect(lineById(removed, rice.lineId)).toMatchObject({
      quantity: 0,
      discountPaise: 0,
      extendedNetPaise: 0,
    });
    expect(discounted.totalPaise - removed.totalPaise).toBe(36000);
    expect(removed.totalPaise).toBe(74000);
  });

  it('[T03] a re-added rice line has a new ID, starts without the discount and may receive it once', () => {
    const s = scene();
    const discounted = s.offer(s.sample(), RICE).basket;
    const first = line(discounted, RICE);
    const readded = s.scan(s.setQuantity(discounted, RICE, 0).basket, RICE).basket;
    const fresh = line(readded, RICE);

    expect(fresh.lineId).not.toBe(first.lineId);
    expect(fresh.discountPaise).toBe(0);

    const again = s.offer(readded, RICE).basket;
    const current = line(again, RICE);
    expect(current).toMatchObject({
      lineId: fresh.lineId,
      discountPaise: 4000,
      extendedNetPaise: 36000,
    });
    expectRefusal(
      again,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: current.lineId, expectedLineVersion: current.version },
          s.command(),
        ),
      'offerNotApplicable',
    );
    expect(again.totalPaise).toBe(110000);
  });

  it('[T03] an item without an offer is offerNotApplicable', () => {
    const s = scene();
    const basket = s.scan(s.sample(), FILTER_COFFEE).basket;
    for (const sku of [COFFEE, BREAD, TEA, FILTER_COFFEE]) {
      const target = line(basket, sku);
      expectRefusal(
        basket,
        (current) =>
          applyLineOffer(
            current,
            s.catalog,
            { lineId: target.lineId, expectedLineVersion: target.version },
            s.command(),
          ),
        'offerNotApplicable',
      );
    }
  });
});

describe('lookups', () => {
  it('[F02] findLine returns a line by ID, removed or not, and null for an unknown ID', () => {
    const s = scene();
    const sample = s.sample();
    const bread = line(sample, BREAD);
    const removed = s.setQuantity(sample, BREAD, 0).basket;

    expect(findLine(sample, bread.lineId)).toBe(bread);
    expect(findLine(removed, bread.lineId)).toMatchObject({ lineId: bread.lineId, quantity: 0 });
    expect(findLine(removed, LineIdSchema.parse('line-unknown'))).toBeNull();
  });

  it('[F02] activeLineFor finds only a line with positive quantity, for the standard variant unless told otherwise', () => {
    const s = scene();
    const sample = s.sample();
    const tea = line(sample, TEA);
    const removed = s.setQuantity(sample, TEA, 0).basket;

    expect(activeLineFor(sample, TEA)).toBe(tea);
    expect(activeLineFor(sample, TEA, STANDARD_VARIANT)).toBe(tea);
    expect(activeLineFor(sample, TEA, 'large')).toBeNull();
    expect(activeLineFor(sample, FILTER_COFFEE)).toBeNull();
    expect(activeLineFor(sample, 'XYZ')).toBeNull();
    expect(activeLineFor(removed, TEA)).toBeNull();
  });

  it('[F02] isEditable is true for SCANNING and READY only', () => {
    const states: BasketState[] = ['SCANNING', 'READY', 'CLOSED'];
    expect(states.map((state) => isEditable(state))).toEqual([true, true, false]);
  });
});

describe('identifier sources', () => {
  it('[F02] a source that repeats a line ID throws instead of returning two lines with one ID', () => {
    const s = scene();
    const repeated = LineIdSchema.parse('line-repeated');
    const repeating: IdSource = { ...seededIds(5), lineId: () => repeated };

    const empty = s.empty();
    const withCoffee = applied(
      scanItem(empty, s.catalog, COFFEE, s.command(), repeating),
      empty,
    ).basket;
    const before: unknown = JSON.parse(JSON.stringify(withCoffee));

    expect(() => scanItem(withCoffee, s.catalog, BREAD, s.command(), repeating)).toThrow(
      /line IDs must be unique/,
    );
    expect(withCoffee).toEqual(before);
    expect(() => loadSample(s.empty(), s.catalog, s.command(), repeating)).toThrow(
      /line IDs must be unique/,
    );
  });
});
