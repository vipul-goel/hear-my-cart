/*
 * Ready, End and edits after Ready, written from the lane states and the cashier action rules:
 * Ready is refused while any request is open and the shopper hears the reason once for that
 * request; a request sent while READY leaves the basket READY and blocks End; an edit after Ready
 * returns the basket to scanning, withdraws the review total and is announced; End from READY
 * completes the simulated checkout; End from SCANNING is a cancellation; nothing says paid.
 */
import { describe, expect, test } from 'vitest';

import type { CommandApplied } from '../../../src/commands/api.js';
import {
  BREAD,
  COFFEE,
  LaneHarness,
  TEA,
  announcementsIn,
  announcesIn,
  closeBlockedIn,
  deepCopy,
  effectsOf,
  expectApplied,
  publishedIn,
  spokenOccasions,
  stateChangesIn,
} from './lane-harness.js';

describe('[T11] Ready while a request is open', () => {
  test('[T11] Ready with no open request marks the basket READY and announces the review', () => {
    const h = new LaneHarness();
    h.loadSample();
    const scanning = h.basket;

    const step = h.ready();

    expectApplied(step, 'Ready');
    expect(h.basket).toMatchObject({ state: 'READY', totalPaise: 114_000 });
    expect(effectsOf(step).map((effect) => effect.type)).toEqual(['publish', 'announce']);
    expect(stateChangesIn(effectsOf(step))).toEqual([
      { basketId: scanning.id, from: 'SCANNING', to: 'READY', reason: 'ready' },
    ]);
    expect(announcesIn(effectsOf(step))).toEqual([
      { type: 'announce', to: h.target(), announcement: { kind: 'basketReady' } },
    ]);
  });

  test('[T11] Ready with a request open is refused and announced to the shopper once for that request; closeBlocked is published on every attempt', () => {
    const h = new LaneHarness();
    h.loadSample();
    const request = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    const scanning = deepCopy(h.basket);

    const first = h.ready();

    expect(first).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(closeBlockedIn(effectsOf(first))).toEqual([
      { requestId: request.requestId, action: 'ready' },
    ]);
    expect(announcesIn(effectsOf(first))).toEqual([
      {
        type: 'announce',
        to: h.target(),
        announcement: { kind: 'closeBlocked', requestId: request.requestId, action: 'ready' },
      },
    ]);
    expect(h.state.blockAnnouncedFor).toBe(request.requestId);
    expect(h.basket).toEqual(scanning);

    for (const attempt of [2, 3]) {
      const again = h.ready();
      expect(again, `attempt ${String(attempt)}`).toMatchObject({
        outcome: 'rejected',
        reason: 'requestOpen',
      });
      expect(closeBlockedIn(effectsOf(again))).toEqual([
        { requestId: request.requestId, action: 'ready' },
      ]);
      expect(announcementsIn(effectsOf(again)), `attempt ${String(attempt)}`).toEqual([]);
    }
    expect(h.basket).toEqual(scanning);
    expect(h.status(request.requestId)).toBe('QUEUED');
  });

  test('[T11] a later request that blocks Ready is announced once again, for that request', () => {
    const h = new LaneHarness();
    h.loadSample();
    const first = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    h.ready();
    expectApplied(
      h.request({
        type: 'withdraw',
        requestId: first.requestId,
        expectedVersion: h.requestNow(first.requestId).version,
      }),
      'The withdrawal',
    );
    const second = h.send(BREAD, { kind: 'remove' });

    const blocked = h.ready();

    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(announcementsIn(effectsOf(blocked))).toEqual([
      { kind: 'closeBlocked', requestId: second.requestId, action: 'ready' },
    ]);
    expect(h.state.blockAnnouncedFor).toBe(second.requestId);
    expect(announcementsIn(effectsOf(h.ready()))).toEqual([]);
  });

  test('[T08] [T11] an UNCERTAIN request blocks Ready', () => {
    const h = new LaneHarness();
    h.loadSample();
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expectApplied(h.request({ type: 'receipt', requestId }), 'The receipt');
    expectApplied(
      h.request({
        type: 'approve',
        requestId,
        expectedVersion: h.requestNow(requestId).version,
        line: h.line(COFFEE),
      }),
      'Change to 1',
    );
    // The register never answers: ten seconds after approval the request is UNCERTAIN.
    h.scheduler.advanceBy(10_000);
    expect(h.status(requestId)).toBe('UNCERTAIN');

    const blocked = h.ready();

    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(closeBlockedIn(effectsOf(blocked))).toEqual([{ requestId, action: 'ready' }]);
    expect(h.basket.state).toBe('SCANNING');
  });

  test('[T11] Ready on a READY basket is ignored', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    const ready = deepCopy(h.state);

    const again = h.ready();

    expect(again.outcome).toBe('ignored');
    expect(h.state).toEqual(ready);
  });
});

