import type { CreateConversation } from '../types.js';

/**
 * The conversation of one call: it routes every key, digit entry and turn to one dialog module.
 * The call's facades arrive in its dependencies, which is where tests put the fake facades. Not
 * built yet, and not yet chosen for any call: building one throws.
 */
export const createConversation: CreateConversation = () => {
  throw new Error('The conversation controller is not built yet.');
};
