import { createFakeIntentProvider } from './fake/index.js';
import { createLiveIntentProvider } from './live/index.js';
import type { CreateIntentProvider } from './types.js';

export type * from './types.js';

export {
  MAX_CANDIDATES,
  MAX_LABEL_LENGTH,
  MAX_RECENT_TURNS,
  MAX_STORE_ITEMS,
  MAX_TURN_LENGTH,
  MAX_UTTERANCE_LENGTH,
  REDACTION_MARKER,
  buildIntentContext,
  redactForModel,
} from './context/index.js';
export type {
  BuiltIntentContext,
  IntentCandidateInput,
  IntentContextInput,
  IntentTurnInput,
  PendingClarificationInput,
} from './context/index.js';
export { createFakeIntentProvider, defaultFakeIntent } from './fake/index.js';
export type {
  FakeIntentProvider,
  FakeIntentProviderOptions,
  FakeIntentStep,
} from './fake/index.js';
export { PREPARE_AGAIN_AFTER_MS, PREPARE_PAUSE_AFTER_FAILURE_MS, keepReady } from './keep-ready.js';
export type { ReadyProvider } from './keep-ready.js';
export { createLiveIntentProvider, refusedRequest } from './live/index.js';
export type { LiveIntentProviderOptions, RefusedRequest } from './live/index.js';

/** The message when the fake provider is configured in production. It carries no value. */
export const FAKE_PROVIDER_REFUSED_MESSAGE = 'The fake intent provider is refused in production.';

/**
 * Builds the provider the configuration names.
 *
 * - `fake`: the scriptable fake with its built-in keyword rules, which contacts nothing. Refused
 *   in production.
 * - `anthropic`: the live provider. Refused without a model or a key.
 */
export const createIntentProvider: CreateIntentProvider = (deps) => {
  switch (deps.config.ai.provider) {
    case 'fake':
      if (deps.config.mode === 'production') throw new Error(FAKE_PROVIDER_REFUSED_MESSAGE);
      return createFakeIntentProvider({
        clock: deps.clock,
        scheduler: deps.scheduler,
        logger: deps.logger,
        timeoutMs: deps.config.timing.modelTimeoutMs,
      });
    case 'anthropic':
      return createLiveIntentProvider(deps);
  }
};
