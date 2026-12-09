/*
 * Freshness after a gap or a reset, and the register source's health in snapshots, written from
 * the event log and freshness rules, the fail-closed principle and the events contract. After a
 * gap revealed by an event, factual replies stay suspended until a snapshot at or after that event:
 * a snapshot older than it is refused, even one past the sequence the projection holds. After an
 * event of a later generation, only a snapshot of that generation at or after that event's
 * sequence is accepted. A factual reply needs a fresh projection and a live source, so a snapshot
 * taken while the source is stale gives a projected basket whose source is stale and never turns a
 * stale projection live; only a sourceHealthChanged that says live, or a snapshot whose source
 * health and basket both say live, does. The streams are real: numbered with `appendEvents` from
 * basket, request and source health changes.
 */
import { BasketSchema } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { Projection, Snapshot } from '../../../src/events/api.js';
import { createProjection, projectEvent, resync } from '../../../src/events/index.js';
import {
  buildStaleSourceStream,
  buildStream,
  deepCopy,
  must,
  normalized,
  type EventStream,
} from './event-harness.js';

/** A factual reply needs a fresh projection and a live source. */
function canAnswer(projection: Projection): boolean {
  return projection.fresh && projection.basket?.sourceHealth === 'live';
}

function fromSnapshot(snapshot: Snapshot): Projection {
  const projection = resync(createProjection(), snapshot);
  expect(projection.fresh).toBe(true);
  return projection;
}

/** The sequences at which the stream's source turned stale and then live again. */
function sourceChanges(stream: EventStream): { readonly stale: number; readonly live: number } {
  const changes = stream.points.flatMap(({ event }) =>
    event.kind === 'sourceHealthChanged'
      ? [{ sequence: event.sequence, health: event.payload.sourceHealth }]
      : [],
  );
  expect(changes.map(({ health }) => health)).toEqual(['stale', 'live']);
  return {
    stale: must(changes[0], 'the change to stale').sequence,
    live: must(changes[1], 'the change to live').sequence,
  };
}

/** The gap scenario: a projection holding sequence 2 is shown event 6. */
const HELD = 2;
const GAP_EVENT = HELD + 4;

describe('[T13] freshness after a gap', () => {
  test('[T13] after a gap revealed by event n, every snapshot older than n leaves the projection not fresh, even one past the sequence it holds and even once the missing events have arrived', () => {
    const stream = buildStream();
    const gap = projectEvent(fromSnapshot(stream.snapshot(1, HELD)), stream.event(1, GAP_EVENT));
    expect(gap.outcome).toBe('gap');
    expect(gap.projection).toMatchObject({
      fresh: false,
      lastSequence: HELD,
      highestShownSequence: GAP_EVENT,
    });
    const shown = gap.projection;
    const held = deepCopy(shown);

    for (let sequence = 0; sequence < GAP_EVENT; sequence += 1) {
      const next = resync(shown, stream.snapshot(1, sequence));
      expect(next, `the snapshot at ${String(sequence)} is refused`).toEqual(held);
      expect(canAnswer(next)).toBe(false);
    }

    // The missing events arrive after the gap event: none is applied, and the projection still
    // refuses every snapshot older than the gap event.
    let filled = shown;
    for (let sequence = HELD + 1; sequence < GAP_EVENT; sequence += 1) {
      const step = projectEvent(filled, stream.event(1, sequence));
      expect(step.outcome, `the event at ${String(sequence)}`).not.toBe('applied');
      expect(step.projection.fresh).toBe(false);
      filled = step.projection;
    }
    expect(filled.highestShownSequence).toBe(GAP_EVENT);
    const stillHeld = deepCopy(filled);
    for (let sequence = HELD + 1; sequence < GAP_EVENT; sequence += 1) {
      const next = resync(filled, stream.snapshot(1, sequence));
      expect(next, `the snapshot at ${String(sequence)} is refused`).toEqual(stillHeld);
      expect(canAnswer(next)).toBe(false);
    }
  });

  test('[T13] after a gap revealed by event n, a snapshot at n or after it makes the projection fresh, and the next event applies', () => {
    const stream = buildStream();
    const shown = projectEvent(
      fromSnapshot(stream.snapshot(1, HELD)),
      stream.event(1, GAP_EVENT),
    ).projection;
    expect(shown.fresh).toBe(false);

    for (const sequence of [GAP_EVENT, GAP_EVENT + 1, GAP_EVENT + 3]) {
      const next = resync(shown, stream.snapshot(1, sequence));
      expect(next, `the snapshot at ${String(sequence)}`).toMatchObject({
        fresh: true,
        lastSequence: sequence,
        highestShownSequence: sequence,
      });
      expect(normalized(next.basket)).toEqual(normalized(stream.basket(1, sequence)));
      expect(canAnswer(next)).toBe(true);

      const after = projectEvent(next, stream.event(1, sequence + 1));
      expect(after.outcome).toBe('applied');
      expect(normalized(after.projection.basket)).toEqual(
        normalized(stream.basket(1, sequence + 1)),
      );
    }
  });
});

