import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import basket from '../../../../fixtures/basket.json' with { type: 'json' };
import { createSystemClock, createSystemScheduler } from '../app.js';
import { loadConfig } from '../config/index.js';
import { createLineCapture, createLogger } from '../logging/index.js';
import { createFaultSwitch } from './faults.js';
import { createRegisterServices, loadCatalog } from './register-services.js';

function deps() {
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected a configuration');
  const capture = createLineCapture();
  return {
    capture,
    shared: {
      config: loaded.config,
      logger: createLogger({ destination: capture.destination }),
      clock: createSystemClock(),
      scheduler: createSystemScheduler(),
    },
  };
}

describe('[F10] register services', () => {
  it('[F10] the catalog is the bundled fixture, in fixture order', () => {
    const catalog = loadCatalog();
    expect(catalog.items.map((item) => item.sku)).toEqual(basket.catalog.map((item) => item.sku));
    expect(catalog.store).toEqual(basket.store);
  });

  it('[F10] building the services draws no random value and writes no log line', () => {
    const { capture, shared } = deps();
    let draws = 0;
    const inner = createSeededRandom(9);
    const random = {
      nextUint32: () => {
        draws += 1;
        return inner.nextUint32();
      },
      nextInt: (maxExclusive: number) => {
        draws += 1;
        return inner.nextInt(maxExclusive);
      },
    };
    createRegisterServices({ ...shared, random, faults: null });
    expect(draws).toBe(0);
    expect(capture.records()).toEqual([]);
  });

  it('[T08] the services carry the fault switch they were given, or none', () => {
    const { shared } = deps();
    const faults = createFaultSwitch();
    const random = createSeededRandom(1);
    expect(createRegisterServices({ ...shared, random, faults }).faults).toBe(faults);
    expect(createRegisterServices({ ...shared, random, faults: null }).faults).toBeNull();
  });

  it('[F10] the services object is frozen', () => {
    const { shared } = deps();
    const services = createRegisterServices({
      ...shared,
      random: createSeededRandom(2),
      faults: null,
    });
    expect(Object.isFrozen(services)).toBe(true);
  });
});
