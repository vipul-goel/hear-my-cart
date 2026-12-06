import type { CreateCallFlow } from '../../session/types.js';

/**
 * Placeholder for the call flows this folder provides: the flow of the first live-call checks
 * when the configured voice flow is `probe`, and otherwise the flow that tells the caller the
 * full conversation is not available yet. No call can reach it while the relay socket that
 * would connect one is not built.
 */
export const createCallFlow: CreateCallFlow = () => {
  throw new Error('The call flow is not built yet.');
};
