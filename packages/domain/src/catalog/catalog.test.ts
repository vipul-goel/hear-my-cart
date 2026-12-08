import {
  FixtureSchema,
  LineIdSchema,
  LineSchema,
  SizeLabelSchema,
  SkuSchema,
  VariantSchema,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import basketFixture from '../../../../fixtures/basket.json' with { type: 'json' };
import { STANDARD_VARIANT, createCatalog, type Catalog, type CatalogError } from './index.js';

type Listed = 'catalog' | 'offers' | 'sampleLines';

function built(input: unknown = basketFixture): Catalog {
  const result = createCatalog(input);
  if (!result.ok) throw new Error(`the catalog was refused: ${result.error}`);
  return result.value;
}

function outcome(input: unknown): CatalogError | 'accepted' {
  const result = createCatalog(input);
  return result.ok ? 'accepted' : result.error;
}

/** The fixture with one entry of one of its lists changed. */
function withEntry(list: Listed, index: number, patch: Record<string, unknown>): unknown {
  const entries = basketFixture[list] as readonly Record<string, unknown>[];
  return {
    ...basketFixture,
    [list]: entries.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)),
  };
}

/** The fixture with one top-level property removed. */
function without(key: keyof typeof basketFixture): unknown {
  return Object.fromEntries(Object.entries(basketFixture).filter(([name]) => name !== key));
}

/** Index of filter coffee: in the catalog only, so changing it touches no offer or sample line. */
const FILTER_COFFEE = basketFixture.catalog.findIndex((entry) => entry.sku === 'COF-F');

function expectDeeplyFrozen(value: unknown, path: string, seen = new Set<unknown>()): void {
  if (value === null || seen.has(value)) return;
  if (typeof value === 'function') {
    expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
    return;
  }
  if (typeof value !== 'object') return;
  seen.add(value);
  expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
  for (const key of Reflect.ownKeys(value)) {
    expectDeeplyFrozen(
      (value as Record<PropertyKey, unknown>)[key],
      `${path}.${String(key)}`,
      seen,
    );
  }
}

