import {
  BasketIdSchema,
  BasketSchema,
  EventIdSchema,
  type Basket,
  type Event,
  type EventId,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { activeLineFor } from '../basket/index.js';
import { createProjection, projectEvent, resync, type Projection } from './index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  OTHER_LANE,
  RICE,
  Session,
  TEA,
  done,
  eventOf,
  only,
  projectAll,
} from './test-support.js';

type LineChangedEvent = Extract<Event, { readonly kind: 'lineChanged' }>;

/** A session with the sample loaded, and a projection fresh at its last event. */
function loaded(seed = 1): { readonly session: Session; readonly projection: Projection } {
  const session = new Session({ seed });
  done(session.loadSample());
  return { session, projection: resync(createProjection(), session.latest()) };
}

/** Projects one event that must apply. */
function apply(projection: Projection, event: Event): Projection {
  const step = projectEvent(projection, event);
  expect(step.outcome).toBe('applied');
  return step.projection;
}

let crafted = 0;
/** A new event ID for an event a test builds by hand. */
function craftedId(): EventId {
  crafted += 1;
  return EventIdSchema.parse(`evt-crafted-${String(crafted)}`);
}

/** The envelope of the event that would come next after what the projection holds. */
function nextEnvelope(projection: Projection): {
  readonly eventId: EventId;
  readonly basketId: Basket['id'];
  readonly generation: number;
  readonly sequence: number;
  readonly emittedAt: number;
  readonly revision: number;
} {
  const { basket, lastSequence } = projection;
  if (basket === null || lastSequence === null) throw new Error('the projection holds nothing');
  return {
    eventId: craftedId(),
    basketId: basket.id,
    generation: basket.generation,
    sequence: lastSequence + 1,
    emittedAt: 1,
    revision: basket.revision + 1,
  };
}

function lineChange(events: readonly Event[]): LineChangedEvent {
  return eventOf(events, 'lineChanged');
}

/** The projection's basket, which the test expects to be there. */
function basketOf(projection: Projection): Basket {
  if (projection.basket === null) throw new Error('the projection holds no basket');
  return projection.basket;
}

describe('before the first snapshot', () => {
  it('[T13] a new projection holds nothing and is not fresh', () => {
    const projection = createProjection();
    expect(projection).toEqual({
      basket: null,
      lastSequence: null,
      fresh: false,
      seenEventIds: new Set(),
      awaitedGeneration: null,
    });
    expect(Object.isFrozen(projection)).toBe(true);
    expect(createProjection().seenEventIds).not.toBe(projection.seenEventIds);
  });

  it('[T13] every event is a gap: nothing is applied, basketStarted included, and it stays not fresh', () => {
    const session = new Session();
    done(session.loadSample());
    done(session.scan(TEA));
    const empty = createProjection();
    const { projection, outcomes } = projectAll(empty, session.events);
    expect(outcomes).toEqual(['gap', 'gap', 'gap']);
    // Nothing is applied; only the generation of the events is recorded.
    expect(projection).toEqual({
      basket: null,
      lastSequence: null,
      fresh: false,
      seenEventIds: new Set(),
      awaitedGeneration: 1,
    });
    expect(projection.seenEventIds).toBe(empty.seenEventIds);
    for (const event of session.events) {
      const step = projectEvent(empty, event);
      expect(step.outcome, event.kind).toBe('gap');
      expect(step.projection, event.kind).toEqual(projection);
      // Once that generation is recorded, more of its events change nothing at all.
      const again = projectEvent(projection, event);
      expect(again.outcome, event.kind).toBe('gap');
      expect(again.projection, event.kind).toBe(projection);
    }
  });

  it('[T13] after an event of generation 2, a first snapshot of generation 1 is refused and one of generation 2 is taken', () => {
    const session = new Session();
    done(session.loadSample());
    const old = session.latest();
    const [, started] = session.reset();
    if (started === undefined) throw new Error('expected an event');
    const step = projectEvent(createProjection(), started);
    expect(step.outcome).toBe('gap');
    expect(step.projection).toMatchObject({
      basket: null,
      lastSequence: null,
      fresh: false,
      awaitedGeneration: 2,
    });
    expect(resync(step.projection, old)).toBe(step.projection);

    const first = resync(step.projection, session.latest());
    expect(first.fresh).toBe(true);
    expect(first.awaitedGeneration).toBeNull();
    expect(first.basket).toEqual(session.basket);
    expect(basketOf(first).generation).toBe(2);
  });

  it('[T13] the first snapshot makes the projection fresh at its sequence', () => {
    const session = new Session();
    done(session.loadSample());
    const snapshot = session.latest();
    const projection = resync(createProjection(), snapshot);
    expect(projection.fresh).toBe(true);
    expect(projection.lastSequence).toBe(1);
    expect(projection.basket).toEqual(session.basket);
    expect(projection.basket).not.toBe(snapshot.basket);
    expect(projection.seenEventIds.size).toBe(0);
  });
});