describe('[T13] freshness after a reset', () => {
  test('[T13] after an event of a later generation at sequence k, a snapshot of that generation below k is refused, and one at k or after it is accepted', () => {
    const stream = buildStream();
    const k = stream.lastSequence(2) - 2;
    expect(k, 'the reset is revealed past the start of the new generation').toBeGreaterThan(1);
    const view = fromSnapshot(stream.snapshot(1, stream.lastSequence(1) - 1));

    const reset = projectEvent(view, stream.event(2, k));
    expect(reset.outcome).toBe('newGeneration');
    expect(reset.projection).toMatchObject({
      fresh: false,
      awaitedGeneration: 2,
      highestShownSequence: k,
    });
    const awaiting = reset.projection;
    const held = deepCopy(awaiting);

    for (let sequence = 0; sequence < k; sequence += 1) {
      const next = resync(awaiting, stream.snapshot(2, sequence));
      expect(next, `the snapshot at 2/${String(sequence)} is refused`).toEqual(held);
      expect(canAnswer(next)).toBe(false);
    }
    expect(resync(awaiting, stream.snapshot(1, stream.lastSequence(1)))).toEqual(held);

    for (const sequence of [k, k + 1, stream.lastSequence(2)]) {
      const next = resync(awaiting, stream.snapshot(2, sequence));
      expect(next, `the snapshot at 2/${String(sequence)}`).toMatchObject({
        fresh: true,
        lastSequence: sequence,
        awaitedGeneration: null,
        highestShownSequence: sequence,
      });
      expect(normalized(next.basket)).toEqual(normalized(stream.basket(2, sequence)));
      expect(canAnswer(next)).toBe(true);
    }
  });
});

