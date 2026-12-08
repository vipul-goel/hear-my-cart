/*
 * Register arithmetic, written from the demo data and arithmetic rules of the specification:
 * checkpoint totals in both orders, an empty basket, paise, quantity limits, unknown items, the
 * rice offer, removal, re-added lines and Load sample.
 */
import { describe, expect, test } from 'vitest';

import { activeLineFor, findLine } from '../../../src/basket/index.js';
import { createCatalog } from '../../../src/catalog/index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  RICE,
  Register,
  TEA,
  checkpointOf,
  expectPaiseArithmetic,
  fixture,
  fixtureWith,
  must,
  unwrap,
  type Checkpoint,
} from './register-harness.js';

function fixtureCheckpoints(order: 'coffeeFirst' | 'riceFirst'): Checkpoint[] {
  return fixture.checkpoints[order].map(
    ({ instantCoffeeQuantity, riceDiscountPaise, totalPaise }) => ({
      instantCoffeeQuantity,
      riceDiscountPaise,
      totalPaise,
    }),
  );
}

describe('[T03] fixture checkpoints', () => {
  test('[T03] Load sample gives the four fixture lines and a total of 114000 paise; filter coffee is not on the basket', () => {
    const register = Register.sample();
    const { basket } = register;

    expect(basket.lines.map((line) => [line.sku, line.variant, line.quantity])).toEqual(
      fixture.sampleLines.map((line) => [line.sku, line.variant, line.quantity]),
    );
    expect(basket.lines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 1],
      [TEA, 1],
    ]);
    expect(basket.totalPaise).toBe(114000);
    expect(basket.totalPaise).toBe(
      must(fixture.checkpoints.coffeeFirst[0], 'the first fixture checkpoint').totalPaise,
    );
    expect(basket.lines.some((line) => line.sku === FILTER_COFFEE)).toBe(false);
    for (const line of basket.lines) {
      expect(line.version).toBe(1);
      expect(line.discountPaise).toBe(0);
    }
    expect(new Set(basket.lines.map((line) => line.lineId)).size).toBe(4);
    expectPaiseArithmetic(basket);
  });

  test('[T03] coffee corrected first: 114000, then 90000 with one coffee, then 86000 with the rice offer', () => {
    const register = Register.sample();
    const reached = [checkpointOf(register.basket)];
    register.setQuantity(COFFEE, 1);
    reached.push(checkpointOf(register.basket));
    register.applyOffer(RICE);
    reached.push(checkpointOf(register.basket));

    expect(reached).toEqual(fixtureCheckpoints('coffeeFirst'));
    expect(reached).toEqual([
      { instantCoffeeQuantity: 2, riceDiscountPaise: 0, totalPaise: 114000 },
      { instantCoffeeQuantity: 1, riceDiscountPaise: 0, totalPaise: 90000 },
      { instantCoffeeQuantity: 1, riceDiscountPaise: 4000, totalPaise: 86000 },
    ]);
    expectPaiseArithmetic(register.basket);
  });

  test('[T03] rice discount first: 114000, then 110000 with the rice offer, then 86000 with one coffee', () => {
    const register = Register.sample();
    const reached = [checkpointOf(register.basket)];
    register.applyOffer(RICE);
    reached.push(checkpointOf(register.basket));
    register.setQuantity(COFFEE, 1);
    reached.push(checkpointOf(register.basket));

    expect(reached).toEqual(fixtureCheckpoints('riceFirst'));
    expect(reached).toEqual([
      { instantCoffeeQuantity: 2, riceDiscountPaise: 0, totalPaise: 114000 },
      { instantCoffeeQuantity: 2, riceDiscountPaise: 4000, totalPaise: 110000 },
      { instantCoffeeQuantity: 1, riceDiscountPaise: 4000, totalPaise: 86000 },
    ]);
    expectPaiseArithmetic(register.basket);
  });
});