describe('duplicates and replays', () => {
  it('[T05] [T13] a duplicate event ID is ignored: the second delivery changes nothing', () => {
    const { session, projection } = loaded();
    const change = only(done(session.setQuantity(COFFEE, 1)));
    const once = apply(projection, change);
    expect(activeLineFor(basketOf(once), COFFEE)?.quantity).toBe(1);
    expect(once.seenEventIds).toEqual(new Set([change.eventId]));

    const twice = projectEvent(once, change);
    expect(twice.outcome).toBe('duplicate');
    expect(twice.projection).toBe(once);

    // Still a duplicate after later events, and still nothing changes.
    const later = apply(once, only(done(session.scan(TEA))));
    const replay = projectEvent(later, change);
    expect(replay.outcome).toBe('duplicate');
    expect(replay.projection).toBe(later);
    expect(activeLineFor(basketOf(later), COFFEE)?.quantity).toBe(1);
  });

  it('[T13] an event at or below the last sequence is older and changes nothing', () => {
    const session = new Session();
    done(session.loadSample());
    done(session.scan(TEA));
    done(session.setQuantity(BREAD, 0));
    // Resynced at the end: no event was seen by ID, so each is judged by its sequence.
    const projection = resync(createProjection(), session.latest());
    for (const event of session.events) {
      const step = projectEvent(projection, event);
      expect(step.outcome, String(event.sequence)).toBe('older');
      expect(step.projection).toBe(projection);
    }
  });

  it('[T13] a replayed or reordered event never moves the revision backwards', () => {
    const { session, projection } = loaded();
    const start = session.events.length;
    done(session.scan(TEA));
    done(session.setQuantity(COFFEE, 1));
    done(session.offer(RICE));
    done(session.ready());
    const fresh = projectAll(projection, session.eventsAfter(start)).projection;
    const latest = basketOf(fresh);
    expect(latest.revision).toBe(5);
    expect(latest).toEqual(session.basket);

    // Every earlier event again, newest first and then oldest first.
    const replayed = [...session.events].reverse().concat(session.events);
    const { projection: after, outcomes } = projectAll(fresh, replayed);
    expect(new Set(outcomes)).toEqual(new Set(['duplicate', 'older']));
    expect(after).toBe(fresh);
    expect(basketOf(after).revision).toBe(5);
  });

  it('[T13] an event of an earlier generation is older', () => {
    const session = new Session();
    done(session.loadSample());
    const firstGeneration = [...session.events];
    session.reset();
    done(session.scan(COFFEE));
    const projection = resync(createProjection(), session.latest());
    expect(basketOf(projection).generation).toBe(2);
    const { projection: after, outcomes } = projectAll(projection, firstGeneration);
    expect(outcomes).toEqual(['older', 'older']);
    expect(after).toBe(projection);
  });

  it('[T13] an event of the projected generation from another basket is older and changes nothing', () => {
    const { session, projection } = loaded();
    const other = new Session({ seed: 2 });
    done(other.loadSample());
    done(other.scan(TEA));
    const foreign = other.events.at(-1);
    if (foreign === undefined) throw new Error('no event');
    expect(foreign.generation).toBe(basketOf(projection).generation);
    expect(foreign.sequence).toBe(2);
    expect(projection.lastSequence).toBe(1);
    const step = projectEvent(projection, foreign);
    expect(step.outcome).toBe('older');
    expect(step.projection).toBe(projection);
    // The projected basket's own next event still applies.
    apply(projection, only(done(session.scan(TEA))));
  });
});