describe('[T13] snapshots taken while the source is stale', () => {
  test('[T13] a snapshot taken while the source is stale, its basket saying live, gives a projected basket whose source is stale: the projection holds that basket and sequence, but no factual reply can use it', () => {
    const stream = buildStaleSourceStream();
    const { stale, live } = sourceChanges(stream);
    const taken = stream.snapshot(1, live - 1);
    expect(taken.sourceHealth).toBe('stale');
    expect(taken.basket.sourceHealth).toBe('live');

    // A new projection.
    const first = resync(createProjection(), taken);
    expect(first.lastSequence).toBe(taken.sequence);
    expect(first.fresh, 'freshness speaks only of the event sequence').toBe(true);
    expect(normalized(first.basket)).toEqual(
      normalized({ ...taken.basket, sourceHealth: 'stale' }),
    );
    expect(canAnswer(first)).toBe(false);

    // A live projection that missed the change to stale in a gap, then catches up from the
    // snapshot: the snapshot's source health is all that tells it the source is stale.
    const behind = fromSnapshot(stream.snapshot(1, stale - 1));
    expect(canAnswer(behind)).toBe(true);
    const gap = projectEvent(behind, stream.event(1, taken.sequence));
    expect(gap.outcome).toBe('gap');
    const caughtUp = resync(gap.projection, taken);
    expect(caughtUp).toMatchObject({ fresh: true, lastSequence: taken.sequence });
    expect(normalized(caughtUp.basket)).toEqual(normalized(stream.projected(1, taken.sequence)));
    expect(caughtUp.basket?.sourceHealth).toBe('stale');
    expect(canAnswer(caughtUp)).toBe(false);
  });

  test('[T13] a snapshot taken while the source is stale never turns a stale projection live, and neither does a snapshot whose basket says stale', () => {
    const stream = buildStaleSourceStream();
    const { stale, live } = sourceChanges(stream);

    // A projection that applied the change to stale.
    const turned = projectEvent(
      fromSnapshot(stream.snapshot(1, stale - 1)),
      stream.event(1, stale),
    );
    expect(turned.outcome).toBe('applied');
    expect(turned.projection.basket?.sourceHealth).toBe('stale');
    expect(canAnswer(turned.projection)).toBe(false);

    for (let sequence = stale + 1; sequence < live; sequence += 1) {
      const taken = stream.snapshot(1, sequence);
      expect(taken.sourceHealth).toBe('stale');
      expect(taken.basket.sourceHealth).toBe('live');
      const next = resync(turned.projection, taken);
      expect(next.lastSequence, `the snapshot at ${String(sequence)} is accepted`).toBe(sequence);
      expect(normalized(next.basket)).toEqual(normalized(stream.projected(1, sequence)));
      expect(next.basket?.sourceHealth).toBe('stale');
      expect(canAnswer(next)).toBe(false);
    }

    // A projection made stale by such a snapshot, then a later one taken while still stale.
    expect(stale + 1, 'two snapshots taken while the source is stale').toBeLessThan(live - 1);
    const madeStale = resync(createProjection(), stream.snapshot(1, stale + 1));
    expect(canAnswer(madeStale)).toBe(false);
    const later = resync(madeStale, stream.snapshot(1, live - 1));
    expect(later.lastSequence).toBe(live - 1);
    expect(later.basket?.sourceHealth).toBe('stale');
    expect(canAnswer(later)).toBe(false);

    // Taken once the source is live again, but with a basket that says stale: not live either.
    const liveAgain = stream.snapshot(1, live + 1);
    expect(liveAgain.sourceHealth).toBe('live');
    const staleBasket: Snapshot = {
      ...liveAgain,
      basket: BasketSchema.parse({ ...deepCopy(liveAgain.basket), sourceHealth: 'stale' }),
    };
    for (const projection of [turned.projection, madeStale, later]) {
      const next = resync(projection, staleBasket);
      expect(next.lastSequence).toBe(live + 1);
      expect(next.basket?.sourceHealth).toBe('stale');
      expect(canAnswer(next)).toBe(false);
    }
  });

  test('[T13] a later sourceHealthChanged that says live turns the projection live, and so does a snapshot whose source health and basket both say live', () => {
    const stream = buildStaleSourceStream();
    const { stale, live } = sourceChanges(stream);
    // Made stale by a snapshot, or by the change to stale and the basket events after it.
    const madeStale = resync(createProjection(), stream.snapshot(1, live - 1));
    const turned = projectEvent(
      fromSnapshot(stream.snapshot(1, stale - 1)),
      stream.event(1, stale),
    );
    expect(turned.outcome).toBe('applied');
    let followed = turned.projection;
    for (let sequence = stale + 1; sequence < live; sequence += 1) {
      const step = projectEvent(followed, stream.event(1, sequence));
      expect(step.outcome).toBe('applied');
      expect(step.projection.basket?.sourceHealth, 'a basket event keeps the source stale').toBe(
        'stale',
      );
      followed = step.projection;
    }

    for (const projection of [madeStale, followed]) {
      expect(projection.lastSequence).toBe(live - 1);
      expect(canAnswer(projection)).toBe(false);

      // The change to live, at the next sequence, then a basket event that keeps it live.
      const back = projectEvent(projection, stream.event(1, live));
      expect(back.outcome).toBe('applied');
      expect(normalized(back.projection.basket)).toEqual(normalized(stream.projected(1, live)));
      expect(back.projection.basket?.sourceHealth).toBe('live');
      expect(canAnswer(back.projection)).toBe(true);
      const next = projectEvent(back.projection, stream.event(1, live + 1));
      expect(next.outcome).toBe('applied');
      expect(next.projection.basket?.sourceHealth).toBe('live');
      expect(canAnswer(next.projection)).toBe(true);

      // A snapshot taken once the source is live again, its basket live too.
      for (const sequence of [live, live + 1]) {
        const taken = stream.snapshot(1, sequence);
        expect(taken.sourceHealth).toBe('live');
        expect(taken.basket.sourceHealth).toBe('live');
        const resynced = resync(projection, taken);
        expect(resynced).toMatchObject({ fresh: true, lastSequence: sequence });
        expect(normalized(resynced.basket)).toEqual(normalized(stream.basket(1, sequence)));
        expect(canAnswer(resynced)).toBe(true);
      }
    }
  });
});
