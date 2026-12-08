import type { CreateExecutor, CreateLedger, CreateSerialQueue } from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`executor.${name} is not built yet.`);
  };
}

export const createSerialQueue: CreateSerialQueue = notBuilt('createSerialQueue');
export const createLedger: CreateLedger = notBuilt('createLedger');
export const createExecutor: CreateExecutor = notBuilt('createExecutor');
