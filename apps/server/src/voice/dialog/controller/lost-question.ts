import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import type { Turn } from '../../session/types.js';

/*
 * A question that was being worked out as what the call can tell of its bill changed: the feed of the
 * register was lost, or came back (docs/FEATURES.md, F04 and F09). The resolver gives such a question
 * up, since what it was working from no longer holds. A caller who then heard nothing could not tell
 * that from a dead line, so the call says one line for it, at once and once.
 *
 * The same change can come of the resolver's own read of the bill. It then goes on, and its answer
 * comes in the same step, before any timer runs. So the question counts as given up when it still has
 * no answer once a timer of no length has run out, or when the resolver says that it gave it up,
 * whichever comes first. When the caller has said or pressed something since, there is nothing to say
 * for it.
 */

export interface LostQuestion {
  /** What the call can tell of its bill has changed while this turn was being worked out. */
  billChanged(turn: Turn): void;
  /** The resolver is done with this turn: with an answer, or `givenUp`. */
  settled(turn: Turn, givenUp: boolean): void;
  /** The question no longer matters: nothing is said for it, and no timer is left. */
  stop(): void;
}

/** `lost` runs when a question was given up: at most once for each. */
export function createLostQuestion(scheduler: Scheduler, lost: (turn: Turn) => void): LostQuestion {
  let looked: { readonly turn: Turn; readonly timer: TimerHandle } | null = null;

  const stop = (): void => {
    looked?.timer.cancel();
    looked = null;
  };

  const givenUp = (turn: Turn): void => {
    stop();
    if (turn.isCurrent()) lost(turn);
  };

  return Object.freeze({
    billChanged(turn: Turn): void {
      stop();
      const timer = scheduler.schedule(0, () => {
        givenUp(turn);
      });
      looked = { turn, timer };
    },
    settled(turn: Turn, wasGivenUp: boolean): void {
      if (looked?.turn !== turn) return;
      if (wasGivenUp) givenUp(turn);
      else stop();
    },
    stop,
  });
}