describe('gaps', () => {
  it('[T13] an event more than one past the last sequence is a gap: not applied, and the projection is not fresh', () => {
    const { session, projection } = loaded();
    const skipped = only(done(session.scan(TEA)));
    const beyond = only(done(session.scan(FILTER_COFFEE)));
    const step = projectEvent(projection, beyond);
    expect(step.outcome).toBe('gap');
    expect(step.projection.fresh).toBe(false);
    expect(step.projection.basket).toBe(projection.basket);
    expect(step.projection.lastSequence).toBe(projection.lastSequence);
    expect(step.projection.seenEventIds).toBe(projection.seenEventIds);
    expect(skipped.sequence).toBe(2);
  });

  it('[T13] while not fresh no event is applied, not even the next one in sequence', () => {
    const { session, projection } = loaded();
    const skipped = only(done(session.scan(TEA)));
    const beyond = only(done(session.scan(FILTER_COFFEE)));
    const later = only(done(session.scan(BREAD)));
    const stale = projectEvent(projection, beyond).projection;
    for (const event of [skipped, beyond, later]) {
      const step = projectEvent(stale, event);
      expect(step.outcome, String(event.sequence)).toBe('gap');
      expect(step.projection).toBe(stale);
    }
    expect(basketOf(stale)).toEqual(session.truthAt(1, 1));
  });

  it('[T13] only a snapshot makes it fresh again, and then the next event applies', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    const stale = projectEvent(projection, only(done(session.scan(FILTER_COFFEE)))).projection;
    expect(stale.fresh).toBe(false);
    const resynced = resync(stale, session.latest());
    expect(resynced.fresh).toBe(true);
    expect(resynced.lastSequence).toBe(3);
    expect(resynced.basket).toEqual(session.basket);
    const next = apply(resynced, only(done(session.setQuantity(TEA, 0))));
    expect(next.basket).toEqual(session.basket);
  });

  it('[T13] a snapshot older than what the projection holds is refused and the projection is unchanged', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    done(session.scan(BREAD));
    const fresh = resync(projection, session.latest());
    expect(fresh.lastSequence).toBe(3);
    for (const sequence of [0, 1, 2]) {
      expect(resync(fresh, session.snapshotAt(1, sequence)), String(sequence)).toBe(fresh);
    }
    // Not fresh after a gap: older snapshots are refused all the same.
    done(session.scan(COFFEE));
    const stale = projectEvent(fresh, only(done(session.scan(COFFEE)))).projection;
    expect(stale.fresh).toBe(false);
    for (const sequence of [0, 1, 2]) {
      expect(resync(stale, session.snapshotAt(1, sequence)), String(sequence)).toBe(stale);
    }
  });

  it('[T13] a snapshot at the last sequence does not end a gap, but a fresh projection takes the same state again', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    const stale = projectEvent(projection, only(done(session.scan(BREAD)))).projection;
    expect(resync(stale, session.snapshotAt(1, 1))).toBe(stale);
    const healed = resync(stale, session.snapshotAt(1, 2));
    expect(healed.fresh).toBe(true);
    expect(healed.lastSequence).toBe(2);

    const again = resync(healed, session.snapshotAt(1, 2));
    expect(again.fresh).toBe(true);
    expect(again.lastSequence).toBe(2);
    expect(again.basket).toEqual(healed.basket);
  });

  it('[T13] an event that was not applied is not recorded, so it applies when delivered again after a resync', () => {
    const { session, projection } = loaded();
    const second = only(done(session.scan(TEA)));
    const third = only(done(session.scan(BREAD)));
    const stale = projectEvent(projection, third).projection;
    expect(projectEvent(stale, second).outcome).toBe('gap');
    expect(stale.seenEventIds.has(third.eventId)).toBe(false);
    const resynced = resync(stale, session.snapshotAt(1, second.sequence));
    expect(resynced.fresh).toBe(true);
    const caughtUp = apply(resynced, third);
    expect(caughtUp.basket).toEqual(session.basket);
  });
});

