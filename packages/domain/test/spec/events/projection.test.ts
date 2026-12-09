/*
 * The projection a consumer keeps of one basket, written from the event log and freshness rules
 * and the events contract: duplicate event IDs are ignored; an event at or below the last sequence
 * is older and changes nothing; a gap makes the projection stale, and while stale nothing is
 * applied until a snapshot arrives; an event of a later generation makes it stale until a snapshot
 * of that generation; a snapshot older than what the projection holds is refused. The streams are
 * real: numbered with `appendEvents` from basket and request changes.
 */
import {
  BasketIdSchema,
  type Event,
  type EventId,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { createBasket, loadSample, scanItem } from '../../../src/basket/index.js';
import type { EventDraft } from '../../../src/effects.js';
import type { Projection, ProjectionOutcome, Snapshot } from '../../../src/events/api.js';
import {
  appendEvents,
  createEventLog,
  createProjection,
  projectEvent,
  resync,
} from '../../../src/events/index.js';
import {
  createIdSource,
  createSeededRandom,
  type RandomSource,
} from '../../../src/kernel/index.js';
import {
  COFFEE,
  LANE,
  START_MS,
  TEA,
  buildStream,
  deepCopy,
  deliveryPlan,
  demoCatalog,
  must,
  normalized,
  unwrap,
  type EventStream,
  type StreamPoint,
} from './event-harness.js';

/** The approved write that set coffee from two to one in the first generation. */
function coffeeChange(stream: EventStream): StreamPoint {
  return must(
    stream.points.find(
      ({ event }) =>
        event.generation === 1 &&
        event.kind === 'lineChanged' &&
        event.payload.cause === 'setQuantity' &&
        event.payload.after.sku === COFFEE &&
        event.payload.after.quantity === 1,
    ),
    'the coffee change',
  );
}

function fromSnapshot(snapshot: Snapshot): Projection {
  const projection = resync(createProjection(), snapshot);
  expect(projection.fresh).toBe(true);
  return projection;
}

describe('[T13] a projection and its snapshots', () => {
  test('[T13] a projection starts empty and not fresh, and its first snapshot makes it fresh', () => {
    const stream = buildStream();
    const empty = createProjection();

    expect(empty.basket).toBeNull();
    expect(empty.lastSequence).toBeNull();
    expect(empty.fresh).toBe(false);
    expect(empty.seenEventIds.size).toBe(0);

    const projection = resync(empty, stream.snapshot(1, 3));
    expect(projection.fresh).toBe(true);
    expect(projection.lastSequence).toBe(3);
    expect(normalized(projection.basket)).toEqual(normalized(stream.basket(1, 3)));
  });

  test('[T13] a snapshot older than what the projection holds is refused', () => {
    const stream = buildStream();
    let projection = fromSnapshot(stream.snapshot(1, 8));
    let held = deepCopy(projection);

    expect(resync(projection, stream.snapshot(1, 5))).toEqual(held);

    projection = resync(projection, stream.snapshot(2, 3));
    expect(projection.lastSequence).toBe(3);
    held = deepCopy(projection);
    expect(resync(projection, stream.snapshot(1, stream.lastSequence(1)))).toEqual(held);
    expect(resync(projection, stream.snapshot(2, 1))).toEqual(held);
  });
});

describe('[T05] [T13] replayed events', () => {
  test('[T05] [T13] a replayed coffee change is ignored as a duplicate: the projection applies it once', () => {
    const stream = buildStream();
    const change = coffeeChange(stream);
    const before = fromSnapshot(stream.snapshot(1, change.event.sequence - 1));

    const applied = projectEvent(before, change.event);
    expect(applied.outcome).toBe('applied');
    expect(applied.projection.lastSequence).toBe(change.event.sequence);
    expect(normalized(applied.projection.basket)).toEqual(normalized(change.basket));
    const held = deepCopy(applied.projection);

    const replayed = projectEvent(applied.projection, change.event);
    expect(replayed.outcome).toBe('duplicate');
    expect(replayed.projection).toEqual(held);

    const redelivered = projectEvent(replayed.projection, { ...change.event });
    expect(redelivered.outcome).toBe('duplicate');
    expect(redelivered.projection).toEqual(held);
  });

  test('[T05] [T13] an event that carries an event ID already seen is a duplicate even at the next sequence', () => {
    const stream = buildStream();
    const change = coffeeChange(stream);
    const applied = projectEvent(
      fromSnapshot(stream.snapshot(1, change.event.sequence - 1)),
      change.event,
    );
    expect(applied.outcome).toBe('applied');
    const held = deepCopy(applied.projection);
    const next = stream.event(1, change.event.sequence + 1);
    const reused: Event = { ...next, eventId: change.event.eventId };

    const step = projectEvent(applied.projection, reused);

    expect(step.outcome).toBe('duplicate');
    expect(step.projection).toEqual(held);
    expect(projectEvent(step.projection, next).outcome).toBe('applied');
  });

  test('[T13] a reordered older event never replaces a newer one, and the revision never moves backwards', () => {
    const stream = buildStream();
    const top = stream.lastSequence(1) - 1;
    let projection = fromSnapshot(stream.snapshot(1, top - 3));
    for (const sequence of [top - 2, top - 1, top]) {
      const step = projectEvent(projection, stream.event(1, sequence));
      expect(step.outcome).toBe('applied');
      projection = step.projection;
    }
    const held = deepCopy(projection);
    expect(normalized(projection.basket)).toEqual(normalized(stream.basket(1, top)));

    expect(projectEvent(projection, stream.event(1, top - 1)).outcome).toBe('duplicate');
    for (const sequence of [top - 3, top - 5, 1]) {
      const step = projectEvent(projection, stream.event(1, sequence));
      expect(step.outcome, `the event at ${String(sequence)}`).toBe('older');
      expect(step.projection).toEqual(held);
    }
    expect(projection.basket?.revision).toBe(stream.basket(1, top).revision);
  });
});

describe('[T13] gaps and generations', () => {
  test('[T13] a gap makes the projection stale: the gap event is not applied, nothing is applied while stale, and only a snapshot makes it fresh', () => {
    const stream = buildStream();
    const base = 2;
    const holding = stream.basket(1, base);
    let projection = fromSnapshot(stream.snapshot(1, base));

    const gap = projectEvent(projection, stream.event(1, base + 2));
    expect(gap.outcome).toBe('gap');
    expect(gap.projection.fresh).toBe(false);
    expect(gap.projection.lastSequence).toBe(base);
    expect(normalized(gap.projection.basket)).toEqual(normalized(holding));
    projection = gap.projection;

    // The missing event, the gap event again and the one after: none is applied while stale.
    for (const sequence of [base + 1, base + 2, base + 3]) {
      const step = projectEvent(projection, stream.event(1, sequence));
      expect(step.outcome, `the event at ${String(sequence)}`).not.toBe('applied');
      expect(step.projection.fresh).toBe(false);
      expect(step.projection.lastSequence).toBe(base);
      expect(normalized(step.projection.basket)).toEqual(normalized(holding));
      projection = step.projection;
    }

    // A snapshot older than what it holds does not make it fresh.
    const stale = deepCopy(projection);
    expect(resync(projection, stream.snapshot(1, base - 1))).toEqual(stale);

    projection = resync(projection, stream.snapshot(1, base + 3));
    expect(projection.fresh).toBe(true);
    expect(projection.lastSequence).toBe(base + 3);
    expect(normalized(projection.basket)).toEqual(normalized(stream.basket(1, base + 3)));
    const next = projectEvent(projection, stream.event(1, base + 4));
    expect(next.outcome).toBe('applied');
    expect(normalized(next.projection.basket)).toEqual(normalized(stream.basket(1, base + 4)));
  });

  test('[T13] an event of a later generation makes the projection stale until a snapshot of that generation; an earlier generation is older', () => {
    const stream = buildStream();
    const last = stream.lastSequence(1);
    let projection = fromSnapshot(stream.snapshot(1, last - 2));

    const reset = projectEvent(projection, stream.event(2, 0));
    expect(reset.outcome).toBe('newGeneration');
    expect(reset.projection.fresh).toBe(false);
    projection = reset.projection;

    for (const event of [stream.event(2, 1), stream.event(1, last - 1)]) {
      const step = projectEvent(projection, event);
      expect(step.outcome).not.toBe('applied');
      expect(step.projection.fresh).toBe(false);
      projection = step.projection;
    }

    projection = resync(projection, stream.snapshot(2, 1));
    expect(projection.fresh).toBe(true);
    expect(projection.lastSequence).toBe(1);
    expect(normalized(projection.basket)).toEqual(normalized(stream.basket(2, 1)));
    const held = deepCopy(projection);

    const late = projectEvent(projection, stream.event(1, last));
    expect(late.outcome).toBe('older');
    expect(late.projection).toEqual(held);

    const next = projectEvent(projection, stream.event(2, 2));
    expect(next.outcome).toBe('applied');
    expect(normalized(next.projection.basket)).toEqual(normalized(stream.basket(2, 2)));
  });

  test('[T13] a sourceHealthChanged event sets the projected source health from its own data, and later basket events keep it', () => {
    const scope = { basketId: BasketIdSchema.parse('basket-health-view'), generation: 1 };
    const catalog = demoCatalog();
    const ids = createIdSource(createSeededRandom(91));
    const random = createSeededRandom(92);
    const started = createBasket({
      id: scope.basketId,
      generation: 1,
      mode: 'staffed',
      lane: LANE,
    });
    const loaded = unwrap(loadSample(started.basket, catalog, ids.commandId(), ids), 'Load sample');
    const scanned = unwrap(
      scanItem(loaded.basket, catalog, TEA, ids.commandId(), ids),
      'Scanning tea',
    );
    const health = (sourceHealth: SourceHealth): EventDraft => ({
      kind: 'sourceHealthChanged',
      ...scope,
      payload: { sourceHealth },
    });
    const { events } = unwrap(
      appendEvents(
        createEventLog(scope),
        [...started.events, ...loaded.events, health('stale'), ...scanned.events, health('live')],
        { now: START_MS, ids, random },
      ),
      'The log',
    );
    const [sampled, stale, scan, live] = events.slice(1).map((event) => must(event, 'an event'));
    const sample = must(sampled, 'the sample event');

    // The lane's source is live when this snapshot is taken: it turns stale with the event after.
    const view = fromSnapshot({
      basket: loaded.basket,
      sequence: sample.sequence,
      sourceHealth: 'live',
    });
    const afterStale = projectEvent(view, must(stale, 'the stale event'));
    expect(afterStale.outcome).toBe('applied');
    expect(normalized(afterStale.projection.basket)).toEqual(
      normalized({ ...loaded.basket, sourceHealth: 'stale' }),
    );

    const afterScan = projectEvent(afterStale.projection, must(scan, 'the scan event'));
    expect(afterScan.outcome).toBe('applied');
    expect(normalized(afterScan.projection.basket)).toEqual(
      normalized({ ...scanned.basket, sourceHealth: 'stale' }),
    );

    const afterLive = projectEvent(afterScan.projection, must(live, 'the live event'));
    expect(afterLive.outcome).toBe('applied');
    expect(normalized(afterLive.projection.basket)).toEqual(normalized(scanned.basket));
  });
});

type Position = readonly [generation: number, value: number];

function compare(a: Position, b: Position): number {
  return a[0] - b[0] || a[1] - b[1];
}

/**
 * A consumer of one lane's events. It applies what arrives and, whenever its projection turns
 * stale, asks the register for a snapshot, which may be taken a little later than the event that
 * revealed the gap. Now and then an old snapshot arrives late. After every step it checks the
 * outcome the contract requires and that neither the sequence nor the revision moved backwards.
 */
class Consumer {
  readonly outcomes = new Map<ProjectionOutcome, number>();
  readonly #stream: EventStream;
  readonly #random: RandomSource;
  /** IDs of the events applied since the last snapshot. */
  readonly #applied = new Set<EventId>();
  #projection: Projection;
  #position: Position = [0, 0];
  #revision: Position = [0, 0];

  constructor(stream: EventStream, random: RandomSource) {
    this.#stream = stream;
    this.#random = random;
    this.#projection = createProjection();
    this.#resync(stream.snapshot(1, 0));
  }

  deliver(event: Event): void {
    const before = this.#projection;
    const held = deepCopy(before);
    const basket = must(before.basket, 'the projected basket');
    const last = must(before.lastSequence, 'the last sequence');
    const label = `${event.kind} ${String(event.generation)}/${String(event.sequence)} delivered at ${String(basket.generation)}/${String(last)}`;

    const step = projectEvent(before, event);
    this.outcomes.set(step.outcome, (this.outcomes.get(step.outcome) ?? 0) + 1);

    if (event.generation > basket.generation) {
      expect(step.outcome, label).toBe('newGeneration');
      expect(step.projection.fresh, label).toBe(false);
      this.#projection = step.projection;
      this.#resync(this.#stream.snapshot(event.generation, this.#sequenceFrom(event)));
    } else if (event.generation < basket.generation || event.sequence <= last) {
      const allowed: ProjectionOutcome[] = this.#applied.has(event.eventId)
        ? ['duplicate']
        : ['duplicate', 'older'];
      expect(allowed, label).toContain(step.outcome);
      expect(step.projection, label).toEqual(held);
      this.#projection = step.projection;
    } else if (event.sequence === last + 1) {
      expect(step.outcome, label).toBe('applied');
      expect(step.projection.fresh, label).toBe(true);
      expect(step.projection.lastSequence, label).toBe(event.sequence);
      expect(step.projection.seenEventIds.has(event.eventId), label).toBe(true);
      expect(normalized(step.projection.basket), label).toEqual(
        normalized(this.#stream.basket(event.generation, event.sequence)),
      );
      this.#applied.add(event.eventId);
      this.#projection = step.projection;
    } else {
      expect(step.outcome, label).toBe('gap');
      expect(step.projection.fresh, label).toBe(false);
      expect(step.projection.lastSequence, label).toBe(last);
      expect(normalized(step.projection.basket), label).toEqual(normalized(held.basket));
      this.#projection = step.projection;
      this.#resync(this.#stream.snapshot(event.generation, this.#sequenceFrom(event)));
    }
    this.#checkForward(label);

    if (this.#random.nextInt(5) === 0) this.#offerOlderSnapshot();
  }

  /** After the whole delivery the projection holds the register's last basket. */
  expectCaughtUp(): void {
    const last = this.#stream.lastSequence(2);
    expect(this.#projection.fresh).toBe(true);
    expect(this.#projection.basket?.generation).toBe(2);
    expect(this.#projection.lastSequence).toBe(last);
    expect(normalized(this.#projection.basket)).toEqual(normalized(this.#stream.basket(2, last)));
  }

  /** A snapshot sequence at or after the event, as a register answering a little later gives. */
  #sequenceFrom(event: Event): number {
    const last = this.#stream.lastSequence(event.generation);
    return event.sequence + this.#random.nextInt(last - event.sequence + 1);
  }

  #resync(snapshot: Snapshot): void {
    const next = resync(this.#projection, snapshot);
    expect(next.fresh, 'a snapshot makes the projection fresh').toBe(true);
    expect(next.lastSequence).toBe(snapshot.sequence);
    expect(normalized(next.basket)).toEqual(normalized(snapshot.basket));
    this.#projection = next;
    this.#applied.clear();
    this.#checkForward(
      `snapshot ${String(snapshot.basket.generation)}/${String(snapshot.sequence)}`,
    );
  }

  #offerOlderSnapshot(): void {
    const basket = must(this.#projection.basket, 'the projected basket');
    const last = must(this.#projection.lastSequence, 'the last sequence');
    const older = this.#stream.points.filter(
      ({ event }) => compare([event.generation, event.sequence], [basket.generation, last]) < 0,
    );
    if (older.length === 0) return;
    const { event } = must(older[this.#random.nextInt(older.length)], 'an older point');
    const held = deepCopy(this.#projection);
    const next = resync(this.#projection, this.#stream.snapshot(event.generation, event.sequence));
    expect(
      next,
      `a late snapshot at ${String(event.generation)}/${String(event.sequence)} is refused`,
    ).toEqual(held);
    this.#projection = next;
  }

  #checkForward(label: string): void {
    const basket = must(this.#projection.basket, 'the projected basket');
    const position: Position = [
      basket.generation,
      must(this.#projection.lastSequence, 'a sequence'),
    ];
    const revision: Position = [basket.generation, basket.revision];
    expect(
      compare(position, this.#position),
      `${label}: the sequence never moves backwards`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      compare(revision, this.#revision),
      `${label}: the revision never moves backwards`,
    ).toBeGreaterThanOrEqual(0);
    this.#position = position;
    this.#revision = revision;
  }
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/** Delivers a seeded replay and reorder of the real stream to a consumer, checking every step. */
function deliverSeeded(seed: number): Consumer {
  const stream = buildStream();
  const random = createSeededRandom(seed);
  const consumer = new Consumer(stream, random);
  for (const event of deliveryPlan(stream.events(), random)) consumer.deliver(event);
  consumer.expectCaughtUp();
  return consumer;
}

function countOf(consumer: Consumer, ...outcomes: ProjectionOutcome[]): number {
  return outcomes.reduce((sum, outcome) => sum + (consumer.outcomes.get(outcome) ?? 0), 0);
}

describe('[T13] seeded replay and reorder of a real event stream', () => {
  test.each(SEEDS)(
    '[T13] seed %i: replayed and reordered events never change a newer projection, and it catches up through snapshots',
    (seed) => {
      const consumer = deliverSeeded(seed);

      // Every event is delivered one to three times, so some copies were ignored; the first
      // event of the second generation revealed the reset.
      expect(countOf(consumer, 'duplicate', 'older')).toBeGreaterThan(0);
      expect(countOf(consumer, 'newGeneration')).toBe(1);
    },
  );

  test('[T13] the seeded deliveries replay events, reorder them into gaps and cross the reset', () => {
    const consumers = SEEDS.map(deliverSeeded);
    const total = (...outcomes: ProjectionOutcome[]): number =>
      consumers.reduce((sum, consumer) => sum + countOf(consumer, ...outcomes), 0);

    expect(total('duplicate')).toBeGreaterThan(0);
    expect(total('older')).toBeGreaterThan(0);
    expect(total('gap')).toBeGreaterThan(0);
    expect(total('applied')).toBeGreaterThan(0);
    expect(total('newGeneration')).toBe(SEEDS.length);
  });
});