describe('catalog from the demo fixture', () => {
  it('[T03] builds every item, the offer and the sample lines in fixture order', () => {
    const catalog = built();

    expect(catalog.items).toEqual(basketFixture.catalog);
    expect(catalog.items.map((item) => [item.sku, item.unitPricePaise])).toEqual([
      ['COF-I', 24000],
      ['RIC', 40000],
      ['BRD', 10000],
      ['TEA', 16000],
      ['COF-F', 26000],
    ]);

    expect(catalog.offers).toEqual(basketFixture.offers);
    expect(catalog.offers.map((offer) => [offer.sku, offer.kind, offer.discountPaise])).toEqual([
      ['RIC', 'fixedLineDiscount', 4000],
    ]);

    expect(catalog.sampleLines).toEqual(basketFixture.sampleLines);
    expect(catalog.sampleLines.map((line) => [line.sku, line.quantity])).toEqual([
      ['COF-I', 2],
      ['RIC', 1],
      ['BRD', 1],
      ['TEA', 1],
    ]);
    expect(catalog.sampleLines.some((line) => line.sku === 'COF-F')).toBe(false);
  });

  it('[T03] keeps the store, the currency and the completeness exactly as the fixture states', () => {
    const catalog = built();
    expect(catalog.store).toEqual(basketFixture.store);
    expect(catalog.currency).toBe('INR');
    expect(catalog.completeness).toEqual({ prices: true, discounts: true });
  });

  it('[T03] reports incomplete prices or discounts exactly as stated, never as complete', () => {
    for (const prices of [true, false]) {
      for (const discounts of [true, false]) {
        const catalog = built({ ...basketFixture, completeness: { prices, discounts } });
        expect(catalog.completeness).toEqual({ prices, discounts });
      }
    }
  });

  it('[T03] gives every item the standard variant and amounts as whole paise', () => {
    const catalog = built();
    expect(STANDARD_VARIANT).toBe('std');
    for (const item of catalog.items) {
      expect(item.variant).toBe(STANDARD_VARIANT);
      expect(Number.isSafeInteger(item.unitPricePaise)).toBe(true);
      expect(item.unitPricePaise).toBeGreaterThan(0);
    }
    for (const offer of catalog.offers) {
      expect(offer.variant).toBe(STANDARD_VARIANT);
      expect(Number.isSafeInteger(offer.discountPaise)).toBe(true);
    }
  });

  it('[T03] looks items and offers up by SKU and variant, and finds nothing for anything else', () => {
    const catalog = built();

    expect(catalog.item('COF-I')).toEqual(basketFixture.catalog[0]);
    expect(catalog.item('COF-I', STANDARD_VARIANT)).toBe(catalog.item('COF-I'));
    expect(catalog.item('COF-F')?.unitPricePaise).toBe(26000);
    expect(catalog.item('XYZ')).toBeNull();
    expect(catalog.item('cof-i')).toBeNull();
    expect(catalog.item('')).toBeNull();
    expect(catalog.item('COF-I', 'large')).toBeNull();

    expect(catalog.offerFor('RIC')).toEqual(basketFixture.offers[0]);
    expect(catalog.offerFor('RIC', STANDARD_VARIANT)).toBe(catalog.offerFor('RIC'));
    expect(catalog.offerFor('COF-I')).toBeNull();
    expect(catalog.offerFor('XYZ')).toBeNull();
    expect(catalog.offerFor('RIC', 'large')).toBeNull();
  });

  it('[F02] every SKU, variant and size passes the record schemas, so each item makes a valid line', () => {
    const catalog = built();
    const named = [...catalog.items, ...catalog.offers, ...catalog.sampleLines];
    for (const entry of named) {
      expect(SkuSchema.safeParse(entry.sku).success).toBe(true);
      expect(VariantSchema.safeParse(entry.variant).success).toBe(true);
    }
    for (const item of catalog.items) {
      expect(SizeLabelSchema.safeParse(item.size).success).toBe(true);
      for (const quantity of [1, 99]) {
        const line = {
          lineId: LineIdSchema.parse('line-check'),
          sku: item.sku,
          variant: item.variant,
          version: 1,
          size: item.size,
          quantity,
          unitPricePaise: item.unitPricePaise,
          discountPaise: 0,
          extendedNetPaise: quantity * item.unitPricePaise,
        };
        expect(LineSchema.safeParse(line).error).toBeUndefined();
      }
    }
  });

  it('[F02] the catalog is deeply frozen, lookups included', () => {
    expectDeeplyFrozen(built(), 'catalog');
  });

  it('[F02] reading a fixture neither changes nor freezes it', () => {
    const input: unknown = JSON.parse(JSON.stringify(basketFixture));
    built(input);
    expect(input).toEqual(basketFixture);
    expect(Object.isFrozen(input)).toBe(false);
  });
});

