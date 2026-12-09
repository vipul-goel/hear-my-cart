// The basket store: lane state keyed by lane and basket generation (`BasketStore` in ../ports.ts).
// It is created with the request service and the cashier adapter by `createRegisterCore`.
export { createStoreCore } from './store.js';
export type {
  GenerationEntry,
  LaneEntry,
  RegisterCommandOf,
  StoreCore,
  StoreCoreDeps,
  StoreHooks,
} from './store.js';
