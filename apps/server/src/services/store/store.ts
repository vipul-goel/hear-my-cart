/**
 * The basket store: every open lane, keyed by lane and basket generation. The rules it keeps are
 * listed on `BasketStore` in ../ports.ts; these notes say how it keeps them, and what the request
 * service and the cashier adapter reach through `StoreCore`.
 *
 * - A lane holds every generation it has had, oldest first; the last is the current one. Each
 *   generation keeps its last basket, its request book and its position in its event log. A
 *   lookup by label sees only that lane, and a lookup by scope only the generation whose basket ID
 *   and generation both match, of a lane that is open.
 * - The services see lanes and generations read only (`LaneEntry`, `GenerationEntry`). Only the
 *   store changes them, through its commit methods, and only while their lane is open: a commit
 *   for a lane that has closed stores and performs nothing.
 * - The store performs the effects of every step it stores, in list order, after storing the
 *   step's state: timers go to the scheduler under `timerKey`, cards to the bus for the lane that
 *   holds the card's basket, events and announcements to the bus. A register command is never
 *   performed here: it is handed back to the caller. Neither the store nor the request service
 *   holds the executor; only the cashier adapter runs a command.
 * - `performing` is true only while the core performs a step: while the store performs the effects
 *   of a step it stored (every effect of its own steps, of request steps, of lane steps and of
 *   register writes is delivered this way), while one of the store's deadlines fires, and while a
 *   step runs inside `atomic`. The cashier adapter runs inside `atomic` the task of every action
 *   it queues itself (all but a register write, which the executor queues), with the pairing
 *   steps it calls there (Issue code, accept and reject, `basketClosed`, `laneReset`), an accept
 *   or reject it answers at once, a Ready or End it refuses at once, and the processing of a
 *   heartbeat or a render receipt; the request service runs a withdrawal there. While it is true,
 *   the request service refuses a draft, a discard, a submit or a hang-up, and the adapter puts
 *   off a heartbeat, a receipt, or a Ready or End that an approved request holds until the step
 *   returns.
 * - `performing` is false for every delivery made outside those: the bus's `laneClosed` at the
 *   end of `closeLane`; pairing's `laneOpened` and `laneClosed`, which the composition calls
 *   outside any step; every pairing step called from outside the core (a code entry, the
 *   shopper's confirmation or rejection, a hang-up) and pairing's own deadlines. Pairing has no
 *   guard of its own. So a bus listener may read during any delivery, but must not change
 *   anything through the request service or pairing synchronously from one: it acts after the
 *   delivery returns.
 * - The sequence a snapshot carries is the last one its basket includes. The store subscribes to
 *   each generation before publishing its `basketStarted`, so it hears every event of the
 *   generation first, whoever published it; and the events of a step the store has stored but not
 *   yet published are counted as well. A reader during any delivery therefore gets a basket and a
 *   sequence that agree, even while a step that published two events is half delivered.
 * - The basket module's baskets always say `live`. A snapshot carries the source health of the
 *   lane at the moment it is taken, both on the snapshot and on its basket, so a consumer that
 *   trusts either one sees a stale source.
 * - Reset keeps the old generation closed as the lane step closed it, and starts the new one. A
 *   kept generation's basket never changes again: every later write to it is refused.
 * - Deadlines fire through the scheduler, never through the serial queue, so a slow write never
 *   holds one up. A deadline whose timer was restarted or cancelled, or whose lane closed, does
 *   nothing.
 * - Closing a lane forgets it, cancels its timers, ends the store's subscriptions, calls the
 *   `laneClosed` hook (where the register core forgets the lane's command records), finishes the
 *   work it holds in flight, then closes the lane on the bus. It is idempotent: the hook is called
 *   once, for a lane that was open.
 */
import type {
  Basket,
  BasketId,
  BasketMode,
  Generation,
  LaneLabel,
  RequestId,
  Sequence,
} from '@hear-my-cart/contracts';
import { closeBasket } from '@hear-my-cart/domain/basket';
import {
  timerKey,
  type BasketScope,
  type CommandEffect,
  type DomainContext,
  type DomainTimer,
  type DraftTimer,
  type Effect,
  type EventDraft,
  type RequestTimer,
} from '@hear-my-cart/domain/effects';
import {
  createSourceHealth,
  reduceSourceHealth,
  type Snapshot,
  type SourceHealthAction,
  type SourceHealthState,
} from '@hear-my-cart/domain/events';
import type { IdSource, TimerHandle } from '@hear-my-cart/domain/kernel';
import { startLane, type LaneStart, type LaneState } from '@hear-my-cart/domain/lane';
import { createRequestBook, type RequestBook } from '@hear-my-cart/domain/requests';

