import type {
  CardFor,
  CreateRequestBook,
  FindRequest,
  MeetsRequest,
  ReduceRequests,
} from './api.js';
import { cardOf, meetsTarget } from './cards.js';
import { findEntry, newBook, reduce } from './reducer.js';

export * from './api.js';

export const createRequestBook: CreateRequestBook = newBook;
export const reduceRequests: ReduceRequests = reduce;
export const cardFor: CardFor = cardOf;
export const meetsRequest: MeetsRequest = meetsTarget;
export const findRequest: FindRequest = findEntry;
