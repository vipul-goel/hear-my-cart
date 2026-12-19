import { err, type Result } from '@hear-my-cart/domain/kernel';

import type { CreateSimulatedCashier, SimulatedCashierRefusal } from '../types.js';

/**
 * The simulated cashier of a solo demo. It is not built yet: it takes no card and acts on nothing,
 * so nothing ever waits for it.
 */
export const createSimulatedCashier: CreateSimulatedCashier = () =>
  Object.freeze({
    signal: (): Result<null, SimulatedCashierRefusal> => err('nothingWaiting'),
    close: (): void => undefined,
  });
