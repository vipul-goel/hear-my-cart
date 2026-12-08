import { EventSchema, type Event } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { timerKey, type DomainContext, type SourceTimer } from '../effects.js';
import { createIdSource, createSeededRandom } from '../kernel/index.js';
import {
  DEFAULT_STALE_AFTER_MS,
  createProjection,
  createSourceHealth,
  projectEvent,
  reduceSourceHealth,
  resync,
  type Projection,
  type SourceHealthState,
} from './index.js';
import {
  COFFEE,
  DEFAULT_CONFIG,
  HEARTBEAT_MS,
  LANE,
  OTHER_LANE,
  SOURCE_SCOPE,
  START_MS,
  Session,
  SourceDriver,
  TEA,
  done,
  only,
} from './test-support.js';

const TIMER: SourceTimer = { kind: 'source', lane: LANE };
const ONE_HOUR_MS = 60 * 60_000;

function contextAt(now: number): DomainContext {
  const random = createSeededRandom(3);
  return { now, ids: createIdSource(random), random };
}

/** A staffed source whose last heartbeat was at `at`, live or stale. */
function staffed(at: number | null, health: 'live' | 'stale' = 'live'): SourceHealthState {
  return { ...createSourceHealth({ lane: LANE, mode: 'staffed' }), health, lastHeartbeatAt: at };
}

describe('a staffed source', () => {
  it('[T13] [F07] starts live with no heartbeat recorded; start records the time and starts the deadline', () => {
    const driver = new SourceDriver();
    expect(driver.state).toEqual({
      lane: LANE,
      mode: 'staffed',
      health: 'live',
      lastHeartbeatAt: null,
    });
    expect(Object.isFrozen(driver.state)).toBe(true);
    const step = driver.start();
    expect(step).toEqual({
      outcome: 'applied',
      state: { lane: LANE, mode: 'staffed', health: 'live', lastHeartbeatAt: START_MS },
      effects: [{ type: 'startTimer', timer: TIMER, delayMs: DEFAULT_STALE_AFTER_MS }],
    });
    expect(driver.runningTimers()).toEqual([timerKey(TIMER)]);
    expect(driver.published).toEqual([]);
  });

  it('[T13] [F07] with a heartbeat every 5 seconds it stays live for an hour, with no scans and nothing published', () => {
    const driver = new SourceDriver();
    driver.start();
    driver.heartbeatsFor(ONE_HOUR_MS);
    expect(driver.records).toHaveLength(1 + ONE_HOUR_MS / HEARTBEAT_MS);
    for (const record of driver.records) {
      expect(record.step.outcome).toBe('applied');
      expect(record.step.state.health).toBe('live');
      expect(record.scheduled).toBe(false);
    }
    expect(driver.state).toMatchObject({ health: 'live', lastHeartbeatAt: START_MS + ONE_HOUR_MS });
    expect(driver.firings).toEqual([]);
    expect(driver.published).toEqual([]);
    expect(driver.scheduler.pendingCount()).toBe(1);
  });

  it('[T13] 15 seconds after the last heartbeat it turns stale, not a millisecond earlier, and only once', () => {
    const driver = new SourceDriver();
    driver.start();
    driver.heartbeatsFor(60_000);
    driver.advance(DEFAULT_STALE_AFTER_MS - 1);
    expect(driver.state.health).toBe('live');
    expect(driver.published).toEqual([]);
    driver.advance(1);
    expect(driver.state.health).toBe('stale');
    expect(driver.changes()).toEqual(['75000 stale']);
    expect(driver.firings).toEqual([{ key: timerKey(TIMER), at: START_MS + 75_000 }]);
    driver.advance(ONE_HOUR_MS);
    expect(driver.changes()).toEqual(['75000 stale']);
    expect(driver.firings).toHaveLength(1);
    expect(driver.scheduler.pendingCount()).toBe(0);
  });

  it('[T13] a heartbeat after stale makes it live again, publishes once, and restarts the deadline', () => {
    const driver = new SourceDriver();
    driver.start();
    driver.advance(DEFAULT_STALE_AFTER_MS + 3_000);
    expect(driver.state.health).toBe('stale');
    const step = driver.heartbeat();
    expect(step.outcome).toBe('applied');
    expect(step.outcome === 'applied' ? step.effects : []).toEqual([
      {
        type: 'publish',
        event: {
          kind: 'sourceHealthChanged',
          basketId: SOURCE_SCOPE.basketId,
          generation: SOURCE_SCOPE.generation,
          payload: { sourceHealth: 'live' },
        },
      },
      { type: 'startTimer', timer: TIMER, delayMs: DEFAULT_STALE_AFTER_MS },
    ]);
    expect(driver.state).toMatchObject({ health: 'live', lastHeartbeatAt: START_MS + 18_000 });
    expect(driver.changes()).toEqual(['15000 stale', '18000 live']);
    driver.heartbeatsFor(30_000);
    expect(driver.changes()).toEqual(['15000 stale', '18000 live']);
    driver.advance(DEFAULT_STALE_AFTER_MS);
    expect(driver.changes()).toEqual(['15000 stale', '18000 live', '63000 stale']);
  });

  it('[T13] each change publishes exactly one sourceHealthChanged for the scope, which numbers into a valid event', () => {
    const session = new Session();
    const numbered: Event[] = [];
    const driver = new SourceDriver({
      scope: session.scope,
      onPublish: (draft) => numbered.push(session.publish(draft)),
    });
    driver.start();
    driver.advance(DEFAULT_STALE_AFTER_MS);
    driver.advance(2_000);
    driver.heartbeat();
    driver.advance(DEFAULT_STALE_AFTER_MS);

    expect(driver.published.map(({ event }) => event)).toEqual(
      ['stale', 'live', 'stale'].map((sourceHealth) => ({
        kind: 'sourceHealthChanged',
        ...session.scope,
        payload: { sourceHealth },
      })),
    );
    for (const { event } of driver.published) {
      expect(Object.hasOwn(event, 'revision')).toBe(false);
      expect(Object.hasOwn(event, 'requestId')).toBe(false);
    }
    expect(numbered.map((event) => event.sequence)).toEqual([1, 2, 3]);
    for (const event of numbered) expect(EventSchema.safeParse(event).error).toBeUndefined();
    // The step that turns the source stale does that and nothing else.
    const staleSteps = driver.records.filter((record) => record.step.state.health === 'stale');
    for (const { step } of staleSteps.filter((record) => record.scheduled)) {
      expect(step.outcome === 'applied' ? step.effects.map((effect) => effect.type) : []).toEqual([
        'publish',
      ]);
    }
  });
});

