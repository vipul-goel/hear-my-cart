import type {
  CardFor,
  CheckCodeIssue,
  CreateRequestBook,
  FindRequest,
  MeetsRequest,
  ReduceRequests,
} from './api.js';
import { cardOf, meetsTarget } from './cards.js';
import { codeIssueCheck, findEntry, newBook, reduce } from './reducer.js';

export * from './api.js';

export const createRequestBook: CreateRequestBook = newBook;
export const reduceRequests: ReduceRequests = reduce;
export const cardFor: CardFor = cardOf;
export const meetsRequest: MeetsRequest = meetsTarget;
export const findRequest: FindRequest = findEntry;
export const checkCodeIssue: CheckCodeIssue = codeIssueCheck;
