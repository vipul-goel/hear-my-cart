import { FixtureSchema, type FixtureCatalogItem } from '@hear-my-cart/contracts';

import basketFixture from '../../../fixtures/basket.json' with { type: 'json' };

/*
 * The demo data the register tests expect, read from fixtures/basket.json, so that every expected
 * label and amount comes from the fixture and none is guessed.
 */

const fixture = FixtureSchema.parse(basketFixture);

/** One catalog item as the tests name it. */
export interface DemoItem {
  readonly sku: string;
  readonly variant: string;
  /** The item name, for example "Instant coffee". */
  readonly name: string;
  /** The size label, for example "200 g". */
  readonly size: string;
  /** Name and size as the register labels an item, for example "Instant coffee, 200 g". */
  readonly label: string;
  readonly unitPricePaise: number;
  /** The fixture's fixed line discount for the item, or null. */
  readonly offerDiscountPaise: number | null;
  /** The quantity the sample lines start with, or 0 when the item is not a sample line. */
  readonly sampleQuantity: number;
}

function demoItem(item: FixtureCatalogItem): DemoItem {
  const offer = fixture.offers.find(
    (each) => each.sku === item.sku && each.variant === item.variant,
  );
  const sample = fixture.sampleLines.find(
    (line) => line.sku === item.sku && line.variant === item.variant,
  );
  return {
    sku: item.sku,
    variant: item.variant,
    name: item.name,
    size: item.size,
    label: `${item.name}, ${item.size}`,
    unitPricePaise: item.unitPricePaise,
    offerDiscountPaise: offer?.discountPaise ?? null,
    sampleQuantity: sample?.quantity ?? 0,
  };
}

function itemOf(sku: string): DemoItem {
  const item = fixture.catalog.find((each) => each.sku === sku);
  if (item === undefined) throw new Error(`The demo catalog has no item ${sku}.`);
  return demoItem(item);
}

/** The demo catalog's items by role in the tests. */
export const ITEMS = Object.freeze({
  /** Instant coffee: two in the sample. */
  coffee: itemOf('COF-I'),
  /** Rice: one in the sample, with the fixture's fixed offer. */
  rice: itemOf('RIC'),
  /** Bread: one in the sample. */
  bread: itemOf('BRD'),
  /** Tea: one in the sample. */
  tea: itemOf('TEA'),
  /** Filter coffee: in the catalog, not in the sample. */
  filterCoffee: itemOf('COF-F'),
});

/** Every catalog item, in catalog order: the order of the scan buttons. */
export const CATALOG: readonly DemoItem[] = Object.freeze(fixture.catalog.map(demoItem));

/** The items the sample lines load, in sample order. */
export const SAMPLE_ITEMS: readonly DemoItem[] = Object.freeze(
  fixture.sampleLines.map((line) => itemOf(line.sku)),
);

function initialTotalPaise(): number {
  const initial = fixture.checkpoints.coffeeFirst[0];
  if (initial === undefined) throw new Error('The fixture has no initial checkpoint.');
  return initial.totalPaise;
}

/** The sample basket's total in paise: the fixture's initial checkpoint (114000). */
export const SAMPLE_TOTAL_PAISE = initialTotalPaise();

/**
 * An amount of whole paise as the register shows money: rupees with Indian digit grouping and two
 * digits of paise, for example 114000 paise is "₹1,140.00". The test's own expectation, written
 * from the register's display rule, not taken from the page's code.
 */
export function rupees(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new RangeError('An amount is a whole, non-negative number of paise.');
  }
  const rupeesPart = String(Math.floor(paise / 100));
  const paisePart = String(paise % 100).padStart(2, '0');
  const lastThree = rupeesPart.slice(-3);
  const leading = rupeesPart.slice(0, -3);
  const grouped =
    leading === '' ? lastThree : `${leading.replace(/\B(?=(?:\d{2})+$)/g, ',')},${lastThree}`;
  return `₹${grouped}.${paisePart}`;
}
