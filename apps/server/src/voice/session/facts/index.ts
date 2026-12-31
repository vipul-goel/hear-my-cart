/*
 * The record of a call's spoken facts. `types.ts` is its contract, `record.ts` the record, `told.ts`
 * works out whether what was said still holds, and `stated.ts` is what a line tells the record
 * about its own words (`Utterance.states`).
 */
export { createSpokenFacts } from './record.js';
export { onceEach, statedByOpen, statedByStatus, statedFrom } from './stated.js';
export type {
  CreateSpokenFacts,
  FactsSession,
  SaidLine,
  SpokenFacts,
  SpokenFactsDeps,
  SpokenFactsWords,
} from './types.js';
