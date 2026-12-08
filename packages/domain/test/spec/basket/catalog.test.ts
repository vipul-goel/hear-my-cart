/*
 * The demo catalog as the fixture states it: items, prices, the rice offer and the sample lines;
 * an unsupported currency, incomplete data, and amounts the register must refuse.
 */
import { describe, expect, test } from 'vitest';

import { createCatalog } from '../../../src/catalog/index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  RICE,
  TEA,
  demoCatalog,
  fixture,
  fixtureWith,
  must,
  refusalOf,
  unwrap,
  type Fixture,
} from './register-harness.js';

describe('[T03] demo catalog', () => {
  test('[T03] the shipped fixture gives a complete INR catalog with its items, the rice offer and the sample lines', () => {
    const catalog = demoCatalog();

    expect(catalog.currency).toBe('INR');
    expect(catalog.completeness).toEqual({ prices: true, discounts: true });
    expect(
      catalog.items.map((item) => [item.sku, item.variant, item.size, item.unitPricePaise]),
    ).toEqual([
      [COFFEE, 'std', '200 g', 24000],
      [RICE, 'std', '5 kg', 40000],
      [BREAD, 'std', '400 g', 10000],
      [TEA, 'std', '250 g', 16000],
      [FILTER_COFFEE, 'std', '200 g', 26000],
    ]);
    expect(catalog.offers.map((offer) => [offer.sku, offer.kind, offer.discountPaise])).toEqual([
      [RICE, 'fixedLineDiscount', 4000],
    ]);
    expect(catalog.sampleLines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 1],
      [TEA, 1],
    ]);
    expect(catalog.item(RICE)?.unitPricePaise).toBe(40000);
    expect(catalog.offerFor(RICE)?.discountPaise).toBe(4000);
    expect(catalog.offerFor(TEA)).toBeNull();
    expect(catalog.item('XYZ')).toBeNull();
  });

  test.each(['USD', 'EUR'])(
    '[T03] a fixture priced in %s is refused as an unsupported currency, so no amount is ever reported from it',
    (currency) => {
      expect(refusalOf(createCatalog({ ...fixture, currency }), `A fixture in ${currency}`)).toBe(
        'unsupportedCurrency',
      );
    },
  );

  test.each([
    { prices: true, discounts: true },
    { prices: true, discounts: false },
    { prices: false, discounts: true },
    { prices: false, discounts: false },
  ])(
    '[T03] the catalog reports completeness exactly as the fixture states it (prices $prices, discounts $discounts)',
    (completeness) => {
      const catalog = unwrap(
        createCatalog({ ...fixture, completeness }),
        'A fixture with its completeness flags',
      );

      expect(catalog.completeness).toEqual(completeness);
      expect(catalog.currency).toBe('INR');
    },
  );

  const invalidFixtures: readonly {
    readonly label: string;
    readonly change: (copy: Fixture) => void;
  }[] = [
    {
      label: 'a negative unit price',
      change: (copy) => {
        must(copy.catalog[0], 'an item').unitPricePaise = -24000;
      },
    },
    {
      label: 'a unit price that is not a whole number of paise',
      change: (copy) => {
        must(copy.catalog[0], 'an item').unitPricePaise = 24000.5;
      },
    },
    {
      label: 'a negative offer discount',
      change: (copy) => {
        must(copy.offers[0], 'an offer').discountPaise = -4000;
      },
    },
    {
      label: 'an offer discount that is not a whole number of paise',
      change: (copy) => {
        must(copy.offers[0], 'an offer').discountPaise = 4000.5;
      },
    },
    {
      label: 'a sample quantity of 1.5',
      change: (copy) => {
        must(copy.sampleLines[0], 'a sample line').quantity = 1.5;
      },
    },
    {
      label: 'a sample quantity of -1',
      change: (copy) => {
        must(copy.sampleLines[0], 'a sample line').quantity = -1;
      },
    },
    {
      label: 'a sample quantity of 100',
      change: (copy) => {
        must(copy.sampleLines[0], 'a sample line').quantity = 100;
      },
    },
    {
      label: 'a sample line for an unknown SKU',
      change: (copy) => {
        must(copy.sampleLines[0], 'a sample line').sku = 'XYZ';
      },
    },
  ];

  test.each(invalidFixtures)('[T03] a fixture with $label is refused', ({ label, change }) => {
    expect(refusalOf(createCatalog(fixtureWith(change)), `A fixture with ${label}`)).toBe(
      'invalidFixture',
    );
  });

  test.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'a number', value: 42 },
    { label: 'a string', value: 'basket' },
    { label: 'an array', value: [] },
    { label: 'an empty object', value: {} },
  ])('[T03] $label is refused as a fixture without throwing', ({ value }) => {
    expect(refusalOf(createCatalog(value), 'Input that is not a fixture')).toBe('invalidFixture');
  });
});
