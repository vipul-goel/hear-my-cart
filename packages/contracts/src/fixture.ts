import { z } from 'zod';

const paise = z.number().int().safe();
const positivePaise = paise.positive();
const nonNegativePaise = paise.nonnegative();
const text = z.string().min(1);

export const FixtureStoreSchema = z.strictObject({
  id: text,
  name: text,
});
export type FixtureStore = z.infer<typeof FixtureStoreSchema>;

export const FixtureCompletenessSchema = z.strictObject({
  prices: z.boolean(),
  discounts: z.boolean(),
});
export type FixtureCompleteness = z.infer<typeof FixtureCompletenessSchema>;

export const FixtureCatalogItemSchema = z.strictObject({
  sku: text,
  variant: z.literal('std'),
  name: text,
  spokenName: text,
  size: text,
  unit: text,
  unitPlural: text,
  unitPricePaise: positivePaise,
});
export type FixtureCatalogItem = z.infer<typeof FixtureCatalogItemSchema>;

export const FixtureOfferSchema = z.strictObject({
  offerId: text,
  sku: text,
  variant: z.literal('std'),
  kind: z.literal('fixedLineDiscount'),
  spokenName: text,
  discountPaise: positivePaise,
});
export type FixtureOffer = z.infer<typeof FixtureOfferSchema>;

export const FixtureSampleLineSchema = z.strictObject({
  sku: text,
  variant: z.literal('std'),
  quantity: z.number().int().min(1).max(99),
});
export type FixtureSampleLine = z.infer<typeof FixtureSampleLineSchema>;

export const FixtureCheckpointSchema = z.strictObject({
  label: text,
  instantCoffeeQuantity: z.number().int().min(0).max(99),
  riceDiscountPaise: nonNegativePaise,
  totalPaise: nonNegativePaise,
});
export type FixtureCheckpoint = z.infer<typeof FixtureCheckpointSchema>;

export const FixtureCheckpointsSchema = z.strictObject({
  coffeeFirst: z.array(FixtureCheckpointSchema),
  riceFirst: z.array(FixtureCheckpointSchema),
});
export type FixtureCheckpoints = z.infer<typeof FixtureCheckpointsSchema>;

const key = (item: { sku: string; variant: string }): string => `${item.sku}\u0000${item.variant}`;

export const FixtureSchema = z
  .strictObject({
    store: FixtureStoreSchema,
    currency: z.literal('INR'),
    completeness: FixtureCompletenessSchema,
    catalog: z.array(FixtureCatalogItemSchema),
    offers: z.array(FixtureOfferSchema),
    sampleLines: z.array(FixtureSampleLineSchema),
    checkpoints: FixtureCheckpointsSchema,
  })
  .superRefine((data, ctx) => {
    const prices = new Map<string, number>();
    data.catalog.forEach((item, index) => {
      const k = key(item);
      if (prices.has(k)) {
        ctx.addIssue({
          code: 'custom',
          path: ['catalog', index],
          message: 'duplicate sku and variant in catalog',
        });
      }
      prices.set(k, item.unitPricePaise);
    });

    const seenLines = new Set<string>();
    data.sampleLines.forEach((line, index) => {
      const k = key(line);
      if (!prices.has(k)) {
        ctx.addIssue({
          code: 'custom',
          path: ['sampleLines', index],
          message: 'sample line refers to an item that is not in the catalog',
        });
      }
      if (seenLines.has(k)) {
        ctx.addIssue({
          code: 'custom',
          path: ['sampleLines', index],
          message: 'more than one sample line for the same sku and variant',
        });
      }
      seenLines.add(k);
    });

    const seenOffers = new Set<string>();
    data.offers.forEach((offer, index) => {
      const k = key(offer);
      const price = prices.get(k);
      if (price === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['offers', index],
          message: 'offer refers to an item that is not in the catalog',
        });
      } else if (offer.discountPaise > price) {
        ctx.addIssue({
          code: 'custom',
          path: ['offers', index, 'discountPaise'],
          message: 'offer discount is more than the unit price',
        });
      }
      if (seenOffers.has(k)) {
        ctx.addIssue({
          code: 'custom',
          path: ['offers', index],
          message: 'more than one offer for the same sku and variant',
        });
      }
      seenOffers.add(k);
    });
  });
export type Fixture = z.infer<typeof FixtureSchema>;
