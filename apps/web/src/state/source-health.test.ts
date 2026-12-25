import { describe, expect, it } from 'vitest';

import type { RegisterState } from './reducer.js';
import {
  CATALOG,
  COFFEE,
  RICE,
  T0,
  TEA,
  ackOf,
  after,
  basketOf,
  cardEvent,
  cardOf,
  deltaOn,
  errorOf,
  lineOf,
  liveOnBasket,
  pairingOfferOf,
  pairingStateOf,
  received,
  sending,
  sessionWarningOf,
  snapshotOf,
} from './test-support.js';

/*
 * A change of the register source's health reaches the page as a snapshot of the basket it holds:
 * the page takes the health from it and nothing else, and an older state never replaces a newer one.
 */

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const tea1 = lineOf(TEA, 'line-tea', 1, 1);

const HELD = { id: 'basket-b', generation: 2, revision: 4, lines: [coffee2, rice1] } as const;

/** A live page holding something of everything a snapshot could overwrite. */
function busyPage(): RegisterState {
  return after(
    liveOnBasket(basketOf(HELD)),
    received(cardEvent(cardOf('req-a', 2, { generation: 2, status: 'DELIVERED' }))),
    received(pairingStateOf(2, 'confirmed')),
    received(pairingOfferOf(2)),
    received(sessionWarningOf(T0 + 120_000)),
    received(errorOf('invalidMessage')),
    sending('act-scan', { type: 'Scan', generation: 2, sku: 'TEA' }),
    received(ackOf('act-scan', { outcome: 'rejected', reason: 'unknownItem' })),
    sending('act-ready', { type: 'Ready', generation: 2 }),
  );
}

/** A health snapshot: another catalog, heartbeat interval and server time than the page holds. */
const healthSnapshot = (fields: Parameters<typeof basketOf>[0]) =>
  received(
    snapshotOf(basketOf(fields), {
      catalog: [TEA],
      heartbeatMs: 999,
      serverTime: T0 + 77_000,
    }),
    T0,
  );

const withHealth = (state: RegisterState, sourceHealth: 'live' | 'stale'): RegisterState => ({
  ...state,
  view: { ...state.view, basket: { ...state.view.basket!, sourceHealth } },
});

describe('[F09] a snapshot that tells the feed health', () => {
  it('[F09] changes the health of the basket held and nothing else of the state', () => {
    const page = busyPage();
    expect(page.view.basket?.sourceHealth).toBe('live');
    expect(page.view.catalog).toEqual(CATALOG);
    expect(page.view.refusals.scan).toBeDefined();
    expect(page.view.pairingOffer).not.toBeNull();

    const stale = after(page, healthSnapshot({ ...HELD, sourceHealth: 'stale' }));
    expect(stale).toEqual(withHealth(page, 'stale'));
    // And back.
    const live = after(stale, healthSnapshot(HELD));
    expect(live).toEqual(page);
  });

  it('[F09] takes only the health from one of a higher revision, so later deltas still apply', () => {
    const page = busyPage();
    const stale = after(
      page,
      healthSnapshot({
        ...HELD,
        revision: 9,
        lines: [tea1],
        state: 'READY',
        sourceHealth: 'stale',
      }),
    );
    expect(stale).toEqual(withHealth(page, 'stale'));

    const next = after(stale, received(deltaOn(page.view.basket!, [tea1])));
    expect(next.resync).toBe(false);
    expect(next.view.basket?.revision).toBe(5);
    expect(next.view.basket?.sourceHealth).toBe('stale');
  });

  it('[F09] changes nothing at all from a lower revision or an earlier generation', () => {
    const page = busyPage();
    for (const older of [
      { ...HELD, revision: 3, sourceHealth: 'stale' },
      { ...HELD, generation: 1, revision: 9, sourceHealth: 'stale' },
      { ...HELD, id: 'basket-a', generation: 1, sourceHealth: 'stale' },
    ] as const) {
      expect(after(page, healthSnapshot(older)), JSON.stringify(older)).toBe(page);
    }
    // The same snapshot at the revision held does change the health.
    expect(after(page, healthSnapshot({ ...HELD, sourceHealth: 'stale' }))).not.toBe(page);
  });

  it('[F09] changes nothing when the health it tells is the one held', () => {
    const page = busyPage();
    expect(after(page, healthSnapshot(HELD))).toBe(page);
    expect(after(page, healthSnapshot({ ...HELD, revision: 9 }))).toBe(page);
  });
});
