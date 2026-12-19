import { createSerialQueue } from '@hear-my-cart/domain/executor';
import { createIdSource } from '@hear-my-cart/domain/kernel';

import type { CreateRegisterCore, RegisterCore, RegisterCoreDeps } from '../ports.js';
import { createRequestsCore } from '../requests/index.js';
import { createStoreCore } from '../store/index.js';
import { createCashierAdapter } from './adapter.js';
import { createLaneCommands } from './lane-commands.js';
import { createRegisterPort } from './register-port.js';

/**
 * Builds the basket store, the request service and the cashier adapter together. The request
 * service and the cashier adapter share one serial queue per basket generation. An open lane gets
 * a command ledger and an executor of its own at its first register command, over that queue and
 * the core's one register port, which writes to the store's baskets (./lane-commands.ts). The
 * cashier adapter alone hands commands to the executors, the request service reads a command's
 * record from its lane's ledger, and the store tells the core when a lane closes, so that the
 * lane's records are forgotten with the rest of the lane. Building draws nothing from the random
 * source and writes no log line.
 */
export const createRegisterCore: CreateRegisterCore = (deps: RegisterCoreDeps): RegisterCore => {
  const { bus, catalog, clock, config, faults, logger, pairing, random, scheduler } = deps;
  const { mode = 'staffed' } = deps;
  const ids = createIdSource(random);
  const queue = createSerialQueue();

  const store = createStoreCore({ config, logger, clock, scheduler, random, bus, ids, mode });
  const port = createRegisterPort({ store, catalog, scheduler, faults });
  const commands = createLaneCommands({ port, queue });
  const requests = createRequestsCore({
    store,
    catalog,
    queue,
    commandRecord: (commandId, lane) => commands.recorded(lane, commandId),
    logger,
  });
  store.connect({
    deadline: (timer) => {
      requests.deadline(timer);
    },
    sourceLive: (lane) => {
      requests.reconcileLane(lane);
    },
    laneClosed: (lane) => {
      commands.forget(lane);
    },
  });

  const cashier = createCashierAdapter({
    store,
    requests,
    commands,
    queue,
    pairing,
    scheduler,
    faults,
    ids,
    logger,
  });

  return Object.freeze({ store: store.port, requests: requests.port, cashier });
};
