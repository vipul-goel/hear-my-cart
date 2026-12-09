import { createExecutor, createLedger, createSerialQueue } from '@hear-my-cart/domain/executor';
import { createIdSource } from '@hear-my-cart/domain/kernel';

import type { CreateRegisterCore, RegisterCore, RegisterCoreDeps } from '../ports.js';
import { createRequestsCore } from '../requests/index.js';
import { createStoreCore } from '../store/index.js';
import { createCashierAdapter } from './adapter.js';
import { createRegisterPort } from './register-port.js';

/**
 * Builds the basket store, the request service and the cashier adapter together. They share one
 * serial queue per basket generation and one command ledger; the one executor over that queue,
 * that ledger and the register port is held by the cashier adapter alone. Building draws nothing
 * from the random source and writes no log line.
 */
export const createRegisterCore: CreateRegisterCore = (deps: RegisterCoreDeps): RegisterCore => {
  const { bus, catalog, clock, config, faults, logger, pairing, random, scheduler } = deps;
  const ids = createIdSource(random);
  const queue = createSerialQueue();
  const ledger = createLedger();

  const store = createStoreCore({ config, logger, clock, scheduler, random, bus, ids });
  const requests = createRequestsCore({
    store,
    catalog,
    queue,
    commandRecord: (commandId) => ledger.get(commandId),
    logger,
  });
  store.connect({
    deadline: (timer) => {
      requests.deadline(timer);
    },
    sourceLive: (lane) => {
      requests.reconcileLane(lane);
    },
  });

  const port = createRegisterPort({ store, catalog, scheduler, faults });
  const executor = createExecutor({ port, queue, ledger });
  const cashier = createCashierAdapter({
    store,
    requests,
    executor,
    queue,
    pairing,
    scheduler,
    faults,
    ids,
    logger,
  });

  return Object.freeze({ store: store.port, requests: requests.port, cashier });
};