describe('[T11] a request sent while the basket is READY', () => {
  test('[T11] the basket stays READY and End is refused while the request is open; once it closes, End completes the checkout', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(h.basket.state).toBe('READY');

    const blocked = h.end();

    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(closeBlockedIn(effectsOf(blocked))).toEqual([{ requestId, action: 'end' }]);
    expect(announcementsIn(effectsOf(blocked))).toEqual([
      { kind: 'closeBlocked', requestId, action: 'end' },
    ]);
    expect(h.basket.state).toBe('READY');

    const again = h.end();
    expect(again).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(closeBlockedIn(effectsOf(again))).toEqual([{ requestId, action: 'end' }]);
    expect(announcementsIn(effectsOf(again))).toEqual([]);
    expect(h.basket.state).toBe('READY');

    expectApplied(
      h.request({ type: 'decline', requestId, expectedVersion: h.requestNow(requestId).version }),
      'Decline',
    );
    const ended = h.end();
    expectApplied(ended, 'End');
    expect(h.basket.state).toBe('CLOSED');
    expect(announcementsIn(effectsOf(ended))).toEqual([{ kind: 'checkoutCompleted' }]);
  });

  test('[T11] the reason is announced once per open request across End and Ready', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(announcementsIn(effectsOf(h.end()))).toEqual([
      { kind: 'closeBlocked', requestId, action: 'end' },
    ]);

    // The cashier scans tea: the basket is scanning again and the same request is still open.
    h.scan(TEA);
    expect(h.basket.state).toBe('SCANNING');
    const blocked = h.ready();

    expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(closeBlockedIn(effectsOf(blocked))).toEqual([{ requestId, action: 'ready' }]);
    expect(announcementsIn(effectsOf(blocked))).toEqual([]);
  });
});

interface Edit {
  readonly edit: string;
  readonly run: (h: LaneHarness) => CommandApplied;
  readonly total: number;
}

const EDITS: readonly Edit[] = [
  { edit: 'coffee set to one', run: (h) => h.setQuantity(COFFEE, 1), total: 90_000 },
  { edit: 'tea scanned', run: (h) => h.scan(TEA), total: 130_000 },
  { edit: 'the rice offer applied', run: (h) => h.riceOffer(), total: 110_000 },
];

describe('[T11] an edit after Ready', () => {
  test.each(EDITS)(
    '[T11] an edit after Ready ($edit) returns the basket to SCANNING: basketStateChanged (edited) before lineChanged, and the review is withdrawn',
    ({ run, total }) => {
      const h = new LaneHarness();
      h.loadSample();
      expectApplied(h.ready(), 'Ready');
      const review = h.basket;
      expect(review).toMatchObject({ state: 'READY', totalPaise: 114_000 });

      const applied = run(h);

      expect(h.basket.state).toBe('SCANNING');
      const published = publishedIn(applied.effects);
      expect(published.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
      expect(published[0]).toMatchObject({
        basketId: review.id,
        revision: review.revision + 1,
        payload: { from: 'READY', to: 'SCANNING', reason: 'edited' },
      });
      expect(published[1]).toMatchObject({ basketId: review.id, revision: review.revision + 2 });
      expect(h.basket.revision).toBe(review.revision + 2);
      expect(h.basket.totalPaise).toBe(total);
      expect(announcesIn(applied.effects)).toEqual([
        { type: 'announce', to: h.target(), announcement: { kind: 'reviewWithdrawn' } },
      ]);

      // Ready again reviews the updated total.
      const again = h.ready();
      expectApplied(again, 'Ready again');
      expect(h.basket).toMatchObject({ state: 'READY', totalPaise: total });
      expect(announcementsIn(effectsOf(again))).toEqual([{ kind: 'basketReady' }]);
    },
  );

  test('[T11] an edit on a SCANNING basket withdraws no review', () => {
    const h = new LaneHarness();
    h.loadSample();

    const applied = h.setQuantity(COFFEE, 1);

    expect(publishedIn(applied.effects).map((event) => event.kind)).toEqual(['lineChanged']);
    expect(announcementsIn(applied.effects)).toEqual([]);
    expect(h.basket.state).toBe('SCANNING');
  });

  test('[T11] a refused edit leaves a READY basket READY and withdraws nothing', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    const coffee = h.line(COFFEE);
    const ready = deepCopy(h.basket);
    const mark = h.mark();

    const attempt = h.tryCommand({
      type: 'SetQuantity',
      ...h.commandScope(),
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version + 1,
      absoluteQuantity: 1,
    });

    expect(attempt).toEqual({ ok: false, error: 'lineChanged' });
    expect(h.basket).toEqual(ready);
    expect(h.effectsSince(mark)).toEqual([]);
  });
});

