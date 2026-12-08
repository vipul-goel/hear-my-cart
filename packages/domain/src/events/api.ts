/**
 * Event log, projection and source health: how consumers know what the register showed and
 * whether that knowledge is fresh.
 *
 * Rules the implementation keeps:
 * - Log: each basket generation has its own sequence. The first event of a generation is its
 *   `basketStarted` at sequence 0; each later event takes the next sequence. `appendEvents` gives
 *   each draft a new ID from `ctx.ids` and `ctx.now` as its time, and refuses a draft of another
 *   basket or generation. Every numbered event passes `EventSchema`.
 * - Projection (a consumer's view of one basket): an event ID already seen is a `duplicate`; an
 *   event at or below the last sequence is `older`; neither changes anything. An event more than
 *   one past the last sequence is a `gap`: the projection becomes stale, the event is not applied,
 *   and only a snapshot makes it fresh again. While stale, events are not applied. A replayed or
 *   reordered event never moves the revision backwards.
 * - An event of a later generation means the lane was reset: the projection becomes stale until a
 *   snapshot of that generation arrives. An event of an earlier generation is `older`.
 * - `resync` replaces the projection with a snapshot and the sequence it includes, and makes it
 *   fresh, unless the snapshot is older than what the projection already holds.
 * - Applying an event rebuilds the basket from the event's own data (lines, total, state, health);
 *   nothing is computed from scan activity or elapsed time.
 * - Source health comes from heartbeats only, never from the time since the last scan. A staffed
 *   source starts live, and is stale `staleAfterMs` after its last heartbeat (15 000 by default,
 *   configurable; the register sends one every 5 seconds). Each heartbeat restarts the deadline;
 *   a heartbeat after stale makes it live again. Each change publishes `sourceHealthChanged`. A
 *   solo source is always live and never starts a timer.
 */
import type {
  Basket,
  BasketMode,
  EpochMs,
  Event,
  EventId,
  LaneLabel,
  Sequence,
  SourceHealth,
} from '@hear-my-cart/contracts';
import type { BasketScope, DomainContext, EventDraft, SourceTimer, Step } from '../effects.js';
import type { Result } from '../kernel/index.js';

/** The numbering state of one basket generation's log. */
export interface EventLogState extends BasketScope {
  /** The sequence the next event takes. 0 for a new generation. */
  readonly nextSequence: Sequence;
}

export interface AppendedEvents {
  readonly log: EventLogState;
  /** The numbered events, in the order of the drafts. */
  readonly events: readonly Event[];
}

export type AppendRefusal = 'otherBasket' | 'invalidEvent';

/** A consumer's view of one basket. */
export interface Projection {
  /** The projected basket; null until the first snapshot. */
  readonly basket: Basket | null;
  /** The last sequence applied or included in the snapshot; null until the first snapshot. */
  readonly lastSequence: Sequence | null;
  /** False after a gap or a new generation, until a snapshot arrives. Factual replies need true. */
  readonly fresh: boolean;
  /** IDs of the events seen in the projected generation. */
  readonly seenEventIds: ReadonlySet<EventId>;
}

export type ProjectionOutcome = 'applied' | 'duplicate' | 'older' | 'gap' | 'newGeneration';

export interface ProjectionStep {
  readonly projection: Projection;
  readonly outcome: ProjectionOutcome;
}

/** A full basket and the last event sequence it includes. */
export interface Snapshot {
  readonly basket: Basket;
  readonly sequence: Sequence;
}

/** The health of one lane's register source. */
export interface SourceHealthState {
  readonly lane: LaneLabel | null;
  readonly mode: BasketMode;
  readonly health: SourceHealth;
  readonly lastHeartbeatAt: EpochMs | null;
}

export interface SourceHealthConfig {
  /** Stale this long after the last heartbeat. */
  readonly staleAfterMs: number;
}

export type SourceHealthAction =
  /** The source started: a staffed lane's register connected, or a solo basket was created. */
  | { readonly type: 'start' }
  | { readonly type: 'heartbeat' }
  | { readonly type: 'deadline'; readonly timer: SourceTimer };

/** The basket generation whose log receives `sourceHealthChanged`. */
export type SourceScope = BasketScope;

export type CreateEventLog = (scope: BasketScope) => EventLogState;

export type AppendEvents = (
  log: EventLogState,
  drafts: readonly EventDraft[],
  ctx: DomainContext,
) => Result<AppendedEvents, AppendRefusal>;

/** An empty, not yet fresh projection. */
export type CreateProjection = () => Projection;

export type ProjectEvent = (projection: Projection, event: Event) => ProjectionStep;

export type Resync = (projection: Projection, snapshot: Snapshot) => Projection;

export type CreateSourceHealth = (init: {
  readonly lane: LaneLabel | null;
  readonly mode: BasketMode;
}) => SourceHealthState;

export type ReduceSourceHealth = (
  state: SourceHealthState,
  action: SourceHealthAction,
  scope: SourceScope,
  config: SourceHealthConfig,
  ctx: DomainContext,
) => Step<SourceHealthState, never>;
