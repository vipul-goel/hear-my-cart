import { describe, expect, it } from 'vitest';
import basket from '../../../fixtures/basket.json' with { type: 'json' };
import { FixtureSchema } from './fixture.js';

const unitPrice: Record<string, number> = {
  'COF-I': 24000,
  RIC: 40000,
  BRD: 10000,
  TEA: 16000,
};

describe('demo basket fixture', () => {
  it('[T03] parses with the fixture schema', () => {
    expect(FixtureSchema.safeParse(basket).success).toBe(true);
  });

  it('[T03] declares INR, the store and completeness', () => {
    const f = FixtureSchema.parse(basket);
    expect(f.currency).toBe('INR');
    expect(f.store.id.length).toBeGreaterThan(0);
    expect(f.store.name.length).toBeGreaterThan(0);
    expect(f.completeness).toEqual({ prices: true, discounts: true });
  });

  it('[T03] has the five catalog entries of the table', () => {
    const f = FixtureSchema.parse(basket);
    expect(
      f.catalog.map((c) => [c.sku, c.variant, c.size, c.unit, c.unitPlural, c.unitPricePaise]),
    ).toEqual([
      ['COF-I', 'std', '200 g', 'packet', 'packets', 24000],
      ['RIC', 'std', '5 kg', 'bag', 'bags', 40000],
      ['BRD', 'std', '400 g', 'loaf', 'loaves', 10000],
      ['TEA', 'std', '250 g', 'box', 'boxes', 16000],
      ['COF-F', 'std', '200 g', 'packet', 'packets', 26000],
    ]);
    expect(f.catalog.map((c) => c.name)).toEqual([
      'Instant coffee',
      'Rice',
      'Bread',
      'Tea',
      'Filter coffee',
    ]);
    for (const c of f.catalog) expect(c.spokenName.length).toBeGreaterThan(0);
  });

  it('[T03] has four sample lines and keeps filter coffee out of them', () => {
    const f = FixtureSchema.parse(basket);
    expect(f.sampleLines.map((l) => [l.sku, l.quantity])).toEqual([
      ['COF-I', 2],
      ['RIC', 1],
      ['BRD', 1],
      ['TEA', 1],
    ]);
    expect(f.catalog.some((c) => c.sku === 'COF-F')).toBe(true);
    expect(f.sampleLines.some((l) => l.sku === 'COF-F')).toBe(false);
  });

  it('[T03] has the rice offer of 4000 paise on rice', () => {
    const f = FixtureSchema.parse(basket);
    expect(f.offers).toHaveLength(1);
    expect(f.offers[0]).toMatchObject({
      sku: 'RIC',
      variant: 'std',
      kind: 'fixedLineDiscount',
      discountPaise: 4000,
    });
  });

  it('[T03] sample lines priced from the catalog total 114000 paise', () => {
    const f = FixtureSchema.parse(basket);
    const total = f.sampleLines.reduce((sum, l) => sum + l.quantity * (unitPrice[l.sku] ?? 0), 0);
    expect(total).toBe(114000);
  });

  it('[T03] coffee-first checkpoints match the arithmetic', () => {
    const f = FixtureSchema.parse(basket);
    const expected = [114000, 90000, 86000];
    expect(f.checkpoints.coffeeFirst.map((c) => c.totalPaise)).toEqual(expected);
    f.checkpoints.coffeeFirst.forEach((c, i) => {
      const computed =
        c.instantCoffeeQuantity * 24000 + 40000 + 10000 + 16000 - c.riceDiscountPaise;
      expect(computed).toBe(expected[i]);
    });
  });

  it('[T03] rice-first checkpoints match the arithmetic', () => {
    const f = FixtureSchema.parse(basket);
    const expected = [114000, 110000, 86000];
    expect(f.checkpoints.riceFirst.map((c) => c.totalPaise)).toEqual(expected);
    f.checkpoints.riceFirst.forEach((c, i) => {
      const computed =
        c.instantCoffeeQuantity * 24000 + 40000 + 10000 + 16000 - c.riceDiscountPaise;
      expect(computed).toBe(expected[i]);
    });
  });
});

describe('demo basket fixture schema rejections', () => {
  const first = <T extends object>(list: T[], patch: object): object[] =>
    list.map((item, i) => (i === 0 ? { ...item, ...patch } : item));
  const rejected = (bad: unknown): void => {
    expect(FixtureSchema.safeParse(bad).success).toBe(false);
  };

  it('[T03] rejects another currency', () => {
    rejected({ ...basket, currency: 'USD' });
  });

  it('[T03] rejects a negative unit price', () => {
    rejected({ ...basket, catalog: first(basket.catalog, { unitPricePaise: -24000 }) });
  });

  it('[T03] rejects a fractional unit price', () => {
    rejected({ ...basket, catalog: first(basket.catalog, { unitPricePaise: 240.5 }) });
  });

  it('[T03] rejects an unknown top-level property', () => {
    rejected({ ...basket, extra: true });
  });

  it('[T03] rejects an unknown property on a catalog entry', () => {
    rejected({ ...basket, catalog: first(basket.catalog, { extra: 'x' }) });
  });

  it('[T03] rejects a sample-line quantity of 0', () => {
    rejected({ ...basket, sampleLines: first(basket.sampleLines, { quantity: 0 }) });
  });

  it('[T03] rejects a sample-line quantity of 100', () => {
    rejected({ ...basket, sampleLines: first(basket.sampleLines, { quantity: 100 }) });
  });

  it('[T03] rejects a sample line with an unknown SKU', () => {
    rejected({ ...basket, sampleLines: first(basket.sampleLines, { sku: 'XXX' }) });
  });

  it('[T03] rejects a duplicate catalog entry', () => {
    rejected({ ...basket, catalog: [...basket.catalog, ...basket.catalog.slice(0, 1)] });
  });

  it('[T03] rejects a missing completeness declaration', () => {
    rejected({
      store: basket.store,
      currency: basket.currency,
      catalog: basket.catalog,
      offers: basket.offers,
      sampleLines: basket.sampleLines,
      checkpoints: basket.checkpoints,
    });
  });

  it('[T03] rejects an offer larger than the unit price', () => {
    rejected({ ...basket, offers: first(basket.offers, { discountPaise: 40001 }) });
  });

  it('[T03] still accepts the good file after the bad inputs', () => {
    expect(FixtureSchema.safeParse(basket).success).toBe(true);
  });
});
