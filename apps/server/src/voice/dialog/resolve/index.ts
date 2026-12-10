import type { CreateResolver } from '../types.js';

/**
 * Turns one caller utterance into a resolution: a proposal of the intent provider, checked against
 * the basket as it stands. Not built yet: building one throws.
 */
export const createResolver: CreateResolver = () => {
  throw new Error('The resolver is not built yet.');
};
