/*
 * Source health, written from the register truth rules, the timer table and the events contract:
 * in staffed mode the register sends a heartbeat every 5 seconds and source health turns stale
 * 15 seconds after the last one; freshness depends on the heartbeat, not on time since the last
 * scan, so a quiet lane stays live; a heartbeat after stale makes it live again; each change
 * publishes one sourceHealthChanged; solo mode is always live. Time comes from the fake scheduler.
 */
import { describe, expect, test } from 'vitest';

import { HEARTBEAT_EVERY_MS, HealthHarness, LANE, STALE_AFTER_MS } from './event-harness.js';

/** A started staffed source that has just received a heartbeat. */
function liveSource(staleAfterMs = STALE_AFTER_MS): HealthHarness {
  const h = new HealthHarness('staffed', { staleAfterMs });
  h.start();
  h.heartbeat();
  expect(h.health).toBe('live');
  return h;
}

describe('[T13] source health of a staffed lane', () => {
  test('[T13] a staffed source starts live, with no heartbeat yet', () => {
    const h = new HealthHarness('staffed');

    expect(h.state).toMatchObject({
      lane: LANE,
      mode: 'staffed',
      health: 'live',
      lastHeartbeatAt: null,
    });
  });

  test('[T13] [F07] heartbeats every five seconds keep a lane with no scans live for two minutes, publishing nothing', () => {
    const h = liveSource();
    const mark = h.published.length;

    for (let beat = 1; beat <= 24; beat += 1) {
      h.advanceBy(HEARTBEAT_EVERY_MS);
      expect(h.health, `before heartbeat ${String(beat)}`).toBe('live');
      h.heartbeat();
      expect(h.state.lastHeartbeatAt).toBe(h.now);
    }

    expect(h.health).toBe('live');
    expect(h.publishedSince(mark)).toEqual([]);
  });

  test('[T13] fifteen seconds after the last heartbeat the source turns stale, publishing one sourceHealthChanged', () => {
    const h = liveSource();
    h.advanceBy(HEARTBEAT_EVERY_MS);
    h.heartbeat();
    const lastHeartbeat = h.now;
    const mark = h.published.length;

    h.advanceBy(STALE_AFTER_MS - 1);
    expect(h.health).toBe('live');
    expect(h.publishedSince(mark)).toEqual([]);

    h.advanceBy(1);
    expect(h.health).toBe('stale');
    expect(h.published.slice(mark)).toEqual([
      { at: lastHeartbeat + STALE_AFTER_MS, health: 'stale' },
    ]);

    h.advanceBy(60_000);
    expect(h.health).toBe('stale');
    expect(h.publishedSince(mark)).toEqual(['stale']);
  });

  test('[T13] each heartbeat restarts the deadline: stale comes fifteen seconds after the last heartbeat, not the first', () => {
    const h = liveSource();
    const first = h.now;
    h.advanceBy(10_000);
    h.heartbeat();
    const last = h.now;

    h.advanceBy(first + STALE_AFTER_MS - h.now);
    expect(h.health).toBe('live');
    h.advanceBy(last + STALE_AFTER_MS - 1 - h.now);
    expect(h.health).toBe('live');
    h.advanceBy(1);
    expect(h.health).toBe('stale');
  });

  test('[T13] a heartbeat after stale makes the source live again, publishing one sourceHealthChanged, and restarts the deadline', () => {
    const h = liveSource();
    h.advanceBy(STALE_AFTER_MS);
    expect(h.health).toBe('stale');
    const mark = h.published.length;

    h.advanceBy(7_000);
    h.heartbeat();
    const back = h.now;

    expect(h.health).toBe('live');
    expect(h.published.slice(mark)).toEqual([{ at: back, health: 'live' }]);

    h.advanceBy(STALE_AFTER_MS - 1);
    expect(h.health).toBe('live');
    h.advanceBy(1);
    expect(h.health).toBe('stale');
    expect(h.publishedSince(mark)).toEqual(['live', 'stale']);
  });

  test('[T13] the staleness deadline is configurable', () => {
    const h = liveSource(8_000);

    h.advanceBy(7_999);
    expect(h.health).toBe('live');
    h.advanceBy(1);
    expect(h.health).toBe('stale');
  });
});

describe('[T13] source health of a solo basket', () => {
  test('[T13] a solo source is always live and never starts a timer', () => {
    const h = new HealthHarness('solo');
    expect(h.state).toMatchObject({ lane: null, mode: 'solo', health: 'live' });

    h.start();
    h.advanceBy(10 * 60_000);
    h.heartbeat();
    h.advanceBy(60_000);

    expect(h.health).toBe('live');
    expect(h.timersStarted).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
    expect(h.published.map((change) => change.health)).not.toContain('stale');
  });
});