describe('[T03] totals in paise', () => {
  test('[T03] a basket started empty has no lines and a total of 0 paise', () => {
    const register = Register.empty();

    expect(register.basket.lines).toEqual([]);
    expect(register.basket.totalPaise).toBe(0);
    expect(register.basket.revision).toBe(0);
    expect(register.basket.state).toBe('SCANNING');
  });

  test('[T03] every amount stays a safe integer number of paise and the total is the sum of the line nets', () => {
    const register = Register.sample();
    const seen = [register.basket];
    const record = (): void => {
      seen.push(register.basket);
    };

    register.scan(FILTER_COFFEE);
    record();
    register.setQuantity(COFFEE, 99);
    record();
    register.setQuantity(RICE, 3);
    record();
    register.applyOffer(RICE);
    record();
    register.setQuantity(BREAD, 0);
    record();
    register.scan(BREAD);
    record();
    register.setQuantity(TEA, 99);
    record();

    for (const basket of seen) expectPaiseArithmetic(basket);
    expect(register.basket.totalPaise).toBe(
      99 * 24000 + (3 * 40000 - 4000) + 10000 + 99 * 16000 + 26000,
    );
  });

  test('[T03] a change that would take an amount beyond the safe integer range is refused', () => {
    const catalog = unwrap(
      createCatalog(
        fixtureWith((copy) => {
          must(
            copy.catalog.find((item) => item.sku === COFFEE),
            'instant coffee',
          ).unitPricePaise = Number.MAX_SAFE_INTEGER;
        }),
      ),
      'A fixture with a very large price',
    );
    const register = Register.empty({ catalog });
    register.scan(COFFEE);
    expect(register.basket.totalPaise).toBe(Number.MAX_SAFE_INTEGER);

    expect(register.expectRefused((r) => r.tryScan(COFFEE), 'A line amount past the range')).toBe(
      'amountUnsafe',
    );
    expect(register.expectRefused((r) => r.tryScan(BREAD), 'A total past the range')).toBe(
      'amountUnsafe',
    );
  });
});

describe('[T03] quantities and items the register refuses', () => {
  test.each([-1, 100, 1.5, Number.NaN])(
    '[T03] a quantity of %s is refused and lines, revision and total stay as they were',
    (quantity) => {
      const register = Register.sample();
      const coffee = register.line(COFFEE);

      const reason = register.expectRefused(
        (r) => r.trySetQuantity(coffee, quantity),
        `Setting instant coffee to ${String(quantity)}`,
      );

      expect(reason).toBe('quantityOutOfRange');
      expect(register.basket.totalPaise).toBe(114000);
      expect(register.line(COFFEE)).toEqual(coffee);
    },
  );

  test('[T03] a scan of the unknown SKU XYZ is refused and nothing changes', () => {
    const register = Register.sample();

    expect(register.expectRefused((r) => r.tryScan('XYZ'), 'A scan of XYZ')).toBe('unknownItem');
    expect(register.basket.totalPaise).toBe(114000);
    expect(register.catalog.item('XYZ')).toBeNull();
    expect(register.catalog.item(COFFEE, 'large')).toBeNull();
  });

  test('[T03] instant coffee set to 99 is accepted with a line amount of 2376000 paise; a scan past 99 is refused', () => {
    const register = Register.sample();
    register.setQuantity(COFFEE, 99);

    expect(register.line(COFFEE)).toMatchObject({ quantity: 99, extendedNetPaise: 2376000 });
    expect(register.basket.totalPaise).toBe(2376000 + 40000 + 10000 + 16000);
    expect(register.expectRefused((r) => r.tryScan(COFFEE), 'A 100th instant coffee')).toBe(
      'quantityOutOfRange',
    );
    expect(register.line(COFFEE).quantity).toBe(99);
  });
});

describe('[T03] the rice offer', () => {
  test('[T03] the rice offer applied twice to one line leaves one 4000-paise discount, never 8000', () => {
    const register = Register.sample();
    register.applyOffer(RICE);
    expect(register.line(RICE).discountPaise).toBe(4000);
    expect(register.basket.totalPaise).toBe(110000);

    expect(
      register.expectRefused((r) => r.tryApplyOffer(r.line(RICE)), 'A second rice offer'),
    ).toBe('offerNotApplicable');
    expect(register.line(RICE).discountPaise).toBe(4000);
    expect(register.basket.totalPaise).toBe(110000);

    // The offer stays with the line through a later quantity change and still applies only once.
    register.setQuantity(RICE, 2);
    expect(register.line(RICE).discountPaise).toBe(4000);
    expect(
      register.expectRefused((r) => r.tryApplyOffer(r.line(RICE)), 'The rice offer again'),
    ).toBe('offerNotApplicable');
    expect(register.basket.totalPaise).toBe(48000 + (2 * 40000 - 4000) + 10000 + 16000);
  });

  test('[T03] the rice offer is a fixed 4000 paise whatever the quantity: at 3 bags the line net is 116000', () => {
    const quantityFirst = Register.sample();
    quantityFirst.setQuantity(RICE, 3);
    quantityFirst.applyOffer(RICE);
    expect(quantityFirst.line(RICE)).toMatchObject({
      quantity: 3,
      discountPaise: 4000,
      extendedNetPaise: 116000,
    });
    expect(quantityFirst.basket.totalPaise).toBe(48000 + 116000 + 10000 + 16000);

    const offerFirst = Register.sample();
    offerFirst.applyOffer(RICE);
    offerFirst.setQuantity(RICE, 3);
    expect(offerFirst.line(RICE)).toMatchObject({
      quantity: 3,
      discountPaise: 4000,
      extendedNetPaise: 116000,
    });
  });

  test('[T03] the rice offer is not applied to a rice line at quantity 0', () => {
    const register = Register.sample();
    const rice = register.line(RICE);
    register.setQuantity(RICE, 0);
    const removed = register.lineById(rice);
    expect(removed.quantity).toBe(0);

    register.expectRefused((r) => r.tryApplyOffer(removed), 'The rice offer on a removed line');
    expect(register.lineById(rice)).toMatchObject({ quantity: 0, discountPaise: 0 });
    expect(register.basket.totalPaise).toBe(74000);
  });

  test('[T03] an item without a fixture offer takes no discount', () => {
    for (const sku of [COFFEE, BREAD, TEA]) {
      const register = Register.sample();
      expect(
        register.expectRefused((r) => r.tryApplyOffer(r.line(sku)), `An offer on ${sku}`),
      ).toBe('offerNotApplicable');
      expect(register.basket.totalPaise).toBe(114000);
    }
  });

  test('[T03] removing the rice line removes its discount: the total falls by 36000 paise and a tombstone stays', () => {
    const register = Register.sample();
    register.applyOffer(RICE);
    const rice = register.line(RICE);
    const before = register.basket.totalPaise;
    expect(before).toBe(110000);

    register.setQuantity(RICE, 0);

    expect(register.basket.totalPaise).toBe(before - 36000);
    expect(register.basket.totalPaise).toBe(74000);
    expect(findLine(register.basket, rice.lineId)).toMatchObject({
      lineId: rice.lineId,
      sku: RICE,
      quantity: 0,
      discountPaise: 0,
      extendedNetPaise: 0,
    });
    expect(activeLineFor(register.basket, RICE)).toBeNull();
  });
});

