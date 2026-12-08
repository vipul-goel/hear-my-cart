import {
  FixtureSchema,
  SizeLabelSchema,
  SkuSchema,
  VariantSchema,
  type Fixture,
  type Sku,
  type Variant,
} from '@hear-my-cart/contracts';
import { err, ok, type Result } from '../kernel/index.js';
import { toPaise } from '../money/index.js';
import {
  STANDARD_VARIANT,
  type Catalog,
  type CatalogError,
  type CatalogItem,
  type CatalogOffer,
  type CreateCatalog,
  type SampleLine,
} from './api.js';

const isSku = (value: string): boolean => SkuSchema.safeParse(value).success;
const isStandardVariant = (value: string): boolean =>
  value === STANDARD_VARIANT && VariantSchema.safeParse(value).success;
const isSizeLabel = (value: string): boolean => SizeLabelSchema.safeParse(value).success;

/**
 * Builds the catalog from a fixture that passed the fixture schema. Every SKU, variant and size
 * must also pass the record schemas, so that any line built from the catalog is a valid `Line`.
 */
function buildCatalog(fixture: Fixture): Result<Catalog, CatalogError> {
  const items: CatalogItem[] = [];
  for (const entry of fixture.catalog) {
    const unitPrice = toPaise(entry.unitPricePaise);
    if (
      !unitPrice.ok ||
      !isSku(entry.sku) ||
      !isStandardVariant(entry.variant) ||
      !isSizeLabel(entry.size)
    ) {
      return err('invalidFixture');
    }
    const item: CatalogItem = {
      sku: entry.sku,
      variant: entry.variant,
      name: entry.name,
      spokenName: entry.spokenName,
      size: entry.size,
      unit: entry.unit,
      unitPlural: entry.unitPlural,
      unitPricePaise: unitPrice.value,
    };
    items.push(Object.freeze(item));
  }

  const offers: CatalogOffer[] = [];
  for (const entry of fixture.offers) {
    const discount = toPaise(entry.discountPaise);
    if (!discount.ok || !isSku(entry.sku) || !isStandardVariant(entry.variant)) {
      return err('invalidFixture');
    }
    const offer: CatalogOffer = {
      offerId: entry.offerId,
      sku: entry.sku,
      variant: entry.variant,
      kind: entry.kind,
      spokenName: entry.spokenName,
      discountPaise: discount.value,
    };
    offers.push(Object.freeze(offer));
  }

  const sampleLines: SampleLine[] = [];
  for (const entry of fixture.sampleLines) {
    if (!isSku(entry.sku) || !isStandardVariant(entry.variant)) return err('invalidFixture');
    const line: SampleLine = { sku: entry.sku, variant: entry.variant, quantity: entry.quantity };
    sampleLines.push(Object.freeze(line));
  }

  // Lookups compare SKU and variant exactly; anything else, including a missing variant on an
  // item that has one, finds nothing.
  const item = (sku: Sku, variant: Variant = STANDARD_VARIANT): CatalogItem | null =>
    items.find((entry) => entry.sku === sku && entry.variant === variant) ?? null;
  const offerFor = (sku: Sku, variant: Variant = STANDARD_VARIANT): CatalogOffer | null =>
    offers.find((entry) => entry.sku === sku && entry.variant === variant) ?? null;

  const catalog: Catalog = {
    store: Object.freeze({ id: fixture.store.id, name: fixture.store.name }),
    currency: fixture.currency,
    completeness: Object.freeze({
      prices: fixture.completeness.prices,
      discounts: fixture.completeness.discounts,
    }),
    items: Object.freeze(items),
    offers: Object.freeze(offers),
    sampleLines: Object.freeze(sampleLines),
    item: Object.freeze(item),
    offerFor: Object.freeze(offerFor),
  };
  return ok(Object.freeze(catalog));
}

/**
 * True when the input names a currency other than INR and would build a catalog, record schemas
 * included, if it named INR instead. A fixture with any other problem is `invalidFixture`.
 */
function onlyTheCurrencyIsUnsupported(input: unknown): boolean {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const { currency } = input as { readonly currency?: unknown };
  if (typeof currency !== 'string' || currency === 'INR') return false;
  const inRupees = FixtureSchema.safeParse({ ...input, currency: 'INR' });
  return inRupees.success && buildCatalog(inRupees.data).ok;
}

/**
 * Reads input of unknown shape as a fixture. Input that cannot even be read, such as an object
 * whose properties throw when read, is `invalidFixture` like any other bad input: this never
 * throws.
 */
function readFixture(input: unknown): Result<Fixture, CatalogError> {
  try {
    const parsed = FixtureSchema.safeParse(input);
    if (parsed.success) return ok(parsed.data);
    return err(onlyTheCurrencyIsUnsupported(input) ? 'unsupportedCurrency' : 'invalidFixture');
  } catch {
    return err('invalidFixture');
  }
}

export const createCatalog: CreateCatalog = (fixture) => {
  const read = readFixture(fixture);
  return read.ok ? buildCatalog(read.value) : read;
};
