import type { Line, RegisterCatalogItem } from '@hear-my-cart/contracts';

/** The SKU and variant that name a catalog item. */
type ItemKey = Pick<Line, 'sku' | 'variant'>;

/** The catalog item with this SKU and variant, or undefined when the catalog does not list it. */
export function catalogItemFor(
  catalog: readonly RegisterCatalogItem[],
  key: ItemKey,
): RegisterCatalogItem | undefined {
  return catalog.find((item) => item.sku === key.sku && item.variant === key.variant);
}

/** How controls and messages name an item: its name and size, for example "Rice, 5 kg". */
export function itemLabel(name: string, size: string): string {
  return `${name}, ${size}`;
}

/**
 * A line's item name, from the catalog by SKU and variant. A line whose item the catalog does not
 * list is named by its SKU, so that no name is guessed.
 */
export function lineItemName(catalog: readonly RegisterCatalogItem[], line: ItemKey): string {
  return catalogItemFor(catalog, line)?.name ?? line.sku;
}

/** A line's item name and size, for example "Rice, 5 kg". */
export function lineLabel(
  catalog: readonly RegisterCatalogItem[],
  line: Pick<Line, 'sku' | 'variant' | 'size'>,
): string {
  return itemLabel(lineItemName(catalog, line), line.size);
}
