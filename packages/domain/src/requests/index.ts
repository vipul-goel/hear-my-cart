import type {
  CardFor,
  CreateRequestBook,
  FindRequest,
  MeetsRequest,
  ReduceRequests,
} from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`requests.${name} is not built yet.`);
  };
}

export const createRequestBook: CreateRequestBook = notBuilt('createRequestBook');
export const reduceRequests: ReduceRequests = notBuilt('reduceRequests');
export const cardFor: CardFor = notBuilt('cardFor');
export const meetsRequest: MeetsRequest = notBuilt('meetsRequest');
export const findRequest: FindRequest = notBuilt('findRequest');
