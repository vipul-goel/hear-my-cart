import type { CallPairingOf, CreatePairingBook, ReducePairing } from './api.js';
import { callPairingOfBook, createBook, reduce } from './reducer.js';

export * from './api.js';

export const createPairingBook: CreatePairingBook = createBook;
export const reducePairing: ReducePairing = reduce;
export const callPairingOf: CallPairingOf = callPairingOfBook;
