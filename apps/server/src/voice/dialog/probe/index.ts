import type { CreateCallFlow } from '../../session/types.js';
import { createProbeFlow, createUnavailableFlow } from './flow.js';

/**
 * The call flow for one connected call. The configured voice flow alone decides: `probe` gives
 * the flow of the first live-call checks; anything else gives the flow that tells the caller the
 * full conversation is not available yet and ends the call.
 */
export const createCallFlow: CreateCallFlow = (deps) =>
  deps.config.voiceFlow === 'probe' ? createProbeFlow(deps) : createUnavailableFlow(deps);
