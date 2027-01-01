/**
 * The addition of an item of the store that has no active line: the one basket write that creates a
 * line with a quantity of its own. It is refused while the item has an active line, so it can never
 * add to a line or make a second one.
 */
import { type Basket, type CommandId, type LineId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import { STANDARD_VARIANT } from '../catalog/index.js';
import type { IdSource } from '../kernel/index.js';
import {
  BASKET_REFUSALS,
  activeLineFor,
  addItem,
  scanItem,
  type BasketChange,
  type BasketRefusal,
} from './index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  RICE,
  TEA,
  applied,
  catalogFrom,
  expectRefusal,
  line,
  lineById,
  scene,
  type Scene,
} from './test-support.js';

/** An identifier source that counts the line IDs taken from it. */
function counting(ids: IdSource): { readonly ids: IdSource; readonly taken: () => number } {
  let taken = 0;
  return {
    ids: {
      ...ids,
      lineId: (): LineId => {
        taken += 1;
        return ids.lineId();
      },
    },
    taken: () => taken,
  };
}

/** Adds `quantity` of the item's standard variant; the result is not checked. */
function add(
  s: Scene,
  basket: Basket,
  sku: string,
  quantity: number,
  commandId: CommandId = s.command(),
  ids: IdSource = s.ids,
) {
  return addItem(basket, s.catalog, { sku, variant: STANDARD_VARIANT, quantity }, commandId, ids);
}

/** An addition that must apply, checked against the contracts like every other change. */
function added(s: Scene, basket: Basket, sku: string, quantity: number): BasketChange {
  return applied(add(s, basket, sku, quantity), basket);
}

/** The sample basket with the item's line removed. */
function without(s: Scene, basket: Basket, sku: string): Basket {
  return s.setQuantity(basket, sku, 0).basket;
}

