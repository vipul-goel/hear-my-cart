import type { LaneLabel } from '@hear-my-cart/contracts';
import { createCatalog, type Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope } from '@hear-my-cart/domain/effects';

import basket from '../../../../fixtures/basket.json' with { type: 'json' };
import { createEventBus } from './bus/index.js';
import { createRegisterCore } from './cashier/index.js';
import { createPairingService } from './pairing/index.js';
import type { RegisterServices, RegisterServicesDeps } from './ports.js';

/** The demo store's catalog, from the fixture bundled with the server. */
export function loadCatalog(): Catalog {
  const built = createCatalog(basket);
  if (!built.ok) throw new Error(`The bundled fixture is not a valid catalog: ${built.error}.`);
  return built.value;
}

/**
 * Builds the register's services for one app: the bus first, then pairing, then the store, the
 * request service and the cashier adapter, which drive pairing in their serial steps. Nothing is
 * shared with another app, and nothing is drawn from the random source or logged while building.
 */
export function createRegisterServices(deps: RegisterServicesDeps): RegisterServices {
  const { faults, ...shared } = deps;
  const catalog = loadCatalog();
  const bus = createEventBus(shared);
  const pairing = createPairingService({ ...shared, bus });
  const { store, requests, cashier } = createRegisterCore({
    ...shared,
    catalog,
    bus,
    pairing,
    faults,
  });

  return Object.freeze({
    catalog,
    bus,
    store,
    requests,
    pairing,
    cashier,
    faults,
    openLane: (lane: LaneLabel): BasketScope => {
      const scope = store.openLane(lane);
      const opened = pairing.laneOpened(lane, scope);
      if (!opened.ok) throw new Error(`Pairing refused a new lane: ${opened.error}.`);
      return scope;
    },
    closeLane: (lane: LaneLabel): void => {
      // A lane pairing does not know is refused, and there is nothing to close there.
      pairing.laneClosed(lane);
      store.closeLane(lane);
    },
  });
}
