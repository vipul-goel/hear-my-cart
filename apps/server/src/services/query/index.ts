import type { CreateQueryFacade } from '../facade.js';

/**
 * The query facade of one call: its own view of its basket, kept fresh from the register's events
 * or reported as unavailable. Not built yet: building one throws.
 */
export const createQueryFacade: CreateQueryFacade = () => {
  throw new Error('The query facade is not built yet.');
};
