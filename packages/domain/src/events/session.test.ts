import { BasketSchema, type Basket, type Event } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { activeLineFor, findLine } from '../basket/index.js';
import { createProjection, projectEvent, resync, type Projection } from './index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  RICE,
  Session,
  TEA,
  done,
  type SessionOptions,
} from './test-support.js';

/**
 * A consumer following a session: it starts from a snapshot of the new basket, then projects each
 * step's numbered events in order. After every event the projection must be fresh, at that event's
 * sequence, and equal, field for field, to what the register committed at that sequence; after
 * every step, to the basket module's basket.
 */
class Follower {
  readonly session: Session;
  projection: Projection;

  constructor(options: SessionOptions = {}) {
    this.session = new Session(options);
    this.projection = resync(createProjection(), this.session.latest());
    this.#check();
  }

  get basket(): Basket {
    if (this.projection.basket === null) throw new Error('the projection holds no basket');
    return this.projection.basket;
  }

  /** Follows the events of one step of the session. */
  follow(events: readonly Event[] | null): void {
    for (const event of done(events)) {
      const step = projectEvent(this.projection, event);
      expect(step.outcome, `${event.kind} ${String(event.sequence)}`).toBe('applied');
      this.projection = step.projection;
      expect(this.projection.fresh).toBe(true);
      expect(this.projection.lastSequence).toBe(event.sequence);
      expect(this.projection.basket).toStrictEqual(
        this.session.truthAt(event.generation, event.sequence),
      );
    }
    this.#check();
  }

  #check(): void {
    expect(this.projection.basket).toStrictEqual(this.session.basket);
    expect(BasketSchema.safeParse(this.projection.basket).error).toBeUndefined();
  }
}

function quantityOf(basket: Basket, sku: string): number | null {
  return activeLineFor(basket, sku)?.quantity ?? null;
}

describe('a projection following a real basket session', () => {
  it('[T13] [F07] in order, the projection equals the committed basket after every step: tombstones, the rice offer, READY and SCANNING', () => {
    const lane = new Follower();
    const s = lane.session;
    expect(lane.basket).toMatchObject({ revision: 0, state: 'SCANNING', lines: [], totalPaise: 0 });

    // The demo checkpoints, coffee first.
    lane.follow(s.loadSample());
    expect(lane.basket.totalPaise).toBe(114_000);
    lane.follow(s.setQuantity(COFFEE, 1));
    expect(lane.basket.totalPaise).toBe(90_000);
    lane.follow(s.offer(RICE));
    expect(lane.basket.totalPaise).toBe(86_000);
    expect(activeLineFor(lane.basket, RICE)?.discountPaise).toBe(4_000);

    // Aggregation, a removal that leaves a tombstone, and the same item scanned again.
    lane.follow(s.scan(TEA));
    expect(quantityOf(lane.basket, TEA)).toBe(2);
    const bread = activeLineFor(lane.basket, BREAD);
    if (bread === null) throw new Error('no bread line');
    lane.follow(s.setQuantity(BREAD, 0));
    expect(findLine(lane.basket, bread.lineId)).toMatchObject({ quantity: 0, discountPaise: 0 });
    lane.follow(s.scan(BREAD));
    const newBread = activeLineFor(lane.basket, BREAD);
    expect(newBread?.lineId).not.toBe(bread.lineId);
    expect(findLine(lane.basket, bread.lineId)?.quantity).toBe(0);

    // The offer stays with the rice line through a quantity change.
    lane.follow(s.setQuantity(RICE, 2));
    expect(activeLineFor(lane.basket, RICE)).toMatchObject({ quantity: 2, discountPaise: 4_000 });

    // READY, an edit that returns the basket to SCANNING (two events), READY again, then End.
    lane.follow(s.ready());
    expect(lane.basket.state).toBe('READY');
    const edit = done(s.scan(FILTER_COFFEE));
    expect(edit.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
    lane.follow(edit);
    expect(lane.basket.state).toBe('SCANNING');
    lane.follow(s.setQuantity(COFFEE, 0));
    expect(quantityOf(lane.basket, COFFEE)).toBeNull();
    lane.follow(s.ready());
    lane.follow(s.close('checkoutCompleted'));
    expect(lane.basket.state).toBe('CLOSED');
    expect(lane.projection.lastSequence).toBe(s.events.length - 1);
    // Coffee removed (0), rice 2 x 40 000 less 4 000, tea 2 x 16 000, bread 10 000, filter coffee 26 000.
    expect(lane.basket.totalPaise).toBe(144_000);
  });

  it('[T13] [F07] the rice-first order reaches the same checkpoints', () => {
    const lane = new Follower({ seed: 4 });
    const s = lane.session;
    lane.follow(s.loadSample());
    expect(lane.basket.totalPaise).toBe(114_000);
    lane.follow(s.offer(RICE));
    expect(lane.basket.totalPaise).toBe(110_000);
    lane.follow(s.setQuantity(COFFEE, 1));
    expect(lane.basket.totalPaise).toBe(86_000);
  });

  it('[T13] [F07] a solo session projects the same way', () => {
    const solo = new Follower({ mode: 'solo', seed: 3 });
    const s = solo.session;
    expect(solo.basket).toMatchObject({ mode: 'solo', lane: null });
    solo.follow(s.loadSample());
    solo.follow(s.scan(COFFEE));
    solo.follow(s.setQuantity(TEA, 0));
    solo.follow(s.ready());
    solo.follow(s.scan(TEA));
    solo.follow(s.close('laneCancelled'));
    expect(solo.basket.state).toBe('CLOSED');
  });

  it('[T13] [F07] events that are not basket changes advance the projection between basket changes', () => {
    const lane = new Follower({ seed: 6 });
    const s = lane.session;
    lane.follow(s.loadSample());
    lane.follow([s.pairing('issued')]);
    lane.follow(s.scan(COFFEE));
    lane.follow([s.requestQueued()]);
    lane.follow([s.sourceHealth('stale')]);
    expect(lane.basket.sourceHealth).toBe('stale');
    lane.follow(s.scan(TEA));
    lane.follow([s.sourceHealth('live'), s.closeBlocked('ready')]);
    lane.follow(s.ready());
    expect(lane.basket).toMatchObject({ state: 'READY', sourceHealth: 'live' });
  });

  it('[T13] [F07] across a reset the projection waits for the new generation, then follows it', () => {
    const lane = new Follower({ seed: 8 });
    const s = lane.session;
    lane.follow(s.loadSample());
    lane.follow(s.scan(TEA));
    const [closed, started] = s.reset();
    if (closed === undefined || started === undefined) throw new Error('expected two events');
    const atClose = projectEvent(lane.projection, closed);
    expect(atClose.outcome).toBe('applied');
    expect(atClose.projection.basket?.state).toBe('CLOSED');
    const waiting = projectEvent(atClose.projection, started);
    expect(waiting.outcome).toBe('newGeneration');
    expect(waiting.projection.fresh).toBe(false);

    lane.projection = resync(waiting.projection, s.snapshotAt(2, 0));
    expect(lane.basket).toMatchObject({ generation: 2, revision: 0, lines: [], state: 'SCANNING' });
    lane.follow(s.loadSample());
    lane.follow(s.scan(RICE));
    expect(quantityOf(lane.basket, RICE)).toBe(2);
  });
});
