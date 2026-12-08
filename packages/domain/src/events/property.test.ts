import {
  BasketSchema,
  type Event,
  type LanePairingStatus,
  type Line,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import {
  createProjection,
  projectEvent,
  resync,
  type Projection,
  type ProjectionOutcome,
  type ProjectionStep,
  type Snapshot,
} from './index.js';
import { COFFEE, RICE, SKUS, Session } from './test-support.js';

/** How many random sessions the property runs over. */
const SESSIONS = 200;

const PAIRING_STATUSES: readonly LanePairingStatus[] = [
  'issued',
  'reserved',
  'confirmed',
  'linked',
];

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('nothing to pick from');
  return item;
}

/**
 * A session of the real basket module with random steps: the sample or plain scans, quantity
 * changes and removals, the rice offer, Ready (and edits after it), source health changes, pairing
 * and blocked-close events, and up to two resets, each starting a new generation.
 */
function randomSession(seed: number): Session {
  const session = new Session({ seed });
  const random = createSeededRandom(seed + 1_000);
  if (random.nextInt(3) > 0) session.loadSample();
  const steps = 12 + random.nextInt(24);
  let resets = 0;
  for (let step = 0; step < steps; step += 1) {
    const roll = random.nextInt(20);
    if (roll < 7) {
      session.scan(pick(random, SKUS));
    } else if (roll < 11) {
      const active: readonly Line[] = session.basket.lines.filter((line) => line.quantity > 0);
      if (active.length > 0) session.setLine(pick(random, active).lineId, random.nextInt(4));
    } else if (roll < 12) {
      session.offer(RICE);
    } else if (roll < 14) {
      session.ready();
    } else if (roll < 15) {
      session.sourceHealth(session.basket.sourceHealth === 'live' ? 'stale' : 'live');
    } else if (roll < 17) {
      session.pairing(pick(random, PAIRING_STATUSES));
    } else if (roll < 18) {
      session.closeBlocked(random.nextInt(2) === 0 ? 'ready' : 'end');
    } else if (roll < 19 && resets < 2) {
      session.reset();
      resets += 1;
    } else {
      session.scan(COFFEE);
    }
  }
  if (random.nextInt(4) === 0) {
    session.close(session.basket.state === 'READY' ? 'checkoutCompleted' : 'laneCancelled');
  }
  return session;
}

/**
 * The session's events as a consumer might receive them: some delivered twice, some swapped with a
 * near neighbour, some lost, some replayed at the end, some delayed by a few places.
 */
function delivered(events: readonly Event[], random: RandomSource): Event[] {
  const out = [...events];
  const changes = 1 + random.nextInt(Math.max(1, Math.ceil(events.length / 3)));
  for (let change = 0; change < changes; change += 1) {
    const at = random.nextInt(out.length);
    const item = out[at];
    if (item === undefined) continue;
    switch (random.nextInt(5)) {
      case 0:
        out.splice(at + 1 + random.nextInt(out.length - at), 0, item);
        break;
      case 1: {
        const other = Math.min(out.length - 1, at + 1 + random.nextInt(3));
        const neighbour = out[other];
        if (neighbour !== undefined) {
          out[at] = neighbour;
          out[other] = item;
        }
        break;
      }
      case 2:
        out.splice(at, 1);
        break;
      case 3:
        out.push(item);
        break;
      default:
        out.splice(at, 1);
        out.splice(Math.min(out.length, at + 1 + random.nextInt(5)), 0, item);
        break;
    }
  }
  return out;
}

/** A text form of plain data with sorted keys, so two values compare by content alone. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

interface Tally {
  readonly outcomes: Record<ProjectionOutcome, number>;
  accepted: number;
  refused: number;
  deliveries: number;
  /** Snapshots of the held generation, past the held sequence, after a later generation was seen. */
  lateOldGeneration: number;
}

/**
 * Runs one consumer over a delivery order and records every broken rule in `problems`. The
 * consumer asks for a snapshot whenever the projection is not fresh; the answer arrives a few
 * deliveries later and may be a little ahead of what was delivered. Now and then an old answer
 * (a snapshot of any earlier point) arrives as well, and while the consumer waits for a later
 * generation, a late answer from the generation it holds.
 */
