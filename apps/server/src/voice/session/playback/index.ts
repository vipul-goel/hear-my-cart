import type { CreatePlaybackTracker, PlaybackTracker } from '../types.js';
import { createEventPlaybackTracker } from './event.js';
import { createFailClosedPlaybackTracker } from './fail-closed.js';

export {
  MAX_WORDS_DELAY_MS,
  MIN_CALLER_SPEECH_MS,
  createCallerSpeech,
  type CallerSpeech,
} from './caller-speech.js';
export { PLAYBACK_REASONS, createEventPlaybackTracker, type PlaybackReason } from './event.js';
export { createFailClosedPlaybackTracker } from './fail-closed.js';
export { PLAYED_TEXTS, comparePlayed, putTogether, type PlayedTexts } from './played-text.js';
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
