import {
  createScriptedPlaybackTracker,
  type PlaybackAnswer,
  type PlaybackTracker,
  type SentUtterance,
  type UtteranceId,
} from '../../voice/session/index.js';
import type { ObservedShape } from '../../voice/twilio/types.js';

/*
 * How a typed call knows that a line was presented to its end: the terminal says so.
 *
 * A terminal shows a line, so it can tell when the last word of it is on the screen. It reports
 * that with the line's number, and this file turns the report into the playback tracker's
 * `finished` for the utterance the line carried. The consent gate takes it from there, with its
 * own guard window, as it does on every call.
 *
 * A phone call can do none of this. The trackers the configuration can name are two: the one that
 * always answers `unknown`, and the one that reads the platform's own events. Neither takes a
 * caller's word that a line was heard, and nothing outside the development folder builds the
 * tracker below.
 */

/** The playback of one typed call. */
export interface TypedCallPlayback {
  /**
   * The tracker the call session gets. It has the tracker's contract and nothing more: what
   * declares an utterance finished or cut off stays in this file.
   */
  readonly tracker: PlaybackTracker;
  /**
   * A line with this number and these words is about to go to the terminal. The utterance the
   * speech queue reports next belongs to it, when it has the same words.
   */
  lineSent(line: number, text: string): void;
  /**
   * The terminal reports this line as shown to its end. True when that finished an utterance.
   * False, and nothing changes, for a number that was never sent, for one reported before, and for
   * a line that carried no utterance the speech queue reported.
   */
  shown(line: number): boolean;
}

/**
 * The playback of one typed call, with a tracker for that call alone. An utterance is
 * `not-finished` until the terminal reports its line, and only that report finishes it: no timer,
 * no key and no later line does. An utterance that is never reported stays `not-finished`, so the
 * gate stays closed.
 */
export function createTypedCallPlayback(): TypedCallPlayback {
  const scripted = createScriptedPlaybackTracker();
  /** The lines that were sent and not yet reported as shown, each with its utterance. */
  const unreported = new Map<number, UtteranceId>();
  /** The line sent last, until the speech queue reports the utterance it carried. */
  let unclaimed: { readonly line: number; readonly text: string } | null = null;

  const tracker: PlaybackTracker = Object.freeze({
    variant: scripted.variant,
    /**
     * The speech queue calls this in the same step in which the port took the line. An utterance
     * that fits no line just sent is tracked and has no number, so nothing can finish it.
     */
    utteranceSent(utterance: SentUtterance): void {
      const claimed = unclaimed;
      unclaimed = null;
      scripted.utteranceSent(utterance);
      if (claimed !== null && claimed.text === utterance.text) {
        unreported.set(claimed.line, utterance.id);
      }
    },
    /** No message of the call says anything about playback here. */
    observe: (): void => undefined,
    answer: (id: UtteranceId): PlaybackAnswer => scripted.answer(id),
    onChange: (listener: (id: UtteranceId) => void): (() => void) => scripted.onChange(listener),
    observedShapes: (): readonly ObservedShape[] => scripted.observedShapes(),
  });

  return Object.freeze({
    tracker,
    lineSent(line: number, text: string): void {
      unclaimed = { line, text };
    },
    shown(line: number): boolean {
      const id = unreported.get(line);
      if (id === undefined) return false;
      // Forgotten first, so a second report of the same line finds nothing.
      unreported.delete(line);
      scripted.finish(id);
      return true;
    },
  });
}