import type { BasketStore, EventBus, ServiceDeps, Unsubscribe } from '../ports.js';

/** A register write a step asked for. The store hands it back; only the cashier adapter runs it. */
export type RegisterCommandOf = CommandEffect['command'];

/** One open lane, as the services see it. Only the store changes it. */
export interface LaneEntry {
  readonly label: LaneLabel;
  /** Every generation the lane has had, oldest first. The last is the current one. */
  readonly generations: readonly GenerationEntry[];
  /** The lane reducer's record of the open request whose blocked Ready or End was announced. */
  readonly blockAnnouncedFor: RequestId | null;
  /** The register source, as the events module's source health reducer keeps it. */
  readonly source: SourceHealthState;
  /** False once the lane is closed. Work still holding the entry checks it. */
  readonly open: boolean;
}

/** One basket generation of an open lane, as the services see it. Only the store changes it. */
export interface GenerationEntry {
  readonly lane: LaneEntry;
  readonly scope: BasketScope;
  /** The last basket of the generation, as the basket module made it. */
  readonly basket: Basket;
  readonly book: RequestBook;
}

/** Work in flight that must end when its lane closes first. */
interface HeldWork {
  readonly finish: () => void;
}

/** The store's own record of a lane: the entry the services see, writable here only. */
interface LaneRecord extends LaneEntry {
  readonly generations: GenerationRecord[];
  blockAnnouncedFor: RequestId | null;
  source: SourceHealthState;
  open: boolean;
  readonly timers: Map<string, TimerHandle>;
  readonly holds: Set<HeldWork>;
  readonly unsubscribes: Unsubscribe[];
}

/** The store's own record of a generation: the entry the services see, writable here only. */
interface GenerationRecord extends GenerationEntry {
  readonly lane: LaneRecord;
  basket: Basket;
  book: RequestBook;
  /** The highest sequence delivered on the generation's log so far; -1 before any. */
  delivered: number;
  /** Events of stored steps that have not been published yet. */
  pending: number;
}

/**
 * What the store calls when a deadline of the request service fires, a source turns live or a lane
 * closes.
 */
export interface StoreHooks {
  /** A request or draft deadline of a generation the store holds has fired. */
  readonly deadline: (timer: RequestTimer | DraftTimer) => void;
  /** The lane's register source turned live again. */
  readonly sourceLive: (lane: LaneEntry) => void;
  /**
   * The lane has closed. Called once per lane, by `closeLane`, after the store has marked the lane
   * closed and forgotten it, and before it finishes the lane's work in flight and closes the lane
   * on the bus. The register core forgets the lane's command records here. A hook that throws is
   * logged, and the close goes on.
   */
  readonly laneClosed?: (lane: LaneEntry) => void;
}

export interface StoreCoreDeps extends ServiceDeps {
  readonly bus: EventBus;
  /** The register core's one identifier source. */
  readonly ids: IdSource;
  /** The mode of every basket the store opens (`RegisterCoreDeps.mode`). Left out: staffed. */
  readonly mode?: BasketMode;
}

