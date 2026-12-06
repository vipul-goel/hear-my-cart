import type { CreateIntentProvider } from './types.js';

export type * from './types.js';

/**
 * Placeholder for the intent providers. Whatever is configured, it answers every question with
 * the `unavailable` failure and contacts nothing.
 */
export const createIntentProvider: CreateIntentProvider = ({ config }) => ({
  provider: config.ai.provider,
  propose: () => Promise.resolve({ ok: false, failure: 'unavailable' }),
});
