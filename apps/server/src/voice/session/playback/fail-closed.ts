import type { ObservedShape, RelayCallMessage } from '../../twilio/types.js';
import type { CreateFailClosedPlaybackTracker, PlaybackAnswer, PlaybackTracker } from '../types.js';
import { createShapeRecorder } from './shapes.js';

/**
 * The tracker of live calls unless the configuration names the event tracker: it answers `unknown`
 * for every utterance, so no readback ever counts as finished and the consent gate never arms. The
 * platform's message reference does not describe its events about playback, so nothing is taken from
 * them unless the configuration says so. It still records the shapes of the event messages it is
 * shown, with every value removed.
 */
export const createFailClosedPlaybackTracker: CreateFailClosedPlaybackTracker =
  (): PlaybackTracker => {
    const shapes = createShapeRecorder();
    return Object.freeze({
      variant: 'fail-closed',
      utteranceSent: (): void => undefined,
      observe(message: RelayCallMessage): void {
        shapes.record(message);
      },
      answer: (): PlaybackAnswer => 'unknown',
      // Its answer never changes, so a listener is never called.
      onChange: (): (() => void) => () => undefined,
      observedShapes: (): readonly ObservedShape[] => shapes.list(),
    });
  };