function follow(
  seed: number,
  session: Session,
  order: readonly Event[],
  random: RandomSource,
  tally: Tally,
  problems: string[],
): Projection {
  const positionOf = new Map(session.events.map((event, index) => [event.eventId, index]));
  /** The position of the last event of each generation. */
  const lastPositionOf = new Map(session.events.map((event, index) => [event.generation, index]));
  const snapshotAt = (position: number): Snapshot => {
    const event = session.events[position];
    if (event === undefined) throw new Error(`no event at ${String(position)}`);
    return session.snapshotAt(event.generation, event.sequence);
  };
  const fail = (message: string) => problems.push(`seed ${String(seed)}: ${message}`);

  /** The rules every projection keeps, and the ones between two consecutive projections. */
  const checkMove = (before: Projection, after: Projection, what: string) => {
    const basket = after.basket;
    if (basket === null || after.lastSequence === null) {
      if (before.basket !== null) fail(`${what} dropped the basket`);
      return;
    }
    if (!BasketSchema.safeParse(basket).success) fail(`${what} holds a basket the schema refuses`);
    if (after.fresh) {
      const committed = session.truthAt(basket.generation, after.lastSequence);
      if (canonical(basket) !== canonical(committed)) {
        fail(`${what}: fresh at ${String(after.lastSequence)} but not the committed basket`);
      }
    }
    const held = before.basket;
    if (held === null || before.lastSequence === null) return;
    if (basket.generation < held.generation) fail(`${what} moved to an earlier generation`);
    if (basket.generation === held.generation) {
      if (basket.revision < held.revision) fail(`${what} moved the revision backwards`);
      if (after.lastSequence < before.lastSequence) fail(`${what} moved the sequence backwards`);
    }
  };

  const checkStep = (before: Projection, event: Event, step: ProjectionStep) => {
    const after = step.projection;
    const what = `${step.outcome} ${event.kind} ${String(event.generation)}/${String(event.sequence)}`;
    checkMove(before, after, what);
    switch (step.outcome) {
      case 'applied':
        if (
          !before.fresh ||
          before.basket?.generation !== event.generation ||
          before.lastSequence === null ||
          event.sequence !== before.lastSequence + 1 ||
          !after.fresh ||
          after.lastSequence !== event.sequence ||
          !after.seenEventIds.has(event.eventId)
        ) {
          fail(`${what} applied out of order`);
        }
        break;
      case 'duplicate':
      case 'older':
        if (after !== before) fail(`${what} changed the projection`);
        break;
      case 'gap':
      case 'newGeneration':
        if (
          after.fresh ||
          after.basket !== before.basket ||
          after.lastSequence !== before.lastSequence ||
          after.seenEventIds !== before.seenEventIds
        ) {
          fail(`${what} applied something or stayed fresh`);
        }
        break;
    }
  };

  let projection = createProjection();
  /**
   * The generation the consumer must resync to, as this test works it out: the latest generation
   * shown before the first snapshot, or the latest later generation shown since its last accepted
   * snapshot; null when there is none.
   */
  let awaited: number | null = null;
  const checkWaiting = (what: string) => {
    if (projection.fresh && awaited !== null) {
      fail(`${what}: fresh while generation ${String(awaited)} has not been resynced`);
    }
    if (projection.fresh && projection.awaitedGeneration !== null) {
      fail(`${what}: fresh with awaitedGeneration ${String(projection.awaitedGeneration)}`);
    }
    if (projection.awaitedGeneration !== awaited) {
      fail(
        `${what}: awaitedGeneration ${String(projection.awaitedGeneration)}, not ${String(awaited)}`,
      );
    }
  };
  const resyncWith = (snapshot: Snapshot, what: string) => {
    const after = resync(projection, snapshot);
    if (after === projection) {
      tally.refused += 1;
    } else {
      tally.accepted += 1;
      if (!after.fresh || after.lastSequence !== snapshot.sequence) {
        fail(`${what} accepted but not fresh at the snapshot`);
      }
      if (canonical(after.basket) !== canonical(snapshot.basket)) {
        fail(`${what} accepted but holds another basket`);
      }
      if (awaited !== null && snapshot.basket.generation < awaited) {
        fail(
          `${what} of generation ${String(snapshot.basket.generation)} accepted after a later one`,
        );
      }
      awaited = null;
    }
    checkMove(projection, after, what);
    projection = after;
    checkWaiting(what);
  };

  let serverAt = 0;
  let pending: { readonly due: number; readonly position: number } | null = null;
  order.forEach((event, index) => {
    serverAt = Math.max(serverAt, positionOf.get(event.eventId) ?? 0);
    const step = projectEvent(projection, event);
    tally.outcomes[step.outcome] += 1;
    tally.deliveries += 1;
    checkStep(projection, event, step);
    const heldNothing = projection.basket === null;
    projection = step.projection;
    if (step.outcome === 'newGeneration' || (step.outcome === 'gap' && heldNothing)) {
      awaited = Math.max(awaited ?? event.generation, event.generation);
    }
    checkWaiting(`${step.outcome} ${event.kind}`);
    const held = projection.basket;
    if (awaited !== null && held !== null && random.nextInt(3) === 0) {
      // A late answer from the generation the consumer holds, taken before the reset.
      const last = lastPositionOf.get(held.generation);
      if (last !== undefined) {
        const late = snapshotAt(last);
        if (late.sequence > (projection.lastSequence ?? late.sequence))
          tally.lateOldGeneration += 1;
        resyncWith(late, 'late snapshot of the held generation');
      }
    }
    if (!projection.fresh && pending === null) {
      const ahead = Math.min(session.events.length - 1, serverAt + random.nextInt(3));
      pending = { due: index + random.nextInt(4), position: ahead };
    }
    if (random.nextInt(8) === 0)
      resyncWith(snapshotAt(random.nextInt(serverAt + 1)), 'old snapshot');
    if (pending !== null && pending.due <= index) {
      resyncWith(snapshotAt(pending.position), 'requested snapshot');
      pending = null;
    }
  });
  resyncWith(session.latest(), 'final snapshot');
  return projection;
}

