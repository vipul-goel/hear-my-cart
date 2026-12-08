/**
 * Catalog: the demo store's items, offers and sample lines, built once from the fixture.
 *
 * Rules the implementation keeps:
 * - `createCatalog` checks its input with the contracts fixture schema and returns a refusal for
 *   anything else; it never throws for bad input. A currency other than INR is
 *   `unsupportedCurrency`; any other problem is `invalidFixture`.
 * - Every SKU, variant and size must also pass the record schemas (`SkuSchema`, `VariantSchema`,
 *   `SizeLabelSchema`), so any line built from the catalog is a valid `Line`; a fixture that fails
 *   them is `invalidFixture`.
 * - Amounts become branded `Paise` through the money module; nothing is rounded or coerced.
 * - The variant is always `STANDARD_VARIANT`. A scan names the SKU only.
 * - Items, offers and sample lines keep fixture order. The result is deeply frozen.
 * - `completeness` is reported exactly as the fixture states it. A caller treats incomplete
 *   prices or discounts as unavailable, never as zero.
 * - Lookups return null for an unknown SKU or variant, never a default item.
 */
import type { Sku, SizeLabel, Variant } from '@hear-my-cart/contracts';
import type { Result } from '../kernel/index.js';
import type { Paise } from '../money/index.js';

/** The only variant in the demo catalog. Lines aggregate by SKU and this variant. */
export const STANDARD_VARIANT: Variant = 'std';

/** Why a fixture could not become a catalog. */
export type CatalogError = 'invalidFixture' | 'unsupportedCurrency';

export interface CatalogItem {
  readonly sku: Sku;
  readonly variant: Variant;
  /** The name the register shows, for example "Instant coffee". */
  readonly name: string;
  /** The name the call speaks. */
  readonly spokenName: string;
  readonly size: SizeLabel;
  /** The counting unit, singular and plural, for example "packet" and "packets". */
  readonly unit: string;
  readonly unitPlural: string;
  readonly unitPricePaise: Paise;
}

/** A fixed line discount the cashier can apply once to an eligible line. */
export interface CatalogOffer {
  readonly offerId: string;
  readonly sku: Sku;
  readonly variant: Variant;
  readonly kind: 'fixedLineDiscount';
  readonly spokenName: string;
  readonly discountPaise: Paise;
}

/** One line of the sample basket: an item and its starting quantity (1 to 99). */
export interface SampleLine {
  readonly sku: Sku;
  readonly variant: Variant;
  readonly quantity: number;
}

export interface Catalog {
  readonly store: { readonly id: string; readonly name: string };
  readonly currency: 'INR';
  readonly completeness: { readonly prices: boolean; readonly discounts: boolean };
  readonly items: readonly CatalogItem[];
  readonly offers: readonly CatalogOffer[];
  readonly sampleLines: readonly SampleLine[];
  /** The item for a SKU and variant (default `STANDARD_VARIANT`), or null. */
  item(sku: Sku, variant?: Variant): CatalogItem | null;
  /** The offer for a SKU and variant (default `STANDARD_VARIANT`), or null when it has none. */
  offerFor(sku: Sku, variant?: Variant): CatalogOffer | null;
}

/** Builds the catalog from fixture data of unknown shape, such as parsed `fixtures/basket.json`. */
export type CreateCatalog = (fixture: unknown) => Result<Catalog, CatalogError>;