describe('a later generation', () => {
  it('[T13] an event of a later generation makes the projection not fresh and is not applied', () => {
    const { session, projection } = loaded();
    const [closed, started] = session.reset();
    if (closed === undefined || started === undefined) throw new Error('expected two events');
    const atClose = apply(projection, closed);
    expect(basketOf(atClose).state).toBe('CLOSED');
    const step = projectEvent(atClose, started);
    expect(step.outcome).toBe('newGeneration');
    expect(step.projection.fresh).toBe(false);
    expect(step.projection.basket).toBe(atClose.basket);
    expect(step.projection.lastSequence).toBe(atClose.lastSequence);
    expect(step.projection.seenEventIds).toBe(atClose.seenEventIds);
    expect(atClose.awaitedGeneration).toBeNull();
    expect(step.projection.awaitedGeneration).toBe(2);
  });

  it('[T13] it stays not fresh until a snapshot of that generation arrives, then follows the new generation', () => {
    const { session, projection } = loaded();
    const generationOne = [...session.events];
    const [closed, started] = session.reset();
    if (closed === undefined || started === undefined) throw new Error('expected two events');
    const scan = only(done(session.scan(TEA)));
    const atClose = apply(projection, closed);
    let current = projectEvent(atClose, started).projection;
    // More events of the new generation, and snapshots of the old one, change nothing.
    const step = projectEvent(current, scan);
    expect(step.outcome).toBe('newGeneration');
    expect(step.projection).toBe(current);
    for (const event of generationOne) {
      expect(resync(current, session.snapshotAt(1, event.sequence))).toBe(current);
    }
    expect(resync(current, session.snapshotAt(1, closed.sequence))).toBe(current);
    expect(current.awaitedGeneration).toBe(2);

    current = resync(current, session.snapshotAt(2, 0));
    expect(current.fresh).toBe(true);
    expect(current.awaitedGeneration).toBeNull();
    expect(basketOf(current).generation).toBe(2);
    expect(current.lastSequence).toBe(0);
    expect(current.seenEventIds.size).toBe(0);
    // The old generation is older now, and the new one applies in order.
    expect(projectAll(current, [...generationOne, closed]).outcomes).toEqual([
      'older',
      'older',
      'older',
    ]);
    current = apply(current, scan);
    expect(current.basket).toEqual(session.basket);
  });

  it('[T13] once the projection holds a later generation, a snapshot of an earlier one is refused', () => {
    const session = new Session();
    done(session.loadSample());
    const old = session.latest();
    session.reset();
    const projection = resync(createProjection(), session.latest());
    expect(resync(projection, old)).toBe(projection);
  });

  it('[T13] after an event of a later generation, a late snapshot of the old generation is refused even past the held sequence', () => {
    const { session, projection } = loaded();
    // The old generation moved on before the reset; the projection was not shown those events.
    done(session.scan(TEA));
    const late = session.latest();
    const [closed, started] = session.reset();
    if (closed === undefined || started === undefined) throw new Error('expected two events');
    expect(late.sequence).toBe(2);
    expect(projection.lastSequence).toBe(1);

    const step = projectEvent(projection, started);
    expect(step.outcome).toBe('newGeneration');
    const waiting = step.projection;
    expect(resync(waiting, late)).toBe(waiting);
    expect(resync(waiting, session.snapshotAt(1, closed.sequence))).toBe(waiting);
    // Events of the old generation do not end the wait either.
    const gap = projectEvent(waiting, closed);
    expect(gap.outcome).toBe('gap');
    expect(gap.projection).toBe(waiting);
    expect(resync(gap.projection, late)).toBe(waiting);

    const caughtUp = resync(waiting, session.latest());
    expect(caughtUp.fresh).toBe(true);
    expect(caughtUp.basket).toEqual(session.basket);
    expect(basketOf(caughtUp).generation).toBe(2);
  });

  it('[T13] it waits for the latest generation it has been shown: one in between is refused, a later one is taken', () => {
    const { session, projection } = loaded();
    const [, startedTwo] = session.reset();
    const two = session.latest();
    const [, startedThree] = session.reset();
    const three = session.latest();
    if (startedTwo === undefined || startedThree === undefined) throw new Error('expected events');

    const waitingTwo = projectEvent(projection, startedTwo).projection;
    const step = projectEvent(waitingTwo, startedThree);
    expect(step.outcome).toBe('newGeneration');
    const waitingThree = step.projection;
    expect(waitingThree).not.toBe(waitingTwo);
    expect(waitingThree.fresh).toBe(false);
    expect(waitingTwo.awaitedGeneration).toBe(2);
    expect(waitingThree.awaitedGeneration).toBe(3);
    // Shown the second generation again, it still waits for the third.
    expect(projectEvent(waitingThree, startedTwo).projection).toBe(waitingThree);
    expect(resync(waitingThree, two)).toBe(waitingThree);

    // Shown only the second, a snapshot of the third is later still, and is taken.
    const fromTwo = resync(waitingTwo, three);
    expect(fromTwo.fresh).toBe(true);
    expect(fromTwo.awaitedGeneration).toBeNull();
    expect(basketOf(fromTwo).generation).toBe(3);
    const fromThree = resync(waitingThree, three);
    expect(fromThree.fresh).toBe(true);
    expect(fromThree.awaitedGeneration).toBeNull();
    expect(fromThree.basket).toEqual(session.basket);
  });

  it('[T13] awaitedGeneration is null on a new projection, set by an event of a later generation, and keeps the largest', () => {
    expect(createProjection().awaitedGeneration).toBeNull();
    const { session, projection } = loaded();
    expect(projection.awaitedGeneration).toBeNull();
    const [, startedTwo] = session.reset();
    const [, startedThree] = session.reset();
    if (startedTwo === undefined || startedThree === undefined) throw new Error('expected events');

    const two = projectEvent(projection, startedTwo);
    expect(two.outcome).toBe('newGeneration');
    expect(two.projection.awaitedGeneration).toBe(2);
    const three = projectEvent(two.projection, startedThree);
    expect(three.outcome).toBe('newGeneration');
    expect(three.projection.awaitedGeneration).toBe(3);
    expect(three.projection).toEqual({ ...projection, fresh: false, awaitedGeneration: 3 });
    // Shown in the other order, it keeps the larger one and nothing changes.
    const threeFirst = projectEvent(projection, startedThree).projection;
    const thenTwo = projectEvent(threeFirst, startedTwo);
    expect(thenTwo.outcome).toBe('newGeneration');
    expect(thenTwo.projection).toBe(threeFirst);
    expect(thenTwo.projection.awaitedGeneration).toBe(3);
  });

  it('[T13] an accepted snapshot of the awaited generation or a later one clears awaitedGeneration; a refused one leaves it', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    const late = session.latest();
    const [, startedTwo] = session.reset();
    const two = session.latest();
    session.reset();
    const three = session.latest();
    if (startedTwo === undefined) throw new Error('expected an event');
    const waiting = projectEvent(projection, startedTwo).projection;

    const refused = resync(waiting, late);
    expect(refused).toBe(waiting);
    expect(refused.awaitedGeneration).toBe(2);
    const atTwo = resync(waiting, two);
    expect(atTwo).toMatchObject({ fresh: true, awaitedGeneration: null, lastSequence: 0 });
    const atThree = resync(waiting, three);
    expect(atThree).toMatchObject({ fresh: true, awaitedGeneration: null, lastSequence: 0 });
    expect(basketOf(atThree).generation).toBe(3);
  });

  it('[T13] awaitedGeneration is never set on a fresh projection, and no event applies while it is set', () => {
    const { session, projection } = loaded();
    const scan = only(done(session.scan(TEA)));
    const [closed, started] = session.reset();
    if (closed === undefined || started === undefined) throw new Error('expected two events');
    const next = only(done(session.scan(BREAD)));

    const waiting = projectEvent(projection, started).projection;
    expect(waiting).toMatchObject({ fresh: false, awaitedGeneration: 2 });
    // The next event of the held generation does not apply while a later one is awaited.
    const held = projectEvent(waiting, scan);
    expect(held.outcome).toBe('gap');
    expect(held.projection).toBe(waiting);
    expect(basketOf(held.projection)).toBe(basketOf(projection));
    // A copy edited to say fresh while it still waits is treated as not fresh.
    const edited = projectEvent({ ...waiting, fresh: true }, scan);
    expect(edited.outcome).toBe('gap');
    expect(edited.projection).toMatchObject({
      fresh: false,
      awaitedGeneration: 2,
      lastSequence: 1,
    });
    expect(basketOf(edited.projection)).toBe(basketOf(projection));

    const caughtUp = resync(waiting, session.snapshotAt(2, started.sequence));
    const after = apply(caughtUp, next);
    for (const each of [projection, waiting, held.projection, caughtUp, after]) {
      expect(each.fresh && each.awaitedGeneration !== null).toBe(false);
    }
    expect(caughtUp).toMatchObject({ fresh: true, awaitedGeneration: null });
    expect(after).toMatchObject({ fresh: true, awaitedGeneration: null });
    expect(after.basket).toEqual(session.basket);
  });

  it('[T13] a copy of a waiting projection keeps awaitedGeneration and still refuses a snapshot of the old generation', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    const late = session.latest();
    const [, started] = session.reset();
    if (started === undefined) throw new Error('expected an event');
    const copy: Projection = { ...projectEvent(projection, started).projection };
    expect(copy.awaitedGeneration).toBe(2);
    expect(resync(copy, late)).toBe(copy);

    const caughtUp = resync(copy, session.latest());
    expect(caughtUp.fresh).toBe(true);
    expect(caughtUp.awaitedGeneration).toBeNull();
    expect(caughtUp.basket).toEqual(session.basket);
  });
});

