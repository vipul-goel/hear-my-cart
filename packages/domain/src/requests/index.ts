import type {
  CardFor,
  CheckCodeIssue,
  CreateRequestBook,
  FindRequest,
  MeetsAddition,
  MeetsRequest,
  ReduceRequests,
} from './api.js';
import { cardOf, meetsAddedItem, meetsTarget } from './cards.js';
import { codeIssueCheck, findEntry, newBook, reduce } from './reducer.js';

export * from './api.js';
export {
  isAddItemDraftEntry,
  isAddItemEntry,
  isLineBoundDraftEntry,
  isLineBoundEntry,
  isLineDraftEntry,
  isLineRequestEntry,
  isLineTopicDraftEntry,
  isLineTopicEntry,
  isPlainTopicDraftEntry,
  isPlainTopicEntry,
} from './entries.js';

export const createRequestBook: CreateRequestBook = newBook;
export const reduceRequests: ReduceRequests = reduce;
export const cardFor: CardFor = cardOf;
export const meetsRequest: MeetsRequest = meetsTarget;
export const meetsAddition: MeetsAddition = meetsAddedItem;
export const findRequest: FindRequest = findEntry;
export const checkCodeIssue: CheckCodeIssue = codeIssueCheck;
