import { describe, expect, it } from 'vitest';

import basket from '../../../../../../fixtures/basket.json' with { type: 'json' };
import { probeAmountUnavailable } from '../../templates/index.js';
import { sampleCandidates, sampleTotal, sampleTotalLine } from './sample.js';

/** A deep copy of the demo fixture that a test may change. */
function fixtureCopy(): typeof basket {
  return structuredClone(basket);
}

describe('[T03] the spoken sample total', () => {
  it('[T03] is computed from the sample lines and matches the first checkpoint of both orders', () => {
    const total = sampleTotal(basket);
    expect(total).toEqual({ available: true, total: 114000 });
    if (!total.available) throw new Error('expected a total');
    const [coffeeFirst] = basket.checkpoints.coffeeFirst;
    const [riceFirst] = basket.checkpoints.riceFirst;
    expect(total.total).toBe(coffeeFirst?.totalPaise);
    expect(total.total).toBe(riceFirst?.totalPaise);
  });

  it('[T03] says one thousand one hundred forty rupees for the demo fixture', () => {
    const line = sampleTotalLine(basket);
    expect(line).toContain('one thousand one hundred forty rupees');
    expect(line).not.toMatch(/\d/);
  });

  it('[T03] follows the sample lines rather than a fixed value', () => {
    const changed = fixtureCopy();
    const coffee = changed.sampleLines.find((line) => line.sku === 'COF-I');
    if (coffee === undefined) throw new Error('expected the coffee line');
    coffee.quantity = 1;
    expect(sampleTotal(changed)).toEqual({ available: true, total: 90000 });
    expect(sampleTotalLine(changed)).toContain('nine hundred rupees');
  });

  it('[T03] applies no offer: the sample bill starts without discounts', () => {
    const withoutOffers = fixtureCopy();
    withoutOffers.offers = [];
    expect(sampleTotal(withoutOffers)).toEqual(sampleTotal(basket));
  });

  it('[T03] a fixture that does not parse is not available, never zero', () => {
    for (const broken of [
      undefined,
      null,
      'basket',
      42,
      {},
      { ...fixtureCopy(), currency: 'USD' },
    ]) {
      expect(sampleTotal(broken)).toEqual({ available: false });
      expect(sampleTotalLine(broken)).toBe(probeAmountUnavailable());
      expect(sampleTotalLine(broken)).not.toContain('zero');
    }
  });

  it('[T03] a sample line whose item is not in the catalog is not available', () => {
    const missing = fixtureCopy();
    missing.catalog = missing.catalog.filter((item) => item.sku !== 'TEA');
    expect(sampleTotal(missing)).toEqual({ available: false });
    expect(sampleTotalLine(missing)).toBe(probeAmountUnavailable());
  });

  it('[T03] an amount that overflows is not available', () => {
    const huge = fixtureCopy();
    const coffee = huge.catalog.find((item) => item.sku === 'COF-I');
    if (coffee === undefined) throw new Error('expected the coffee item');
    coffee.unitPricePaise = Number.MAX_SAFE_INTEGER;
    expect(sampleTotal(huge)).toEqual({ available: false });
    expect(sampleTotalLine(huge)).toBe(probeAmountUnavailable());
  });

  it('[T03] a sum that overflows is not available', () => {
    const huge = fixtureCopy();
    for (const item of huge.catalog) item.unitPricePaise = Math.floor(Number.MAX_SAFE_INTEGER / 2);
    expect(sampleTotal(huge)).toEqual({ available: false });
  });

  it('[T03] incomplete prices are not available', () => {
    const incomplete = fixtureCopy();
    incomplete.completeness.prices = false;
    expect(sampleTotal(incomplete)).toEqual({ available: false });
    expect(sampleTotalLine(incomplete)).toBe(probeAmountUnavailable());
  });
});

describe('[F10] the candidates sent with the probe question', () => {
  it('[F10] are the catalog items under their sku and variant, labelled with their names', () => {
    expect(sampleCandidates(basket)).toEqual(
      basket.catalog.map((item) => ({
        key: { sku: item.sku, variant: item.variant },
        label: item.name,
      })),
    );
  });

  it('[F10] are none when the fixture does not parse', () => {
    expect(sampleCandidates({})).toEqual([]);
  });
});