describe('deadlines that do not count', () => {
  it('[T13] a deadline that arrives before 15 seconds have passed since the last heartbeat is ignored', () => {
    const driver = new SourceDriver();
    driver.start();
    driver.advance(DEFAULT_STALE_AFTER_MS - 1);
    driver.heartbeat();
    driver.advance(1);
    // The server took the first deadline just before the heartbeat restarted it.
    const late = driver.run({ type: 'deadline', timer: TIMER });
    expect(late).toEqual({ outcome: 'ignored', state: driver.state });
    expect(driver.state.health).toBe('live');
    driver.advance(DEFAULT_STALE_AFTER_MS - 2);
    expect(driver.state.health).toBe('live');
    driver.advance(1);
    expect(driver.changes()).toEqual([`${String(2 * DEFAULT_STALE_AFTER_MS - 1)} stale`]);

    const last = START_MS;
    const state = staffed(last);
    expect(
      reduceSourceHealth(
        state,
        { type: 'deadline', timer: TIMER },
        SOURCE_SCOPE,
        DEFAULT_CONFIG,
        contextAt(last + 14_999),
      ).outcome,
    ).toBe('ignored');
    expect(
      reduceSourceHealth(
        state,
        { type: 'deadline', timer: TIMER },
        SOURCE_SCOPE,
        DEFAULT_CONFIG,
        contextAt(last + 15_000),
      ).outcome,
    ).toBe('applied');
  });

  it('[T13] a deadline for another lane, while already stale, or before any heartbeat is ignored', () => {
    const at = START_MS + 60_000;
    const cases: Record<string, readonly [SourceHealthState, SourceTimer]> = {
      'another lane': [staffed(START_MS), { kind: 'source', lane: OTHER_LANE }],
      'already stale': [staffed(START_MS, 'stale'), TIMER],
      'no heartbeat yet': [staffed(null), TIMER],
    };
    for (const [name, [state, timer]] of Object.entries(cases)) {
      const step = reduceSourceHealth(
        state,
        { type: 'deadline', timer },
        SOURCE_SCOPE,
        DEFAULT_CONFIG,
        contextAt(at),
      );
      expect(step, name).toEqual({ outcome: 'ignored', state });
      expect(step.state, name).toBe(state);
    }
  });
});