describe('applying each kind from its own data', () => {
  it('[F07] sampleLoaded sets the lines, total and revision', () => {
    const session = new Session();
    const projection = resync(createProjection(), session.latest());
    expect(basketOf(projection)).toMatchObject({ revision: 0, lines: [], totalPaise: 0 });
    const loadedSample = apply(projection, only(done(session.loadSample())));
    expect(basketOf(loadedSample)).toEqual(session.basket);
    expect(basketOf(loadedSample)).toMatchObject({ revision: 1, totalPaise: 114_000 });
    expect(basketOf(loadedSample).lines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 1],
      [TEA, 1],
    ]);
  });

  it('[F07] lineChanged replaces the line in its place, a new line goes at the end, and a removed line stays', () => {
    const { session, projection } = loaded();
    let current = apply(projection, only(done(session.scan(TEA))));
    expect(basketOf(current).lines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 1],
      [TEA, 2],
    ]);
    current = apply(current, only(done(session.scan(FILTER_COFFEE))));
    current = apply(current, only(done(session.setQuantity(BREAD, 0))));
    current = apply(current, only(done(session.scan(BREAD))));
    expect(basketOf(current).lines.map((line) => [line.sku, line.quantity])).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 0],
      [TEA, 2],
      [FILTER_COFFEE, 1],
      [BREAD, 1],
    ]);
    expect(current.basket).toEqual(session.basket);
    // 114 000 + 16 000 (tea) + 26 000 (filter coffee) - 10 000 (bread removed) + 10 000 (bread again)
    expect(basketOf(current)).toMatchObject({ revision: 5, totalPaise: 156_000 });
  });

  it('[F07] basketStateChanged sets the state and revision', () => {
    const { session, projection } = loaded();
    const ready = apply(projection, only(done(session.ready())));
    expect(basketOf(ready)).toMatchObject({ state: 'READY', revision: 2 });
    const events = done(session.scan(TEA));
    const edited = apply(ready, events[0] ?? lineChange(events));
    expect(basketOf(edited)).toMatchObject({ state: 'SCANNING', revision: 3 });
    expect(basketOf(edited).lines).toEqual(basketOf(ready).lines);
    const scanned = apply(edited, lineChange(events));
    expect(scanned.basket).toEqual(session.basket);
  });

  it('[F07] sourceHealthChanged sets the source health, keeps the revision, and leaves the projection fresh', () => {
    const { session, projection } = loaded();
    const stale = apply(projection, session.sourceHealth('stale'));
    expect(basketOf(stale)).toMatchObject({ sourceHealth: 'stale', revision: 1 });
    expect(stale.fresh).toBe(true);
    expect(stale.lastSequence).toBe(2);
    const live = apply(stale, session.sourceHealth('live'));
    expect(basketOf(live).sourceHealth).toBe('live');
    expect(live.basket).toEqual(session.basket);
  });

  it('[F07] requestChanged, pairingChanged and closeBlocked advance the last sequence and leave the basket as it is', () => {
    const { session, projection } = loaded();
    let current = projection;
    for (const event of [
      session.requestQueued(),
      session.pairing('issued'),
      session.closeBlocked('end'),
    ]) {
      const next = apply(current, event);
      expect(next.lastSequence, event.kind).toBe(event.sequence);
      expect(next.basket, event.kind).toBe(current.basket);
      expect(next.seenEventIds.has(event.eventId), event.kind).toBe(true);
      current = next;
    }
    expect(current.lastSequence).toBe(4);
    expect(current.basket).toEqual(session.basket);
  });
});

