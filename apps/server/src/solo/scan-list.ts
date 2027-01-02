import { SkuSchema, type Sku } from '@hear-my-cart/contracts';

/**
 * What the simulated cashier of a solo demo scans, one item at a time and in this order: instant
 * coffee, rice, instant coffee, bread, tea (docs/FEATURES.md, F06, "Solo mode"). On an empty bill
 * they make the sample bill of the store's catalog, ₹1,140, in the order of its lines. Instant
 * coffee comes twice, apart from each other, so that a caller hears an item come again.
 *
 * The list is the same for every demo and never changes. It is also all that the simulated cashier
 * may scan (`authority.ts`). A unit that it has added by a request stands for the next scan of that
 * item, which is then left out (`actor/`).
 */
export const SOLO_SCANS: readonly Sku[] = Object.freeze(
  ['COF-I', 'RIC', 'COF-I', 'BRD', 'TEA'].map((sku) => SkuSchema.parse(sku)),
);