describe('fixtures the catalog refuses', () => {
  it('[T03] a fixture valid except for a currency other than INR is unsupportedCurrency', () => {
    for (const currency of ['USD', 'EUR', 'inr', 'INR ', '']) {
      expect(outcome({ ...basketFixture, currency })).toBe('unsupportedCurrency');
    }
  });

  it('[T03] a currency that is missing or not a string is invalidFixture', () => {
    expect(outcome(without('currency'))).toBe('invalidFixture');
    for (const currency of [356, null, undefined, true, { code: 'INR' }, ['INR']]) {
      expect(outcome({ ...basketFixture, currency })).toBe('invalidFixture');
    }
  });

  it('[T03] another currency together with any other defect is invalidFixture', () => {
    const defects = [
      withEntry('catalog', 0, { unitPricePaise: -24000 }),
      withEntry('catalog', FILTER_COFFEE, { sku: 'COF F' }),
      withEntry('catalog', FILTER_COFFEE, { size: 'x'.repeat(65) }),
      { ...basketFixture, extra: true },
      without('completeness'),
    ];
    for (const defect of defects) {
      expect(outcome({ ...(defect as object), currency: 'USD' })).toBe('invalidFixture');
    }
  });

  it('[T03] a negative, fractional, zero or unsafe unit price is invalidFixture', () => {
    for (const unitPricePaise of [
      -24000,
      240.5,
      0,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '24000',
    ]) {
      expect(outcome(withEntry('catalog', 0, { unitPricePaise }))).toBe('invalidFixture');
    }
  });

  it('[T03] a negative, fractional, zero or oversized offer discount is invalidFixture', () => {
    for (const discountPaise of [-4000, 40.5, 0, 40001, '4000']) {
      expect(outcome(withEntry('offers', 0, { discountPaise }))).toBe('invalidFixture');
    }
  });

  it('[T03] a SKU or size the record schemas reject is invalidFixture, even when the fixture schema accepts it', () => {
    const cases = [
      withEntry('catalog', FILTER_COFFEE, { sku: 'COF F' }),
      withEntry('catalog', FILTER_COFFEE, { sku: '-COF' }),
      withEntry('catalog', FILTER_COFFEE, { sku: 'C'.repeat(33) }),
      withEntry('catalog', FILTER_COFFEE, { size: 'x'.repeat(65) }),
    ];
    for (const bad of cases) {
      expect(FixtureSchema.safeParse(bad).success).toBe(true);
      expect(outcome(bad)).toBe('invalidFixture');
    }
  });

  it('[T03] a variant other than the standard one is invalidFixture', () => {
    expect(outcome(withEntry('catalog', FILTER_COFFEE, { variant: 'large' }))).toBe(
      'invalidFixture',
    );
    expect(outcome(withEntry('offers', 0, { variant: 'large' }))).toBe('invalidFixture');
    expect(outcome(withEntry('sampleLines', 0, { variant: 'large' }))).toBe('invalidFixture');
  });

  it('[T03] input that is not a fixture at all is invalidFixture', () => {
    for (const input of [undefined, null, 0, 42, 'basket', true, [], {}, [basketFixture]]) {
      expect(outcome(input)).toBe('invalidFixture');
    }
  });

  it('[T03] unknown properties, duplicates, dangling references and bad quantities are invalidFixture', () => {
    const cases = [
      { ...basketFixture, extra: true },
      withEntry('catalog', 0, { extra: 'x' }),
      { ...basketFixture, catalog: [...basketFixture.catalog, basketFixture.catalog[0]] },
      { ...basketFixture, offers: [...basketFixture.offers, basketFixture.offers[0]] },
      withEntry('sampleLines', 0, { sku: 'XYZ' }),
      withEntry('offers', 0, { sku: 'XYZ' }),
      withEntry('sampleLines', 0, { quantity: 0 }),
      withEntry('sampleLines', 0, { quantity: 100 }),
      withEntry('sampleLines', 0, { quantity: 1.5 }),
      without('completeness'),
      { ...basketFixture, completeness: { prices: 'yes', discounts: true } },
      without('store'),
    ];
    for (const bad of cases) expect(outcome(bad)).toBe('invalidFixture');
    expect(outcome(basketFixture)).toBe('accepted');
  });

  it('[F02] never throws, even for input whose properties cannot be read', () => {
    const throwingGetter = Object.defineProperty({ ...basketFixture }, 'catalog', {
      enumerable: true,
      get(): never {
        throw new Error('unreadable');
      },
    });
    const revocable = Proxy.revocable({ ...basketFixture }, {});
    revocable.revoke();
    const throwingCurrency = new Proxy(
      { ...basketFixture, currency: 'USD' },
      {
        get(target, key): unknown {
          if (key === 'currency') throw new Error('unreadable');
          const value: unknown = Reflect.get(target, key);
          return value;
        },
      },
    );
    const throwingKeys = new Proxy(
      { ...basketFixture, currency: 'USD' },
      {
        ownKeys(): never {
          throw new Error('unreadable');
        },
      },
    );

    for (const input of [throwingGetter, revocable.proxy, throwingCurrency, throwingKeys]) {
      expect(() => createCatalog(input)).not.toThrow();
      expect(outcome(input)).toBe('invalidFixture');
    }
  });
});