describe('an event that does not fit what the projection holds', () => {
  it('[T13] a basket change at the next sequence whose revision is not above the projected one is a gap, and the revision stays', () => {
    const { session, projection } = loaded();
    const change = lineChange(done(session.scan(TEA)));
    const revision = basketOf(projection).revision;
    for (const wrong of [revision, revision - 1]) {
      const step = projectEvent(projection, { ...change, revision: wrong });
      expect(step.outcome, String(wrong)).toBe('gap');
      expect(step.projection.fresh).toBe(false);
      expect(basketOf(step.projection).revision).toBe(revision);
      expect(step.projection.lastSequence).toBe(projection.lastSequence);
    }
    expect(projectEvent(projection, change).outcome).toBe('applied');
  });

  it('[T13] a basket change that skips a revision is a gap', () => {
    const { session, projection } = loaded();
    const change = lineChange(done(session.scan(TEA)));
    const step = projectEvent(projection, { ...change, revision: change.revision + 1 });
    expect(step.outcome).toBe('gap');
    expect(step.projection.fresh).toBe(false);
  });

  it('[T13] a line change that does not start from the projected line, or adds a line ID already held, is a gap', () => {
    const { session, projection } = loaded();
    const change = lineChange(done(session.setQuantity(COFFEE, 1)));
    const { before } = change.payload;
    if (before === null) throw new Error('a quantity change has a before line');
    const otherBefore = { ...before, quantity: 3, extendedNetPaise: 3 * before.unitPricePaise };
    expect(
      projectEvent(projection, { ...change, payload: { ...change.payload, before: otherBefore } })
        .outcome,
    ).toBe('gap');

    const created = lineChange(done(new Session().scan(TEA)));
    const heldId = basketOf(projection).lines[1]?.lineId;
    if (heldId === undefined) throw new Error('no second line');
    const duplicateLine: LineChangedEvent = {
      ...created,
      ...nextEnvelope(projection),
      payload: { ...created.payload, after: { ...created.payload.after, lineId: heldId } },
    };
    expect(projectEvent(projection, duplicateLine).outcome).toBe('gap');
    expect(projectEvent(projection, change).outcome).toBe('applied');
  });

  it('[T13] a line change on a basket that is not SCANNING is a gap', () => {
    const { session, projection } = loaded();
    const ready = apply(projection, only(done(session.ready())));
    const change = lineChange(done(session.scan(TEA)));
    const withoutEdit: LineChangedEvent = { ...change, ...nextEnvelope(ready) };
    const step = projectEvent(ready, withoutEdit);
    expect(step.outcome).toBe('gap');
    expect(basketOf(step.projection).state).toBe('READY');
  });

  it('[T13] a state change from a state the projection does not hold is a gap', () => {
    const { projection } = loaded();
    const step = projectEvent(projection, {
      ...nextEnvelope(projection),
      kind: 'basketStateChanged',
      payload: { from: 'READY', to: 'SCANNING', reason: 'edited' },
    });
    expect(step.outcome).toBe('gap');
    expect(basketOf(step.projection).state).toBe('SCANNING');
  });

  it('[T13] a basketStarted after sequence 0 is a gap', () => {
    const { projection } = loaded();
    const basket = basketOf(projection);
    const step = projectEvent(projection, {
      ...nextEnvelope(projection),
      revision: 0,
      kind: 'basketStarted',
      payload: { mode: basket.mode, lane: basket.lane },
    });
    expect(step.outcome).toBe('gap');
    expect(step.projection.fresh).toBe(false);
  });

  it('[T13] a change that would leave a basket the record refuses is a gap', () => {
    const { session, projection } = loaded();
    const change = lineChange(done(session.scan(TEA)));
    const wrongTotal: LineChangedEvent = {
      ...change,
      payload: { ...change.payload, totalPaise: change.payload.totalPaise + 1 },
    };
    const step = projectEvent(projection, wrongTotal);
    expect(step.outcome).toBe('gap');
    expect(basketOf(step.projection)).toEqual(session.truthAt(1, 1));
  });
});

