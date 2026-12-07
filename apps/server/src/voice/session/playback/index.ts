import type { CreatePlaybackTracker, PlaybackTracker } from '../types.js';
import { createEventPlaybackTracker } from './event.js';
import { createFailClosedPlaybackTracker } from './fail-closed.js';

export {
  TAUGHT_EVENTS,
  createEventPlaybackTracker,
  createEventTracker,
  type EventReading,
  type PlaybackEvidence,
  type TaughtEvent,
} from './event.js';
export { createFailClosedPlaybackTracker } from './fail-closed.js';
export { createScriptedPlaybackTracker } from './scripted.js';
export { MAX_RECORDED_SHAPES, eventShapeOf } from './shapes.js';

/**
 * Builds the tracker the configuration names. The scripted tracker cannot be built here: any
 * name other than `event` gives the fail-closed tracker.
 */
export const createPlaybackTracker: CreatePlaybackTracker = (variant, deps): PlaybackTracker => {
  if (variant === 'event') return createEventPlaybackTracker(deps);
  if ((variant as string) !== 'fail-closed') {
    try {
      deps.logger.warn(
        { event: 'playbackTrackerUnknown' },
        'an unknown playback tracker was named; using the fail-closed tracker',
      );
    } catch {
      // A failing log line never stops the call.
    }
  }
  return createFailClosedPlaybackTracker();
};
