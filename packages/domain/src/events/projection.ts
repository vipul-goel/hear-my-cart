import {
  BasketSchema,
  SequenceSchema,
  type Basket,
  type Event,
  type EventId,
  type Generation,
  type Line,
  type Sequence,
} from '@hear-my-cart/contracts';
import type {
  CreateProjection,
  ProjectEvent,
  Projection,
  ProjectionOutcome,
  ProjectionStep,
  Resync,
  Snapshot,
} from './api.js';

/*
 * Records
 */

function projectionOf(fields: Projection): Projection {
  return Object.freeze({
    basket: fields.basket,
    lastSequence: fields.lastSequence,
    fresh: fields.fresh,
    seenEventIds: fields.seenEventIds,
    awaitedGeneration: fields.awaitedGeneration,
  });
}

function stepOf(projection: Projection, outcome: ProjectionOutcome): ProjectionStep {
  return Object.freeze({ projection, outcome });
}

/**
 * True when events may apply: fresh, and not waiting for a later generation. The functions here
 * never leave `awaitedGeneration` set on a fresh projection; a copy edited by hand that does is
 * treated as not fresh.
 */
function isFresh(projection: Projection): boolean {
  return projection.fresh && projection.awaitedGeneration === null;
}

/** The projection, not fresh. The same object when it is not fresh already. */
function notFresh(projection: Projection): Projection {
  return projection.fresh ? projectionOf({ ...projection, fresh: false }) : projection;
}

/**
 * The projection, not fresh, waiting for a snapshot of `generation` or a later one. The same object
 * when it is not fresh and waits for that generation or a later one already.
 */
function awaiting(projection: Projection, generation: Generation): Projection {
  const awaited = projection.awaitedGeneration;
  if (!projection.fresh && awaited !== null && awaited >= generation) return projection;
  const awaitedGeneration = awaited !== null && awaited > generation ? awaited : generation;
  return projectionOf({ ...projection, fresh: false, awaitedGeneration });
}

function frozenLine(line: Line): Line {
  return Object.freeze({
    lineId: line.lineId,
    sku: line.sku,
    variant: line.variant,
    version: line.version,
    size: line.size,
    quantity: line.quantity,
    unitPricePaise: line.unitPricePaise,
    discountPaise: line.discountPaise,
    extendedNetPaise: line.extendedNetPaise,
  });
}

function sameLine(a: Line, b: Line): boolean {
  return (
    a.lineId === b.lineId &&
    a.sku === b.sku &&
    a.variant === b.variant &&
    a.version === b.version &&
    a.size === b.size &&
    a.quantity === b.quantity &&
    a.unitPricePaise === b.unitPricePaise &&
    a.discountPaise === b.discountPaise &&
    a.extendedNetPaise === b.extendedNetPaise
  );
}

/**
 * A frozen copy of a basket with exactly the record's fields, or null when the basket schema
 * refuses it (a total that is not the sum of the nets, a repeated line ID, two active lines of one
 * item, a missing or extra lane). The projection never holds a basket the record would refuse, and
 * never shares an object with an event or a snapshot.
 */
function checkedBasket(basket: Basket): Basket | null {
  const lines = basket.lines.map(frozenLine);
  Object.freeze(lines);
  const copy: Basket = Object.freeze({
    id: basket.id,
    generation: basket.generation,
    mode: basket.mode,
    lane: basket.lane,
    revision: basket.revision,
    state: basket.state,
    lines,
    totalPaise: basket.totalPaise,
    sourceHealth: basket.sourceHealth,
  });
  return BasketSchema.safeParse(copy).success ? copy : null;
}

/*
 * Applying one event
 */

function isNextRevision(basket: Basket, revision: number): boolean {
  return revision === basket.revision + 1;
}

/**
 * The basket after `event`, built from the event's own data, or null when the event does not fit
 * the basket the projection holds. Called only for the next event of the projected basket.
 */