export interface StoreCore {
  readonly port: BasketStore;
  /** Wires the request service's hooks. Called once, while the register core is built. */
  connect(hooks: StoreHooks): void;
  /** The context of a step taken now. */
  ctx(): DomainContext;
  /**
   * True only while the core performs a step: while the store performs a stored step's effects,
   * while one of its deadlines fires, and while a step runs inside `atomic`. False for every
   * delivery made outside those, such as the bus's `laneClosed` from `closeLane` and every pairing
   * step called from outside the core. Whether it is true or not, a bus listener must not change
   * anything through the request service or pairing synchronously from a delivery.
   */
  performing(): boolean;
  /** Runs one synchronous step of the core: `performing` is true until it returns. */
  atomic<T>(step: () => T): T;
  /** The open lane with this label, or null. */
  laneOf(label: LaneLabel): LaneEntry | null;
  /** The generation of an open lane that the scope names exactly, or null. */
  generation(scope: BasketScope): GenerationEntry | null;
  /** The generation of an open lane that has this basket ID, or null. */
  basket(basketId: BasketId): GenerationEntry | null;
  /** The lane's generation with this number, or null when the lane never had it. */
  generationOf(lane: LaneEntry, generation: Generation): GenerationEntry | null;
  /** The lane's current generation. */
  current(lane: LaneEntry): GenerationEntry;
  /** The lane reducer's state for the lane now. */
  laneState(lane: LaneEntry): LaneState;
  /** What the generation's basket shows now: its last basket, with the lane's source health. */
  observed(generation: GenerationEntry): Basket;
  /** Stores the basket a register write committed, then performs the write's effects. */
  commitBasket(generation: GenerationEntry, basket: Basket, effects: readonly Effect[]): void;
  /**
   * Stores the request book a step returned, then performs the step's effects. The register
   * commands among them are returned, not performed.
   */
  commitBook(
    generation: GenerationEntry,
    book: RequestBook,
    effects: readonly Effect[],
  ): readonly RegisterCommandOf[];
  /**
   * Stores the state a lane step returned (a refused Ready or End too, which records the request
   * it announced), then performs its effects. A Reset keeps the old generation, closed, and makes
   * the new one current.
   */
  commitLane(lane: LaneEntry, state: LaneState, effects: readonly Effect[]): void;
  /** A register heartbeat: the first starts the lane's source, every later one restarts its deadline. */
  heartbeat(lane: LaneEntry): void;
  /** Holds work in flight for the lane: `finish` runs if the lane closes first. Returns the release. */
  hold(lane: LaneEntry, finish: () => void): () => void;
}

function lastOf<G>(generations: readonly G[]): G {
  const generation = generations[generations.length - 1];
  if (generation === undefined) throw new Error('An open lane always has a generation.');
  return generation;
}