describe('[T11] End', () => {
  test('[T11] End from READY completes the simulated checkout', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    const ready = h.basket;

    const ended = h.end();

    expectApplied(ended, 'End');
    expect(h.basket).toMatchObject({ id: ready.id, state: 'CLOSED', totalPaise: 114_000 });
    expect(effectsOf(ended).map((effect) => effect.type)).toEqual(['publish', 'announce']);
    expect(stateChangesIn(effectsOf(ended))).toEqual([
      { basketId: ready.id, from: 'READY', to: 'CLOSED', reason: 'checkoutCompleted' },
    ]);
    expect(announcesIn(effectsOf(ended))).toEqual([
      { type: 'announce', to: h.target(), announcement: { kind: 'checkoutCompleted' } },
    ]);
  });

  test('[T11] End from SCANNING cancels the lane, even with a request open, and is never announced as a completed checkout', () => {
    const h = new LaneHarness();
    h.loadSample();
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    const scanning = h.basket;

    const ended = h.end();

    expectApplied(ended, 'End from SCANNING');
    expect(h.basket.state).toBe('CLOSED');
    expect(effectsOf(ended).map((effect) => effect.type)).toEqual(['publish', 'announce']);
    expect(stateChangesIn(effectsOf(ended))).toEqual([
      { basketId: scanning.id, from: 'SCANNING', to: 'CLOSED', reason: 'laneCancelled' },
    ]);
    expect(announcementsIn(effectsOf(ended))).toEqual([
      { kind: 'laneEnded', reason: 'laneCancelled' },
    ]);
    expect(closeBlockedIn(effectsOf(ended))).toEqual([]);
    // The lane never changes a request itself; the published state change lets the server do it.
    expect(
      effectsOf(ended).filter((effect) => effect.type === 'card' || effect.type === 'command'),
    ).toEqual([]);
    expect(
      publishedIn(effectsOf(ended)).filter((event) => event.kind === 'requestChanged'),
    ).toEqual([]);
    expect(h.status(requestId)).toBe('QUEUED');
  });

  test('[T11] after End from SCANNING with a request open, Ready and End are refused as basketClosed before the open request is looked at', () => {
    const h = new LaneHarness();
    h.loadSample();
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expectApplied(h.end(), 'End from SCANNING');
    const closed = deepCopy(h.state);

    const ready = h.ready();
    const end = h.end();

    for (const step of [ready, end]) {
      expect(step).toMatchObject({ outcome: 'rejected', reason: 'basketClosed' });
      expect(effectsOf(step)).toEqual([]);
    }
    expect(h.state).toEqual(closed);
    expect(h.status(requestId)).toBe('QUEUED');
  });

  test('[T11] End on a CLOSED basket is refused with basketClosed and changes nothing', () => {
    const h = new LaneHarness();
    h.loadSample();
    expectApplied(h.ready(), 'Ready');
    expectApplied(h.end(), 'End');
    const closed = deepCopy(h.state);

    const again = h.end();

    expect(again).toMatchObject({ outcome: 'rejected', reason: 'basketClosed' });
    expect(effectsOf(again)).toEqual([]);
    expect(h.state).toEqual(closed);
  });
});

describe('[T11] nothing says paid', () => {
  test('[T11] no announcement or event of a lane life says paid or payment', () => {
    const h = new LaneHarness();
    h.loadSample();
    const { requestId } = h.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    h.ready();
    expectApplied(
      h.request({ type: 'decline', requestId, expectedVersion: h.requestNow(requestId).version }),
      'Decline',
    );
    expectApplied(h.ready(), 'Ready');
    h.scan(TEA);
    expectApplied(h.ready(), 'Ready again');
    expectApplied(h.end(), 'End');
    expectApplied(h.reset(), 'Reset');
    h.loadSample();
    expectApplied(h.end(), 'End from SCANNING');

    const kinds = new Set(announcementsIn(h.effects).map((announcement) => announcement.kind));
    expect([...kinds]).toEqual(
      expect.arrayContaining([
        'closeBlocked',
        'basketReady',
        'reviewWithdrawn',
        'checkoutCompleted',
      ]),
    );
    for (const said of spokenOccasions(h.effects)) {
      expect(said).not.toMatch(/paid|payment/i);
    }
    for (const event of h.recorder.events) {
      expect(JSON.stringify(event.payload)).not.toMatch(/paid|payment/i);
    }
  });
});