function applied(basket: Basket, event: Event): Basket | null {
  switch (event.kind) {
    case 'basketStarted':
      // Sequence 0 of its generation: never the event after a snapshot. One here is a fault.
      return null;
    case 'sampleLoaded': {
      if (!isNextRevision(basket, event.revision) || basket.state !== 'SCANNING') return null;
      const { lines, totalPaise } = event.payload;
      return checkedBasket({ ...basket, revision: event.revision, lines, totalPaise });
    }
    case 'lineChanged': {
      if (!isNextRevision(basket, event.revision) || basket.state !== 'SCANNING') return null;
      const { before, after, totalPaise } = event.payload;
      let lines: Line[];
      if (before === null) {
        // A scan created the line: the basket module adds a new line at the end.
        if (basket.lines.some((line) => line.lineId === after.lineId)) return null;
        lines = [...basket.lines, after];
      } else {
        const current = basket.lines.find((line) => line.lineId === after.lineId);
        if (current === undefined || !sameLine(current, before)) return null;
        lines = basket.lines.map((line) => (line.lineId === after.lineId ? after : line));
      }
      return checkedBasket({ ...basket, revision: event.revision, lines, totalPaise });
    }
    case 'basketStateChanged':
      if (!isNextRevision(basket, event.revision) || basket.state !== event.payload.from) {
        return null;
      }
      return checkedBasket({ ...basket, revision: event.revision, state: event.payload.to });
    case 'sourceHealthChanged':
      return checkedBasket({ ...basket, sourceHealth: event.payload.sourceHealth });
    case 'requestChanged':
    case 'pairingChanged':
    case 'closeBlocked':
      return basket;
    default:
      return null;
  }
}

/*
 * The projection
 */

export const emptyProjection: CreateProjection = () =>
  projectionOf({
    basket: null,
    lastSequence: null,
    fresh: false,
    seenEventIds: new Set(),
    awaitedGeneration: null,
  });

export const project: ProjectEvent = (projection, event) => {
  if (projection.seenEventIds.has(event.eventId)) return stepOf(projection, 'duplicate');

  const held = projection.basket;
  const last = projection.lastSequence;
  // Before the first snapshot there is nothing to apply an event to, but its generation tells
  // which snapshot can be the first.
  if (held === null || last === null) return stepOf(awaiting(projection, event.generation), 'gap');

  if (event.generation !== held.generation) {
    return event.generation < held.generation
      ? stepOf(projection, 'older')
      : stepOf(awaiting(projection, event.generation), 'newGeneration');
  }
  if (event.basketId !== held.id) return stepOf(projection, 'older');
  if (event.sequence <= last) return stepOf(projection, 'older');
  if (event.sequence !== last + 1 || !isFresh(projection)) {
    return stepOf(notFresh(projection), 'gap');
  }

  const basket = applied(held, event);
  if (basket === null) return stepOf(notFresh(projection), 'gap');
  const seenEventIds = new Set<EventId>(projection.seenEventIds);
  seenEventIds.add(event.eventId);
  return stepOf(
    projectionOf({
      basket,
      lastSequence: event.sequence,
      fresh: true,
      seenEventIds,
      awaitedGeneration: null,
    }),
    'applied',
  );
};

/** True when a snapshot is not older than what the projection holds, nor of another basket. */
function isAcceptable(
  projection: Projection,
  held: Basket,
  last: Sequence,
  basket: Basket,
  sequence: Sequence,
): boolean {
  if (basket.mode !== held.mode || basket.lane !== held.lane) return false;
  if (basket.generation !== held.generation) return basket.generation > held.generation;
  if (basket.id !== held.id || basket.revision < held.revision) return false;
  // A projection that is not fresh has seen something past its last sequence.
  return sequence > last || (sequence === last && isFresh(projection));
}

export const resyncTo: Resync = (projection, snapshot: Snapshot) => {
  if (!SequenceSchema.safeParse(snapshot.sequence).success) return projection;
  const basket = checkedBasket(snapshot.basket);
  if (basket === null) return projection;
  // Once shown an event of a later generation, only a snapshot of that generation or a later one.
  const awaited = projection.awaitedGeneration;
  if (awaited !== null && basket.generation < awaited) return projection;

  const held = projection.basket;
  const last = projection.lastSequence;
  const holds = held !== null && last !== null;
  if (holds && !isAcceptable(projection, held, last, basket, snapshot.sequence)) return projection;

  const sameGeneration = holds && held.generation === basket.generation;
  return projectionOf({
    basket,
    lastSequence: snapshot.sequence,
    fresh: true,
    seenEventIds: sameGeneration ? projection.seenEventIds : new Set<EventId>(),
    awaitedGeneration: null,
  });
};