describe('resync', () => {
  it('[T13] a snapshot of another basket, lane or mode, at a lower revision, or that the schemas refuse, is refused', () => {
    const { session, projection } = loaded();
    done(session.scan(TEA));
    const latest = session.latest();
    const basket = latest.basket;
    const refused: Record<string, { readonly basket: Basket; readonly sequence: number }> = {
      'another basket of the generation': {
        basket: { ...basket, id: BasketIdSchema.parse('basket-elsewhere') },
        sequence: latest.sequence,
      },
      'another lane': { basket: { ...basket, generation: 2, lane: OTHER_LANE }, sequence: 0 },
      'another mode': {
        basket: { ...basket, generation: 2, mode: 'solo', lane: null },
        sequence: 0,
      },
      'a lower revision': { basket: { ...basket, revision: 0 }, sequence: latest.sequence + 3 },
      'a total that is not the sum': {
        basket: { ...basket, totalPaise: basket.totalPaise + 1 },
        sequence: latest.sequence,
      },
      'a negative sequence': { basket, sequence: -1 },
      'a fractional sequence': { basket, sequence: 2.5 },
    };
    for (const [name, snapshot] of Object.entries(refused)) {
      expect(resync(projection, snapshot), name).toBe(projection);
    }
    expect(resync(projection, latest).fresh).toBe(true);
  });

  it('[T13] a resync within the generation keeps the seen IDs, and one of another generation starts afresh', () => {
    const { session, projection } = loaded();
    const scan = only(done(session.scan(TEA)));
    const applied = apply(projection, scan);
    done(session.scan(BREAD));
    const resynced = resync(applied, session.latest());
    expect(resynced.seenEventIds).toBe(applied.seenEventIds);
    expect(projectEvent(resynced, scan).outcome).toBe('duplicate');

    session.reset();
    const next = resync(resynced, session.latest());
    expect(basketOf(next).generation).toBe(2);
    expect(next.seenEventIds.size).toBe(0);
  });
});

