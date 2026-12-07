import { TurnIdSchema } from '@hear-my-cart/contracts';

import type { Turn, TurnInvalidation, TurnSerialiser } from '../types.js';

/**
 * Runs the action of a current turn. The call session passes one that keeps the action in step
 * with its other work; the default runs the action at once.
 */
export type TurnActionRunner = (action: () => void) => void;

export interface TurnSerialiserOptions {
  readonly run?: TurnActionRunner;
}

interface TurnRecord {
  readonly turn: Turn;
  readonly controller: AbortController;
}

/** The reason a turn's signal carries: fixed words only, never caller input. */
function abortReason(reason: TurnInvalidation): Error {
  const error = new Error(`The turn was invalidated: ${reason}.`);
  error.name = 'AbortError';
  return error;
}

/**
 * Keeps a call to one live turn at a time. Turn ids count up from one. Once the turn of a call
 * has been invalidated as `callEnded`, every later turn is born invalidated: it is never current
 * and its signal is already aborted.
 */
export function createTurnSerialiser(options: TurnSerialiserOptions = {}): TurnSerialiser {
  const run: TurnActionRunner = options.run ?? ((action) => action());
  let nextId = 1;
  let live: TurnRecord | null = null;
  let closed = false;

  const makeTurn = (): TurnRecord => {
    const id = TurnIdSchema.parse(nextId);
    nextId += 1;
    const controller = new AbortController();
    const isCurrent = (): boolean => live?.turn.id === id && !controller.signal.aborted;
    const turn: Turn = Object.freeze({
      id,
      signal: controller.signal,
      isCurrent,
      act(action: () => void): boolean {
        if (!isCurrent()) return false;
        run(action);
        return true;
      },
    });
    return { turn, controller };
  };

  const invalidate = (reason: TurnInvalidation): void => {
    if (reason === 'callEnded') closed = true;
    const record = live;
    live = null;
    if (record !== null) record.controller.abort(abortReason(reason));
  };

  return Object.freeze({
    current: (): Turn | null => live?.turn ?? null,
    begin(): Turn {
      if (closed) {
        const dead = makeTurn();
        dead.controller.abort(abortReason('callEnded'));
        return dead.turn;
      }
      invalidate('newInput');
      const record = makeTurn();
      live = record;
      return record.turn;
    },
    invalidate,
  });
}
