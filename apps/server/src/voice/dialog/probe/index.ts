import { createConversation } from '../controller/index.js';
import type { ChooseCallFlow } from '../types.js';
import { createProbeFlow, createUnavailableFlow } from './flow.js';

/**
 * The call flow for one connected call. The configured voice flow decides first: `probe` gives
 * the flow of the first live-call checks, whatever else the call has. Otherwise a call that has
 * its facades runs the conversation, and a call that has none gets the flow that tells the caller
 * the full conversation is not available yet and ends the call.
 */
export const createCallFlow: ChooseCallFlow = (deps) => {
  if (deps.config.voiceFlow === 'probe') return createProbeFlow(deps);
  const { facades } = deps;
  return facades === undefined
    ? createUnavailableFlow(deps)
    : createConversation({ ...deps, facades });
};
