import type { CreateDraftFacade } from '../facade.js';

/**
 * The draft facade of one call: drafts in the request book, which nothing on the register reads.
 * Not built yet: building one throws.
 */
export const createDraftFacade: CreateDraftFacade = () => {
  throw new Error('The draft facade is not built yet.');
};