describe('the projection under replayed, duplicated, reordered and lost events', () => {
  it('[T13] over seeded random sessions the revision never goes backwards, a fresh projection always equals the committed basket at its sequence, and after a later generation only a snapshot of that generation makes it fresh', () => {
    const tally: Tally = {
      outcomes: { applied: 0, duplicate: 0, older: 0, gap: 0, newGeneration: 0 },
      accepted: 0,
      refused: 0,
      deliveries: 0,
      lateOldGeneration: 0,
    };
    const problems: string[] = [];
    for (let seed = 1; seed <= SESSIONS; seed += 1) {
      const session = randomSession(seed);
      const random = createSeededRandom(seed + 2_000);
      const order = delivered(session.events, random);
      const projection = follow(seed, session, order, random, tally, problems);

      // The last snapshot brings the consumer up to date; every event delivered again after it,
      // in any order, changes nothing.
      const latest = session.latest();
      if (!projection.fresh || canonical(projection.basket) !== canonical(latest.basket)) {
        problems.push(`seed ${String(seed)}: not up to date after the final snapshot`);
      }
      for (const event of [...session.events].reverse()) {
        const step = projectEvent(projection, event);
        if (step.projection !== projection) {
          problems.push(`seed ${String(seed)}: a replay after the final snapshot changed it`);
        }
      }
    }
    expect(problems.slice(0, 10)).toEqual([]);

    // The runs met every case: in-order events, duplicates, older events, gaps, new generations,
    // snapshots both taken and refused, and late snapshots of a generation already left behind.
    expect(tally.deliveries).toBeGreaterThan(SESSIONS * 10);
    for (const [outcome, count] of Object.entries(tally.outcomes)) {
      expect(count, outcome).toBeGreaterThanOrEqual(25);
    }
    expect(tally.accepted).toBeGreaterThanOrEqual(SESSIONS);
    expect(tally.refused).toBeGreaterThanOrEqual(25);
    expect(tally.lateOldGeneration).toBeGreaterThanOrEqual(10);
  });

  it('[T13] in order and without losses, the projection is fresh after every event and equals the committed basket', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const session = randomSession(seed);
      const first = session.events[0];
      if (first === undefined) throw new Error('no event');
      let projection = resync(createProjection(), session.snapshotAt(first.generation, 0));
      for (const event of session.events.slice(1)) {
        const step = projectEvent(projection, event);
        if (step.outcome === 'newGeneration') {
          projection = resync(
            step.projection,
            session.snapshotAt(event.generation, event.sequence),
          );
        } else {
          expect(step.outcome, `seed ${String(seed)} ${event.kind}`).toBe('applied');
          projection = step.projection;
        }
        expect(projection.fresh).toBe(true);
        expect(projection.basket).toEqual(session.truthAt(event.generation, event.sequence));
      }
    }
  });
});
