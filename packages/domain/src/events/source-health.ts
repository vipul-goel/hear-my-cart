import type { SourceHealth } from '@hear-my-cart/contracts';
import type {
  Applied,
  Effect,
  Ignored,
  PublishEffect,
  SourceTimer,
  StartTimerEffect,
} from '../effects.js';
import type {
  CreateSourceHealth,
  ReduceSourceHealth,
  SourceHealthConfig,
  SourceHealthState,
  SourceScope,
} from './api.js';

function sourceState(fields: SourceHealthState): SourceHealthState {
  return Object.freeze({
    lane: fields.lane,
    mode: fields.mode,
    health: fields.health,
    lastHeartbeatAt: fields.lastHeartbeatAt,
  });
}

function appliedStep(
  state: SourceHealthState,
  effects: readonly Effect[],
): Applied<SourceHealthState> {
  return Object.freeze({ outcome: 'applied', state, effects: Object.freeze([...effects]) });
}

function ignoredStep(state: SourceHealthState): Ignored<SourceHealthState> {
  return Object.freeze({ outcome: 'ignored', state });
}

/** The one event a change of health publishes, for the basket generation the scope names. */
function publishHealth(scope: SourceScope, sourceHealth: SourceHealth): PublishEffect {
  return Object.freeze({
    type: 'publish',
    event: Object.freeze({
      kind: 'sourceHealthChanged',
      basketId: scope.basketId,
      generation: scope.generation,
      payload: Object.freeze({ sourceHealth }),
    }),
  });
}

/** The configured time to stale; anything but whole milliseconds above zero is a mistake. */
function staleAfterMsOf(config: SourceHealthConfig): number {
  const staleAfterMs = config.staleAfterMs;
  if (!Number.isSafeInteger(staleAfterMs) || staleAfterMs <= 0) {
    throw new RangeError(
      `staleAfterMs must be a whole number of milliseconds above zero; got ${String(staleAfterMs)}.`,
    );
  }
  return staleAfterMs;
}

export const newSourceHealth: CreateSourceHealth = (init) => {
  if ((init.mode === 'solo') !== (init.lane === null)) {
    throw new Error('A staffed source has a lane and a solo source has none.');
  }
  return sourceState({ lane: init.lane, mode: init.mode, health: 'live', lastHeartbeatAt: null });
};

export const reduceHealth: ReduceSourceHealth = (state, action, scope, config, ctx) => {
  const staleAfterMs = staleAfterMsOf(config);
  const lane = state.lane;
  // A solo basket has no register source: it is always live and never waits on a heartbeat.
  if (state.mode === 'solo' || lane === null) return ignoredStep(state);

  switch (action.type) {
    case 'start':
    case 'heartbeat': {
      const timer: SourceTimer = Object.freeze({ kind: 'source', lane });
      const restart: StartTimerEffect = Object.freeze({
        type: 'startTimer',
        timer,
        delayMs: staleAfterMs,
      });
      // The change of health first, then the timer start, as the other reducers order them.
      const effects =
        state.health === 'stale' ? [publishHealth(scope, 'live'), restart] : [restart];
      return appliedStep(
        sourceState({ ...state, health: 'live', lastHeartbeatAt: ctx.now }),
        effects,
      );
    }
    case 'deadline': {
      const { timer } = action;
      if (timer.kind !== 'source' || timer.lane !== lane) return ignoredStep(state);
      if (state.health !== 'live' || state.lastHeartbeatAt === null) return ignoredStep(state);
      // A heartbeat may have restarted the deadline after the server took this one.
      if (ctx.now - state.lastHeartbeatAt < staleAfterMs) return ignoredStep(state);
      return appliedStep(sourceState({ ...state, health: 'stale' }), [
        publishHealth(scope, 'stale'),
      ]);
    }
    default:
      return ignoredStep(state);
  }
};