export function createStoreCore(deps: StoreCoreDeps): StoreCore {
  const { bus, clock, config, ids, logger, mode = 'staffed', random, scheduler } = deps;
  const lanes = new Map<LaneLabel, LaneRecord>();
  /** Every generation of every open lane, by basket ID. */
  const baskets = new Map<BasketId, GenerationRecord>();
  let hooks: StoreHooks | null = null;
  /** How many steps of the core are running now, one inside another. */
  let depth = 0;

  const ctx = (): DomainContext => ({ now: clock.now(), ids, random });

  function atomic<T>(step: () => T): T {
    depth += 1;
    try {
      return step();
    } finally {
      depth -= 1;
    }
  }

  function held(basketId: BasketId, generation: Generation): GenerationRecord | null {
    const record = baskets.get(basketId);
    return record !== undefined && record.scope.generation === generation ? record : null;
  }

  /** The store's record of a generation entry, while its lane is open. */
  function recordOf(entry: GenerationEntry): GenerationRecord | null {
    const record = baskets.get(entry.scope.basketId);
    return record === entry ? record : null;
  }

  /** The store's record of a lane entry, while it is open. */
  function laneRecordOf(lane: LaneEntry): LaneRecord | null {
    const record = lanes.get(lane.label);
    return record === lane ? record : null;
  }

  function addGeneration(lane: LaneRecord, basket: Basket): GenerationRecord {
    const scope: BasketScope = Object.freeze({
      basketId: basket.id,
      generation: basket.generation,
    });
    const record: GenerationRecord = {
      lane,
      scope,
      basket,
      book: createRequestBook(scope),
      delivered: -1,
      pending: 0,
    };
    lane.generations.push(record);
    baskets.set(scope.basketId, record);
    // Before the generation's basketStarted, so the store hears each of its events first.
    lane.unsubscribes.push(
      bus.subscribeBasket(scope, (event) => {
        if (event.sequence > record.delivered) record.delivered = event.sequence;
      }),
    );
    return record;
  }

  function sequenceOf(record: GenerationRecord): Sequence {
    return record.delivered + record.pending;
  }

  function observed(entry: GenerationEntry): Basket {
    const health = entry.lane.source.health;
    if (entry.basket.sourceHealth === health) return entry.basket;
    return Object.freeze({ ...entry.basket, sourceHealth: health });
  }

  function snapshotOf(record: GenerationRecord): Snapshot {
    return Object.freeze({
      basket: observed(record),
      sequence: sequenceOf(record),
      sourceHealth: record.lane.source.health,
    });
  }

  /*
   * Effects
   */

  function laneOfTimer(timer: DomainTimer): LaneRecord | null {
    switch (timer.kind) {
      case 'request':
      case 'draft':
        return held(timer.basketId, timer.generation)?.lane ?? null;
      case 'source':
        return lanes.get(timer.lane) ?? null;
      case 'pairing':
        // Pairing runs its own deadlines; none of its steps is performed here.
        return null;
    }
  }

  /** A deadline is one step of the core, with every step it leads to. */
  function fire(lane: LaneRecord, timer: DomainTimer): void {
    try {
      atomic(() => {
        switch (timer.kind) {
          case 'request':
          case 'draft':
            hooks?.deadline(timer);
            break;
          case 'source':
            sourceStep(lane, { type: 'deadline', timer });
            break;
          case 'pairing':
            break;
        }
      });
    } catch (error: unknown) {
      logger.error({ err: error }, 'A register deadline failed.');
    }
  }

  function startTimer(timer: DomainTimer, delayMs: number): void {
    const lane = laneOfTimer(timer);
    if (lane === null) return;
    const key = timerKey(timer);
    lane.timers.get(key)?.cancel();
    const handle: TimerHandle = scheduler.schedule(delayMs, () => {
      // A restarted or cancelled timer, or one of a closed lane, does nothing.
      if (lane.timers.get(key) !== handle) return;
      lane.timers.delete(key);
      if (lane.open) fire(lane, timer);
    });
    lane.timers.set(key, handle);
  }

  function cancelTimer(timer: DomainTimer): void {
    const lane = laneOfTimer(timer);
    if (lane === null) return;
    const key = timerKey(timer);
    lane.timers.get(key)?.cancel();
    lane.timers.delete(key);
  }

  function publish(draft: EventDraft): void {
    const record = held(draft.basketId, draft.generation);
    // A lane closed while the step was performed: its log is gone and nobody is left to hear it.
    if (record === null) return;
    record.pending -= 1;
    const event = bus.publish(draft);
    if (event.sequence > record.delivered) record.delivered = event.sequence;
  }

  function performEffects(effects: readonly Effect[]): RegisterCommandOf[] {
    for (const effect of effects) {
      if (effect.type !== 'publish') continue;
      const record = held(effect.event.basketId, effect.event.generation);
      if (record !== null) record.pending += 1;
    }
    const commands: RegisterCommandOf[] = [];
    for (const effect of effects) {
      switch (effect.type) {
        case 'publish':
          publish(effect.event);
          break;
        case 'startTimer':
          startTimer(effect.timer, effect.delayMs);
          break;
        case 'cancelTimer':
          cancelTimer(effect.timer);
          break;
        case 'card': {
          const record = baskets.get(effect.basketId);
          if (record !== undefined) bus.card(record.lane.label, effect.delivery, effect.card);
          break;
        }
        case 'announce':
          bus.announce(effect.to, effect.announcement);
          break;
        case 'command':
          commands.push(effect.command);
          break;
        case 'pairingScreen':
          bus.pairingScreen(effect.lane, effect.generation, effect.screen);
          break;
        case 'link':
          bus.link(effect.callHandle, effect.link);
          break;
      }
    }
    return commands;
  }

  /** Performs a stored step's effects, as a step of the core. */
  function perform(effects: readonly Effect[]): RegisterCommandOf[] {
    return atomic(() => performEffects(effects));
  }

  /*
   * The register source
   */

  function sourceStep(lane: LaneRecord, action: SourceHealthAction): void {
    const before = lane.source;
    const step = reduceSourceHealth(
      before,
      action,
      lastOf(lane.generations).scope,
      { staleAfterMs: config.timing.staleAfterMs },
      ctx(),
    );
    lane.source = step.state;
    if (step.outcome !== 'ignored') perform(step.effects);
    if (before.health !== 'live' && step.state.health === 'live') hooks?.sourceLive(lane);
  }

  /*
   * The port
   */

  const port: BasketStore = {
    openLane(label: LaneLabel): BasketScope {
      if (lanes.has(label)) throw new Error('This lane is already open.');
      // A solo basket and its source have no lane: the label is then only the store's key for them.
      const start: LaneStart = { mode, lane: mode === 'solo' ? null : label };
      const started = startLane(start, ctx());
      const lane: LaneRecord = {
        label,
        generations: [],
        blockAnnouncedFor: started.state.blockAnnouncedFor,
        source: createSourceHealth(start),
        open: true,
        timers: new Map(),
        holds: new Set(),
        unsubscribes: [],
      };
      lanes.set(label, lane);
      const record = addGeneration(lane, started.state.basket);
      perform(started.effects);
      return record.scope;
    },

    hasLane: (label) => lanes.has(label),

    current(label: LaneLabel): Snapshot | null {
      const lane = lanes.get(label);
      return lane === undefined ? null : snapshotOf(lastOf(lane.generations));
    },

    snapshot(scope: BasketScope): Snapshot | null {
      const record = held(scope.basketId, scope.generation);
      return record === null ? null : snapshotOf(record);
    },

    closeLane(label: LaneLabel): void {
      const lane = lanes.get(label);
      if (lane !== undefined) {
        lane.open = false;
        lanes.delete(label);
        for (const record of lane.generations) baskets.delete(record.scope.basketId);
        for (const handle of lane.timers.values()) handle.cancel();
        lane.timers.clear();
        for (const unsubscribe of lane.unsubscribes.splice(0)) unsubscribe();
        // Called before the work in flight is finished, so that nothing a finish lets run, at once
        // or once a promise settles, finds anything of the lane still held in the core: a write
        // it releases finds no basket, and its result is recorded into nothing.
        try {
          hooks?.laneClosed?.(lane);
        } catch (error: unknown) {
          logger.error({ err: error }, 'Forgetting the rest of a closed lane failed.');
        }
        const holds = [...lane.holds];
        lane.holds.clear();
        for (const work of holds) {
          try {
            work.finish();
          } catch (error: unknown) {
            logger.error({ err: error }, 'Ending work in flight for a closed lane failed.');
          }
        }
      }
      bus.closeLane(label);
    },
  };

  const core: StoreCore = {
    port: Object.freeze(port),

    connect(next: StoreHooks): void {
      if (hooks !== null) throw new Error('The store is connected once.');
      hooks = next;
    },

    ctx,
    performing: () => depth > 0,
    atomic,
    laneOf: (label) => lanes.get(label) ?? null,
    generation: (scope) => held(scope.basketId, scope.generation),
    basket: (basketId) => baskets.get(basketId) ?? null,

    generationOf(lane: LaneEntry, generation: Generation): GenerationEntry | null {
      return lane.generations.find((entry) => entry.scope.generation === generation) ?? null;
    },

    current: (lane) => lastOf(lane.generations),

    laneState(lane: LaneEntry): LaneState {
      return { basket: lastOf(lane.generations).basket, blockAnnouncedFor: lane.blockAnnouncedFor };
    },

    observed,

    commitBasket(entry: GenerationEntry, basket: Basket, effects: readonly Effect[]): void {
      const record = recordOf(entry);
      if (record === null) return;
      record.basket = basket;
      perform(effects);
    },

    commitBook(
      entry: GenerationEntry,
      book: RequestBook,
      effects: readonly Effect[],
    ): readonly RegisterCommandOf[] {
      const record = recordOf(entry);
      if (record === null) return [];
      record.book = book;
      return perform(effects);
    },

    commitLane(entry: LaneEntry, state: LaneState, effects: readonly Effect[]): void {
      const lane = laneRecordOf(entry);
      if (lane === null) return;
      const latest = lastOf(lane.generations);
      lane.blockAnnouncedFor = state.blockAnnouncedFor;
      if (state.basket.id === latest.scope.basketId) {
        latest.basket = state.basket;
      } else {
        // Reset: the old generation is kept, closed as the lane step closed it.
        if (latest.basket.state !== 'CLOSED') {
          const closed = closeBasket(latest.basket, 'laneReset');
          if (!closed.ok) {
            throw new Error(`The basket refused the close of a Reset (${closed.error}).`);
          }
          latest.basket = closed.value.basket;
        }
        addGeneration(lane, state.basket);
      }
      perform(effects);
    },

    heartbeat(entry: LaneEntry): void {
      const lane = laneRecordOf(entry);
      if (lane === null) return;
      sourceStep(lane, { type: lane.source.lastHeartbeatAt === null ? 'start' : 'heartbeat' });
    },

    hold(entry: LaneEntry, finish: () => void): () => void {
      const lane = laneRecordOf(entry);
      if (lane === null) {
        finish();
        return () => undefined;
      }
      const work: HeldWork = { finish };
      lane.holds.add(work);
      return () => {
        lane.holds.delete(work);
      };
    },
  };
  return Object.freeze(core);
}
