import type { Clock } from '@hear-my-cart/domain/kernel';

import { ON_ITS_WAY_MS, OVER_AFTER_KEY_MS } from '../reading/index.js';

/*
 * When the caller has heard what the call said, or has cut it off: what the next scan of the
 * simulated cashier waits for on a call that reads its bill (`SoloCall.heardBy`).
 *
 * It is the estimate of `SoloCall.spokenBy`, line after line by their words, counted from a report of
 * the playback tracker where one came (`conversation.ts`, "When the lines said have been spoken"). It
 * differs from it in what a cut means. There a line that was cut off counts whole, so that no call
 * ends too early. The line at Ready alone is over at the cut there too, since it is said again and
 * counts anew then (`conversation.ts`, `reviewCut`). Here every line is over at the cut, so that the
 * next item is not kept waiting for a line that nobody hears:
 * - A cut that the session reports ends the line it names, and every line said before it.
 * - A key cuts off whatever is being said, also where no report names it: what was said is over
 *   `OVER_AFTER_KEY_MS` after the key at the latest. A line said less than `ON_ITS_WAY_MS` before the
 *   key, which the platform may not have had yet, is taken to be heard after that, as the reading of
 *   the bill takes it.
 */

/** The time by which the lines said are over for the caller, by an estimate. */
export interface HeardBy {
  /** The clock time by which everything said so far was heard or cut off. */
  at(): number;
  /** A line was said, which takes so long to say. */
  said(takes: number): void;
  /** The place among the lines said of what is sent now, for what is reported of it later. */
  place(): number;
  /**
   * What was sent at this place was reported as finished. `counted` when it is one of the lines said:
   * then it is over, with every line before it. Anything else only moves the time on.
   */
  finished(place: number, counted: boolean): void;
  /** What was sent at this place was cut off: it is over, with every line said before it. */
  cut(place: number): void;
  /** The caller pressed a key. */
  key(): void;
}

export function createHeardBy(clock: Clock): HeardBy {
  /** The clock time by which all of it is over. */
  let by = 0;
  /** How long the lines said so far take, all together. A line's place is this time as it was sent. */
  let saidMs = 0;
  /** The place of the last line that is over, reported as finished or as cut off. */
  let overMs = 0;
  /** The lines said last, no more than `ON_ITS_WAY_MS` before the newest: when, and how long each takes. */
  let last: readonly { readonly at: number; readonly takes: number }[] = [];

  return Object.freeze<HeardBy>({
    at: () => by,

    said(takes: number): void {
      const at = clock.now();
      by = Math.max(by, at) + takes;
      saidMs += takes;
      last = [...last.filter((line) => line.at > at - ON_ITS_WAY_MS), { at, takes }];
    },

    place: () => saidMs,

    finished(place: number, counted: boolean): void {
      if (place < overMs) return;
      const then = clock.now() + saidMs - place;
      if (counted) overMs = place;
      by = counted ? then : Math.max(by, then);
    },

    cut(place: number): void {
      if (place < overMs) return;
      overMs = place;
      by = Math.min(by, clock.now() + saidMs - place);
    },

    key(): void {
      const now = clock.now();
      const onTheirWay = last.filter(({ at }) => at > now - ON_ITS_WAY_MS);
      const theirs = onTheirWay.reduce((sum, { takes }) => sum + takes, 0);
      by = Math.min(by, now + OVER_AFTER_KEY_MS + theirs);
    },
  });
}
