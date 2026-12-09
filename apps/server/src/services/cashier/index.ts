import type {
  BasketStore,
  CashierAdapter,
  CreateRegisterCore,
  RegisterCore,
  RequestService,
} from '../ports.js';

function missing(): never {
  throw new Error('The register services are not built yet.');
}

/**
 * Builds the basket store, the request service and the cashier adapter together: they share one
 * serial queue per basket generation and one command ledger. Stand-in: they can be created, and
 * every method throws.
 */
export const createRegisterCore: CreateRegisterCore = () => {
  const store: BasketStore = {
    openLane: missing,
    hasLane: missing,
    current: missing,
    snapshot: missing,
    closeLane: missing,
  };
  const requests: RequestService = {
    openRequest: missing,
    request: missing,
    openCards: missing,
    draft: missing,
    discardDraft: missing,
    submit: missing,
    withdraw: missing,
    callEnded: missing,
  };
  const cashier: CashierAdapter = { act: missing };
  const core: RegisterCore = {
    store: Object.freeze(store),
    requests: Object.freeze(requests),
    cashier: Object.freeze(cashier),
  };
  return Object.freeze(core);
};
