import { FixtureSchema, type Fixture } from '@hear-my-cart/contracts';
import { multiplyPaise, sumPaise, toPaise, type Paise } from '@hear-my-cart/domain/money';

import type { IntentCandidateInput } from '../../../ai/index.js';
import { probeAmountUnavailable, probeSampleTotal } from '../../templates/index.js';

/*
 * The sample bill of the test call, read from the demo fixture. Everything here is a pure
 * function of the fixture value it is given: nothing is cached, nothing is read from elsewhere.
 */

/** The total of the sample bill, or the fact that it cannot be given. Never a guessed zero. */
export type SampleTotal =
  { readonly available: true; readonly total: Paise } | { readonly available: false };

/** How the test call names a catalog item to the language service: its sku and variant. */
export interface SampleItemKey {
  readonly sku: string;
  readonly variant: string;
}

const UNAVAILABLE: SampleTotal = Object.freeze({ available: false });

function itemKey(item: SampleItemKey): string {
  return `${item.sku}\u0000${item.variant}`;
}

function parse(fixture: unknown): Fixture | null {
  const parsed = FixtureSchema.safeParse(fixture);
  return parsed.success ? parsed.data : null;
}

/**
 * The total of the sample lines at catalog prices: for each line, the unit price times the
 * quantity, summed. No offer is applied, because the sample bill starts without discounts. Any
 * failure gives "not available": a fixture that does not parse or says its prices are incomplete,
 * a line whose item is not in the catalog, or an amount the money functions refuse.
 */
export function sampleTotal(fixture: unknown): SampleTotal {
  const data = parse(fixture);
  if (data === null || !data.completeness.prices) return UNAVAILABLE;

  const prices = new Map<string, number>();
  for (const item of data.catalog) prices.set(itemKey(item), item.unitPricePaise);

  const amounts: Paise[] = [];
  for (const line of data.sampleLines) {
    const price = prices.get(itemKey(line));
    if (price === undefined) return UNAVAILABLE;
    const unit = toPaise(price);
    if (!unit.ok) return UNAVAILABLE;
    const amount = multiplyPaise(unit.value, line.quantity);
    if (!amount.ok) return UNAVAILABLE;
    amounts.push(amount.value);
  }
  const total = sumPaise(amounts);
  return total.ok ? Object.freeze({ available: true, total: total.value }) : UNAVAILABLE;
}

/** The spoken line for the sample total: the amount in words, or that it is not available. */
export function sampleTotalLine(fixture: unknown): string {
  const total = sampleTotal(fixture);
  return total.available ? probeSampleTotal(total.total) : probeAmountUnavailable();
}

/**
 * The catalog items the caller may mean, in catalog order, each under its sku and variant and
 * labelled with its catalog name. A fixture that does not parse gives none.
 */
export function sampleCandidates(fixture: unknown): readonly IntentCandidateInput<SampleItemKey>[] {
  const data = parse(fixture);
  if (data === null) return Object.freeze([]);
  return Object.freeze(
    data.catalog.map((item) =>
      Object.freeze({
        key: Object.freeze({ sku: item.sku, variant: item.variant }),
        label: item.name,
      }),
    ),
  );
}
