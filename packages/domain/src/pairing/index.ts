import type { CallPairingOf, CreatePairingBook, ReducePairing } from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`pairing.${name} is not built yet.`);
  };
}

export const createPairingBook: CreatePairingBook = notBuilt('createPairingBook');
export const reducePairing: ReducePairing = notBuilt('reducePairing');
export const callPairingOf: CallPairingOf = notBuilt('callPairingOf');
