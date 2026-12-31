/*
 * The list that the simulated cashier of a solo demo scans, against the sample of the store's own
 * file: scanned item by item onto the empty bill of a real demo, it makes that very bill.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { callHandle, serviceDeps } from '../services/bus/test-support.js';
import { loadCatalog } from '../services/register-services.js';
import { openSoloRegister } from './register.js';
import { SOLO_SCANS } from './scan-list.js';

interface SampleLine {
  readonly sku: string;
  readonly variant: string;
  readonly quantity: number;
}
const { sampleLines } = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../../fixtures/basket.json', import.meta.url)),
    'utf8',
  ),
) as { readonly sampleLines: readonly SampleLine[] };

describe('[F06] the list of the simulated cashier', () => {
  it('[F06] it is instant coffee, rice, instant coffee, bread and tea, in this order, for every demo', () => {
    expect(SOLO_SCANS).toEqual(['COF-I', 'RIC', 'COF-I', 'BRD', 'TEA']);
    expect(Object.isFrozen(SOLO_SCANS)).toBe(true);
  });

  it('[T02] scanned onto an empty bill, it makes exactly the lines of the sample, ₹1,140', async () => {
    const register = openSoloRegister({
      ...serviceDeps().deps,
      catalog: loadCatalog(),
      call: callHandle('callera'),
    });
    const { authority, scope } = register;
    expect(register.snapshot()?.basket).toMatchObject({ lines: [], totalPaise: 0 });
    for (const sku of SOLO_SCANS) {
      const scan = { type: 'Scan', generation: scope.generation, sku } as const;
      expect(await authority.act(authority.capability, scan)).toEqual({ outcome: 'applied' });
    }
    const basket = register.snapshot()?.basket;
    expect(
      basket?.lines.map(({ sku, variant, quantity }) => ({ sku, variant, quantity })),
    ).toEqual(sampleLines);
    expect(basket?.totalPaise).toBe(114_000);
  });
});
