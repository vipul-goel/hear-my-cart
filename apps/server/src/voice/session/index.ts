import type {
  CreateCallSession,
  CreateConsentGate,
  CreateEventPlaybackTracker,
  CreateFailClosedPlaybackTracker,
  CreatePlaybackTracker,
  CreateScriptedPlaybackTracker,
} from './types.js';

export * from './types.js';

function notBuilt(): never {
  throw new Error('The call session is not built yet.');
}

/* Placeholders for the call session. Each keeps its name and type when it is built. */

export const createCallSession: CreateCallSession = notBuilt;
export const createConsentGate: CreateConsentGate = notBuilt;
export const createFailClosedPlaybackTracker: CreateFailClosedPlaybackTracker = notBuilt;
export const createScriptedPlaybackTracker: CreateScriptedPlaybackTracker = notBuilt;
export const createEventPlaybackTracker: CreateEventPlaybackTracker = notBuilt;
export const createPlaybackTracker: CreatePlaybackTracker = notBuilt;
