import { createCallSession as buildCallSession } from './call/index.js';
import { createConsentGate as buildConsentGate } from './gate/index.js';
import {
  createEventPlaybackTracker as buildEventPlaybackTracker,
  createFailClosedPlaybackTracker as buildFailClosedPlaybackTracker,
  createPlaybackTracker as buildPlaybackTracker,
  createScriptedPlaybackTracker as buildScriptedPlaybackTracker,
} from './playback/index.js';
import type {
  CreateCallSession,
  CreateConsentGate,
  CreateEventPlaybackTracker,
  CreateFailClosedPlaybackTracker,
  CreatePlaybackTracker,
  CreateScriptedPlaybackTracker,
} from './types.js';

export * from './types.js';

/* The call session's factories, each under the name and type its contract gives it. */

export const createCallSession: CreateCallSession = buildCallSession;
export const createConsentGate: CreateConsentGate = buildConsentGate;
export const createFailClosedPlaybackTracker: CreateFailClosedPlaybackTracker =
  buildFailClosedPlaybackTracker;
export const createScriptedPlaybackTracker: CreateScriptedPlaybackTracker =
  buildScriptedPlaybackTracker;
export const createEventPlaybackTracker: CreateEventPlaybackTracker = buildEventPlaybackTracker;
export const createPlaybackTracker: CreatePlaybackTracker = buildPlaybackTracker;