describe('adding an item that has no active line', () => {
  it('[F07] creates one new line with the next ID of the source, version 1, the quantity asked for, the catalogue price and size, and no discount', () => {
    const s = scene();
    const sample = s.sample();
    const twin = scene();
    twin.sample();
    const nextId = twin.ids.lineId();

    const change = added(s, sample, FILTER_COFFEE, 2);
    const { basket } = change;
    expect(basket.lines).toHaveLength(sample.lines.length + 1);
    expect(basket.lines.slice(0, sample.lines.length)).toEqual(sample.lines);
    expect(basket.lines.at(-1)).toEqual({
      lineId: nextId,
      sku: FILTER_COFFEE,
      variant: STANDARD_VARIANT,
      version: 1,
      size: '200 g',
      quantity: 2,
      unitPricePaise: 26_000,
      discountPaise: 0,
      extendedNetPaise: 52_000,
    });
    expect(basket.totalPaise).toBe(sample.totalPaise + 52_000);
    expect(basket.revision).toBe(sample.revision + 1);
    expect(basket.state).toBe('SCANNING');
  });

  it('[F07] publishes one lineChanged event with the cause addItem, no line before it, the new total and the command ID', () => {
    const s = scene();
    const sample = s.sample();
    const commandId = s.command();
    const change = applied(add(s, sample, FILTER_COFFEE, 3, commandId), sample);
    expect(change.events).toHaveLength(1);
    const [event] = change.events;
    expect(event).toMatchObject({
      kind: 'lineChanged',
      basketId: sample.id,
      generation: sample.generation,
      revision: sample.revision + 1,
      payload: {
        cause: 'addItem',
        before: null,
        after: line(change.basket, FILTER_COFFEE),
        totalPaise: sample.totalPaise + 78_000,
        commandId,
      },
    });
  });

  it('[F07] takes the price and the size from the catalog it is given, and the quantity as an absolute number from 1 to 99', () => {
    const s = scene();
    for (const entry of basketFixture.catalog) {
      for (const quantity of [1, 2, 50, 99]) {
        const fresh = s.empty();
        const created = line(added(s, fresh, entry.sku, quantity).basket, entry.sku);
        expect(created).toMatchObject({
          version: 1,
          quantity,
          size: entry.size,
          unitPricePaise: entry.unitPricePaise,
          discountPaise: 0,
          extendedNetPaise: entry.unitPricePaise * quantity,
        });
      }
    }

    const repriced = catalogFrom({
      ...basketFixture,
      catalog: basketFixture.catalog.map((entry) =>
        entry.sku === FILTER_COFFEE ? { ...entry, unitPricePaise: 31_500 } : entry,
      ),
    });
    const other = scene({ catalog: repriced });
    const created = line(added(other, other.sample(), FILTER_COFFEE, 2).basket, FILTER_COFFEE);
    expect(created.unitPricePaise).toBe(31_500);
    expect(created.extendedNetPaise).toBe(63_000);
  });

  it('[F07] an added rice line starts without the offer', () => {
    const s = scene();
    const fresh = s.empty();
    const rice = line(added(s, fresh, RICE, 1).basket, RICE);
    expect(rice.discountPaise).toBe(0);
    expect(rice.extendedNetPaise).toBe(40_000);
  });

  it('[F07] returns a READY basket to SCANNING, as every other edit of a line does', () => {
    const s = scene();
    const ready = s.ready(s.sample()).basket;
    expect(ready.state).toBe('READY');
    const scanned = s.scan(ready, BREAD);
    const change = added(s, ready, FILTER_COFFEE, 1);
    expect(change.basket.state).toBe('SCANNING');
    expect(change.basket.state).toBe(scanned.basket.state);
    // The state change is published first, then the line, exactly as for a scan.
    expect(change.events.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
    expect(change.events.map((event) => event.kind)).toEqual(
      scanned.events.map((event) => event.kind),
    );
    expect(change.events.map((event) => event.revision)).toEqual([
      ready.revision + 1,
      ready.revision + 2,
    ]);
  });

  it('[F07] later scans of the item add to the line the addition created', () => {
    const s = scene();
    const basket = added(s, s.sample(), FILTER_COFFEE, 2).basket;
    const created = line(basket, FILTER_COFFEE);
    const scanned = s.scan(basket, FILTER_COFFEE).basket;
    expect(line(scanned, FILTER_COFFEE)).toMatchObject({
      lineId: created.lineId,
      version: 2,
      quantity: 3,
    });
    expect(scanned.lines.filter((each) => each.sku === FILTER_COFFEE)).toHaveLength(1);
  });
});

describe('the guard of an addition', () => {
  it('[F07] itemOnBill is one of the named refusals of the basket', () => {
    expect(BASKET_REFUSALS).toContain('itemOnBill');
    expect(new Set(BASKET_REFUSALS).size).toBe(BASKET_REFUSALS.length);
  });

  it('[T09] is refused as itemOnBill while the item has an active line, whatever the quantity, and takes no line ID', () => {
    const s = scene();
    const sample = s.sample();
    const source = counting(s.ids);
    for (const sku of [COFFEE, RICE, BREAD, TEA]) {
      const onBill = line(sample, sku).quantity;
      for (const quantity of [1, onBill, onBill + 1, 99]) {
        expectRefusal(
          sample,
          (basket) => add(s, basket, sku, quantity, s.command(), source.ids),
          'itemOnBill',
        );
      }
    }
    expect(source.taken()).toBe(0);
  });

  it('[T09] applies at most once in a row: the second of two additions of one item is itemOnBill and the item keeps one active line', () => {
    const s = scene();
    const once = added(s, s.sample(), FILTER_COFFEE, 2).basket;
    for (const quantity of [1, 2, 3]) {
      expectRefusal(once, (basket) => add(s, basket, FILTER_COFFEE, quantity), 'itemOnBill');
    }
    expect(once.lines.filter((each) => each.sku === FILTER_COFFEE && each.quantity > 0)).toEqual([
      line(once, FILTER_COFFEE),
    ]);
  });

  it('[T09] is refused as itemOnBill after a scan of the item, and a scan after an addition is not a second line', () => {
    const s = scene();
    const scanned = s.scan(s.sample(), FILTER_COFFEE).basket;
    expectRefusal(scanned, (basket) => add(s, basket, FILTER_COFFEE, 2), 'itemOnBill');
    expect(line(scanned, FILTER_COFFEE).quantity).toBe(1);
  });
});

describe('an addition after a removal of the same item', () => {
  it('[F07] creates a new line with a new ID at version 1 and leaves the removed line as it was', () => {
    const s = scene();
    const sample = s.sample();
    const before = line(sample, COFFEE);
    const removed = without(s, sample, COFFEE);
    const tombstone = lineById(removed, before.lineId);
    expect(tombstone.quantity).toBe(0);
    expect(activeLineFor(removed, COFFEE)).toBeNull();

    const basket = added(s, removed, COFFEE, 3).basket;
    const created = line(basket, COFFEE);
    expect(created.lineId).not.toBe(before.lineId);
    expect(created).toMatchObject({
      version: 1,
      quantity: 3,
      unitPricePaise: 24_000,
      discountPaise: 0,
      extendedNetPaise: 72_000,
    });
    expect(lineById(basket, before.lineId)).toEqual(tombstone);
    expect(basket.lines).toHaveLength(sample.lines.length + 1);
    expect(basket.totalPaise).toBe(removed.totalPaise + 72_000);
    expect(basket.lines.filter((each) => each.sku === COFFEE && each.quantity > 0)).toHaveLength(1);
  });

  it('[F07] a rice line added after the removal of a discounted rice line has no discount', () => {
    const s = scene();
    const offered = s.offer(s.sample(), RICE).basket;
    expect(line(offered, RICE).discountPaise).toBe(4_000);
    const removed = without(s, offered, RICE);
    const rice = line(added(s, removed, RICE, 2).basket, RICE);
    expect(rice).toMatchObject({ version: 1, quantity: 2, discountPaise: 0 });
    expect(rice.extendedNetPaise).toBe(80_000);
  });

  it('[T09] once added again the item has an active line, so another addition is itemOnBill', () => {
    const s = scene();
    const again = added(s, without(s, s.sample(), TEA), TEA, 1).basket;
    expectRefusal(again, (basket) => add(s, basket, TEA, 1), 'itemOnBill');
    expect(again.lines.filter((each) => each.sku === TEA)).toHaveLength(2);
    expect(again.lines.filter((each) => each.sku === TEA && each.quantity > 0)).toHaveLength(1);
  });
});

describe('refusals of an addition leave lines, revision, total and state exactly as they were', () => {
  it('[F07] every addition to a CLOSED basket is basketClosed', () => {
    const s = scene();
    for (const reason of ['checkoutCompleted', 'laneCancelled', 'laneReset'] as const) {
      const start = reason === 'checkoutCompleted' ? s.ready(s.sample()).basket : s.sample();
      const closed = s.close(start, reason).basket;
      expectRefusal(closed, (basket) => add(s, basket, FILTER_COFFEE, 1), 'basketClosed');
    }
  });

  it('[F07] an item or a variant the catalog does not list is unknownItem', () => {
    const s = scene();
    const sample = s.sample();
    expectRefusal(sample, (basket) => add(s, basket, 'NOPE', 1), 'unknownItem');
    expectRefusal(
      sample,
      (basket) =>
        addItem(
          basket,
          s.catalog,
          { sku: FILTER_COFFEE, variant: 'large', quantity: 1 },
          s.command(),
          s.ids,
        ),
      'unknownItem',
    );
  });

  it('[F07] a quantity of 0, 100, -1, 1.5, NaN, an infinity or a non-number is quantityOutOfRange', () => {
    const s = scene();
    const sample = s.sample();
    const source = counting(s.ids);
    for (const quantity of [0, 100, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expectRefusal(
        sample,
        (basket) => add(s, basket, FILTER_COFFEE, quantity as number, s.command(), source.ids),
        'quantityOutOfRange',
      );
    }
    expect(source.taken()).toBe(0);
  });

  it('[F07] an amount outside the safe range is amountUnsafe', () => {
    const pricey = catalogFrom({
      ...basketFixture,
      catalog: basketFixture.catalog.map((entry) =>
        entry.sku === FILTER_COFFEE ? { ...entry, unitPricePaise: Number.MAX_SAFE_INTEGER } : entry,
      ),
    });
    const s = scene({ catalog: pricey });
    const fresh = s.empty();
    expectRefusal(fresh, (basket) => add(s, basket, FILTER_COFFEE, 2), 'amountUnsafe');
    // One packet is a safe line, but not on top of the sample's total.
    expect(add(s, fresh, FILTER_COFFEE, 1).ok).toBe(true);
    expectRefusal(s.sample(), (basket) => add(s, basket, FILTER_COFFEE, 1), 'amountUnsafe');
  });

  it('[F07] guards apply in order: basket closed, item known, no active line, then the quantity', () => {
    const s = scene();
    const sample = s.sample();
    const closed = s.close(sample, 'laneReset').basket;
    const reasonOf = (basket: Basket, sku: string, quantity: number): BasketRefusal | null => {
      const result = add(s, basket, sku, quantity);
      return result.ok ? null : result.error;
    };
    expect(reasonOf(closed, 'NOPE', 0)).toBe('basketClosed');
    expect(reasonOf(closed, COFFEE, 0)).toBe('basketClosed');
    expect(reasonOf(sample, 'NOPE', 0)).toBe('unknownItem');
    expect(reasonOf(sample, COFFEE, 0)).toBe('itemOnBill');
    expect(reasonOf(sample, COFFEE, 100)).toBe('itemOnBill');
    expect(reasonOf(sample, FILTER_COFFEE, 0)).toBe('quantityOutOfRange');
    expect(reasonOf(sample, FILTER_COFFEE, 1)).toBeNull();
  });

  it('[F07] a scan is not held to the guard: it still adds to the active line of the item', () => {
    const s = scene();
    const sample = s.sample();
    const result = scanItem(sample, s.catalog, COFFEE, s.command(), s.ids);
    expect(applied(result, sample).basket.lines.find((each) => each.sku === COFFEE)?.quantity).toBe(
      3,
    );
  });
});