describe('records', () => {
  it('[F07] projections and their baskets are frozen copies that share nothing with their inputs', () => {
    const session = new Session();
    done(session.loadSample());
    const snapshot = JSON.parse(JSON.stringify(session.latest())) as {
      readonly basket: Basket;
      readonly sequence: number;
    };
    const text = JSON.stringify(snapshot);
    const projection = resync(createProjection(), snapshot);
    expect(JSON.stringify(snapshot)).toBe(text);
    expect(Object.isFrozen(snapshot.basket)).toBe(false);
    const basket = basketOf(projection);
    expect(basket).not.toBe(snapshot.basket);
    expect(Object.isFrozen(projection)).toBe(true);
    expect(Object.isFrozen(basket)).toBe(true);
    expect(Object.isFrozen(basket.lines)).toBe(true);
    for (const line of basket.lines) expect(Object.isFrozen(line)).toBe(true);

    const change = lineChange(done(session.scan(TEA)));
    const step = projectEvent(projection, change);
    expect(Object.isFrozen(step)).toBe(true);
    const changed = basketOf(step.projection).lines.find(
      (line) => line.lineId === change.payload.after.lineId,
    );
    expect(changed).toEqual(change.payload.after);
    expect(changed).not.toBe(change.payload.after);
    expect(BasketSchema.safeParse(step.projection.basket).success).toBe(true);
  });
});