describe('a solo source', () => {
  it('[T13] is always live and starts no timer: start, heartbeats and deadlines are ignored', () => {
    const driver = new SourceDriver({ mode: 'solo' });
    const initial = driver.state;
    expect(initial).toEqual({ lane: null, mode: 'solo', health: 'live', lastHeartbeatAt: null });
    expect(driver.start().outcome).toBe('ignored');
    driver.heartbeatsFor(60_000);
    driver.advance(ONE_HOUR_MS);
    expect(driver.run({ type: 'deadline', timer: TIMER }).outcome).toBe('ignored');
    expect(driver.records.every((record) => record.step.outcome === 'ignored')).toBe(true);
    expect(driver.state).toBe(initial);
    expect(driver.scheduler.pendingCount()).toBe(0);
    expect(driver.firings).toEqual([]);
    expect(driver.published).toEqual([]);
  });
});

describe('freshness comes from the heartbeat, not from scans', () => {
  /** A staffed session, a consumer's projection of it, and its source under the scheduler. */
  function lane(): {
    readonly session: Session;
    readonly driver: SourceDriver;
    readonly follow: (events: readonly Event[]) => void;
    readonly projection: () => Projection;
  } {
    const session = new Session({ seed: 12 });
    done(session.loadSample());
    let projection = resync(createProjection(), session.latest());
    const follow = (events: readonly Event[]) => {
      for (const event of events) {
        const step = projectEvent(projection, event);
        expect(step.outcome, event.kind).toBe('applied');
        projection = step.projection;
      }
    };
    const driver = new SourceDriver({
      scope: session.scope,
      onPublish: (draft) => follow([session.publish(draft)]),
    });
    return { session, driver, follow, projection: () => projection };
  }

  it('[T13] [F07] a lane with no scans but a healthy heartbeat is reported live', () => {
    const { driver, projection } = lane();
    driver.start();
    driver.heartbeatsFor(10 * 60_000);
    expect(driver.published).toEqual([]);
    expect(projection().fresh).toBe(true);
    expect(projection().basket?.sourceHealth).toBe('live');
  });

  it('[T13] [F07] scans without heartbeats do not keep a source live: it turns stale 15 seconds after the last heartbeat', () => {
    const { session, driver, follow, projection } = lane();
    driver.start();
    for (let scan = 0; scan < 6; scan += 1) {
      driver.advance(5_000);
      follow(done(session.scan(scan % 2 === 0 ? TEA : COFFEE)));
    }
    expect(driver.changes()).toEqual(['15000 stale']);
    expect(projection().fresh).toBe(true);
    expect(projection().basket).toMatchObject({ sourceHealth: 'stale', revision: 7 });
    expect(projection().basket).toEqual(session.basket);

    driver.heartbeat();
    expect(driver.changes()).toEqual(['15000 stale', '30000 live']);
    expect(projection().basket?.sourceHealth).toBe('live');
    expect(only(driver.published.slice(1)).event.kind).toBe('sourceHealthChanged');
  });
});

describe('configuration and records', () => {
  it('[F07] the time to stale is configuration, 15 seconds by default', () => {
    expect(DEFAULT_STALE_AFTER_MS).toBe(15_000);
    expect(DEFAULT_CONFIG.staleAfterMs).toBe(15_000);
    const driver = new SourceDriver({ config: { staleAfterMs: 30_000 } });
    driver.start();
    driver.heartbeatsFor(5 * 60_000, 20_000);
    expect(driver.state.health).toBe('live');
    driver.advance(29_999);
    expect(driver.state.health).toBe('live');
    driver.advance(1);
    expect(driver.changes()).toEqual(['330000 stale']);
  });

  it('[F07] a time to stale that is not whole milliseconds above zero, or a mode and lane that disagree, is a mistake that throws', () => {
    const state = staffed(START_MS);
    for (const staleAfterMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        reduceSourceHealth(
          state,
          { type: 'heartbeat' },
          SOURCE_SCOPE,
          { staleAfterMs },
          contextAt(START_MS),
        ),
      ).toThrow(RangeError);
    }
    expect(() => createSourceHealth({ lane: null, mode: 'staffed' })).toThrow();
    expect(() => createSourceHealth({ lane: LANE, mode: 'solo' })).toThrow();
  });

  it('[F07] the reducer leaves its input as it was and returns frozen states, steps and effects', () => {
    const state = staffed(START_MS, 'stale');
    const before = JSON.stringify(state);
    const step = reduceSourceHealth(
      state,
      { type: 'heartbeat' },
      SOURCE_SCOPE,
      DEFAULT_CONFIG,
      contextAt(START_MS + 1),
    );
    expect(JSON.stringify(state)).toBe(before);
    expect(Object.isFrozen(step)).toBe(true);
    expect(Object.isFrozen(step.state)).toBe(true);
    if (step.outcome !== 'applied') throw new Error('expected the heartbeat to apply');
    expect(Object.isFrozen(step.effects)).toBe(true);
    for (const effect of step.effects) expect(Object.isFrozen(effect)).toBe(true);
  });
});