describe('[T03] line identity', () => {
  test('[T03] a rice line removed and scanned again gets a new line ID, no discount, and can take the offer once', () => {
    const register = Register.sample();
    register.applyOffer(RICE);
    const original = register.line(RICE);
    register.setQuantity(RICE, 0);
    register.scan(RICE);

    const readded = register.line(RICE);
    expect(readded.lineId).not.toBe(original.lineId);
    expect(
      register.basket.lines.filter((line) => line.lineId === readded.lineId).map((l) => l.sku),
    ).toEqual([RICE]);
    expect(readded).toMatchObject({ quantity: 1, discountPaise: 0, version: 1 });
    expect(register.lineById(original)).toMatchObject({ quantity: 0, discountPaise: 0 });
    expect(register.basket.totalPaise).toBe(114000);

    register.applyOffer(RICE);
    expect(register.line(RICE)).toMatchObject({ lineId: readded.lineId, discountPaise: 4000 });
    expect(register.basket.totalPaise).toBe(110000);
    expect(
      register.expectRefused(
        (r) => r.tryApplyOffer(r.line(RICE)),
        'A second offer on the new line',
      ),
    ).toBe('offerNotApplicable');

    // The tombstone keeps its identity and is never edited again.
    expect(
      register.expectRefused(
        (r) => r.trySetQuantity(r.lineById(original), 1),
        'A quantity change on the tombstone',
      ),
    ).toBe('lineRemoved');
  });

  test('[T03] repeated scans of one item aggregate on one line with the same ID and a higher version', () => {
    const register = Register.empty();
    register.scan(COFFEE);
    const first = register.line(COFFEE);
    expect(first).toMatchObject({ quantity: 1, version: 1, discountPaise: 0 });

    register.scan(COFFEE);
    const second = register.line(COFFEE);
    expect(register.basket.lines).toHaveLength(1);
    expect(second.lineId).toBe(first.lineId);
    expect(second.quantity).toBe(2);
    expect(second.version).toBe(first.version + 1);
    expect(register.basket.totalPaise).toBe(48000);

    // Another SKU is another line: filter coffee never aggregates with instant coffee.
    register.scan(FILTER_COFFEE);
    expect(register.basket.lines).toHaveLength(2);
    expect(register.line(FILTER_COFFEE)).toMatchObject({ quantity: 1, unitPricePaise: 26000 });
    expect(register.line(COFFEE)).toEqual(second);
    expect(register.basket.totalPaise).toBe(74000);
  });
});

describe('[T03] Load sample', () => {
  test('[T03] Load sample is accepted only at revision 0', () => {
    const scanned = Register.empty();
    scanned.scan(TEA);
    expect(scanned.basket.revision).toBe(1);
    expect(scanned.expectRefused((r) => r.tryLoadSample(), 'Load sample after a scan')).toBe(
      'notAtRevisionZero',
    );
    expect(scanned.basket.lines.map((line) => line.sku)).toEqual([TEA]);

    const loaded = Register.sample();
    expect(loaded.basket.revision).toBeGreaterThan(0);
    expect(loaded.expectRefused((r) => r.tryLoadSample(), 'A second Load sample')).toBe(
      'notAtRevisionZero',
    );
    expect(loaded.basket.totalPaise).toBe(114000);
  });
});
