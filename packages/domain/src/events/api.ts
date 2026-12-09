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
 *   and only a snapshot at or after that event makes it fresh again. While stale, events are not
 *   applied, so events that fill the gap do not make it fresh either. A replayed or reordered event
 *   never moves the revision backwards.
 * - An event of a later generation means the lane was reset: the projection becomes stale until a
 *   snapshot of the latest generation it has been shown, at or after the highest sequence of that
 *   generation it has been shown, or a snapshot of a later generation, arrives. An event of an
 *   earlier generation is `older`.
 * - `resync` replaces the projection with a snapshot and the sequence it includes, and makes it
 *   fresh, unless the snapshot is older than what the projection already holds or has been shown.
 * - Applying an event rebuilds the basket from the event's own data (lines, total, state, health);
 *   nothing is computed from scan activity or elapsed time.
 * - Source health comes from heartbeats only, never from the time since the last scan. A staffed
 *   source starts live, and is stale `staleAfterMs` after its last heartbeat (15 000 by default,
 *   configurable; the register sends one every 5 seconds). Each heartbeat restarts the deadline;
 *   a heartbeat after stale makes it live again. Each change publishes `sourceHealthChanged`. A
 *   solo source is always live and never starts a timer.
 *
 * Decisions the rules above leave open, kept by the implementation as well:
 * - The log is all or nothing. Every draft is checked before any ID is drawn: a draft of another
 *   basket or generation is `otherBasket`; a draft that would not pass `EventSchema` once
 *   numbered, a first event that is not `basketStarted`, or a `basketStarted` after sequence 0
 *   is `invalidEvent`. On a refusal no draft is numbered and the log is unchanged.
 * - Before its first snapshot a projection holds nothing to apply an event to: every event is a
 *   `gap`, nothing is applied and the projection stays not fresh. Each event still sets
 *   `awaitedGeneration` to the larger of its value and the event's generation, and
 *   `highestShownSequence` to the highest sequence shown of that generation, so the first snapshot
 *   must be of that generation at or after that sequence, or of a later generation.
 * - An event applies only when the projection is fresh and the event is the next sequence of the
 *   projected basket. It is applied from its own data: `sampleLoaded` sets the lines, total and
 *   revision; `lineChanged` replaces the line with `after.lineId` in its place, or adds `after` at
 *   the end when `before` is null (where the basket module puts a new line), and sets the total
 *   and revision; `basketStateChanged` sets the state and revision; `sourceHealthChanged` sets the
 *   source health; `requestChanged`, `pairingChanged` and `closeBlocked` only advance the last
 *   sequence. `basketStarted` is sequence 0, so after a snapshot it is `older`.
 * - A basket change at the next sequence must carry the next revision (the projected revision plus
 *   one), start from what the projection holds (`before` equal to the projected line, or no line
 *   with that ID when `before` is null; `from` equal to the projected state), change lines only
 *   on a SCANNING basket, and give a basket that passes `BasketSchema`. Anything else, a revision
 *   at or below the projected one included, is a producer fault: it is a `gap`, nothing is
 *   applied and the projection is not fresh until a snapshot at or after that event. So a revision
 *   never moves backwards and never skips.
 * - While not fresh, an event at the next sequence is a `gap` too: nothing is applied.
 * - An event of the projected generation with another basket ID is not part of this log: `older`.
 * - `seenEventIds` holds the IDs of the events applied in the projected generation. An event that
 *   was not applied is not recorded; it never applies later either, because a snapshot that makes
 *   the projection fresh is at or after it. An event of a later generation leaves the basket, the
 *   last sequence and the IDs as they were, not fresh, and sets `awaitedGeneration` to the larger
 *   of its value and the event's generation. An accepted snapshot sets it back to null. While it
 *   is set the projection is not fresh and no event is applied. It is an ordinary field, so a copy
 *   of a projection keeps it.
 * - `highestShownSequence` is the highest sequence the projection has been shown of the
 *   generation it awaits, or, while it awaits none, of the generation it holds. While it awaits
 *   none, an event of the projected generation and basket past the last sequence that is not
 *   applied raises it to that event's sequence. An event that sets `awaitedGeneration` to a new
 *   generation sets it to that event's sequence, and a later event of the awaited generation
 *   raises it. An applied event or an accepted snapshot sets it to its own sequence. So a
 *   projection that holds a basket and is not fresh has been shown an event past its last
 *   sequence or of a later generation, and a copy that says fresh while it has been shown more is
 *   treated as not fresh.
 * - Resync compares the generation first, then the sequence. A snapshot is older than what the
 *   projection holds or has been shown when its generation is earlier than the projected one or
 *   than `awaitedGeneration`; when it is of the generation `highestShownSequence` speaks of, at a
 *   lower sequence; or when it is of the projected generation at an earlier sequence than the
 *   last, or at the last while the projection is not fresh. A snapshot of the projected generation
 *   with another basket ID or a lower revision, a snapshot of another lane or mode, and one whose
 *   sequence or basket fails the contracts schemas are refused as well. A refused snapshot leaves
 *   the projection unchanged. An accepted snapshot of the projected generation keeps
 *   `seenEventIds`; the first snapshot, or one of another generation, starts an empty set.
 * - Across generations the basket ID is not compared: a projection accepts a snapshot of a later
 *   generation of its lane and mode, by the rules above, whatever its basket ID. That is right for
 *   the register: a Reset starts the next generation under a new basket ID. So a call's projection
 *   must be fed only the basket and generation that its link or its solo session names: every solo
 *   basket has no lane, so a snapshot of another solo basket at a later generation would be
 *   accepted.
 * - A projection must be fed only the events of its own basket's log, and, for the register, of
 *   its lane's later generations. A `gap` or `newGeneration` event is not applied, yet it can raise
 *   `highestShownSequence` or `awaitedGeneration`, and nothing here checks it against a log: a
 *   stray event at a sequence or generation the log never reaches would keep the projection not
 *   fresh until it accepts a snapshot past that event, which may only come with a later
 *   generation. That fails closed, but the projection gives no factual reply until then.
 * - `fresh` speaks only of the event sequence. Whether the register is live is the projected
 *   basket's `sourceHealth`; a factual reply needs a fresh projection and a live source. `resync`
 *   takes the source health as an input: the projected basket is `live` only when the snapshot's
 *   `sourceHealth` and its basket's own both say `live`, and `stale` otherwise. So a snapshot taken
 *   while the source is stale never gives a projection a factual reply can use, and never turns a
 *   stale projection live: only a `sourceHealthChanged` event that says `live`, or a snapshot whose
 *   `sourceHealth` and basket both say `live`, does.
 * - Source health: `start` and `heartbeat` record `ctx.now` as the last heartbeat and start the
 *   source timer for `staleAfterMs` (restarting a running one); on a stale source they publish the
 *   change to live first. A `deadline` turns a live source stale only when at least
 *   `staleAfterMs` has passed since the last heartbeat; an earlier one (the server may deliver a
 *   deadline that a heartbeat has just restarted), one for another lane, one before any heartbeat
 *   and one while stale are ignored. A solo source ignores every action and starts no timer. Each
 *   change between live and stale publishes exactly one `sourceHealthChanged` draft for the given
 *   scope, with no revision, and no other event or announcement.
 * - A source whose mode and lane disagree (a staffed source has a lane, a solo source has none),
 *   and a `staleAfterMs` that is not a whole number of milliseconds above zero, are programming
 *   mistakes and throw. The module never reads the environment.
 */
import type {
  Basket,
  BasketMode,
  EpochMs,
  Event,
  EventId,
  Generation,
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
  /**
   * False on a new projection and after a gap, a producer fault or a new generation, until a
   * snapshot at or after what it has been shown is accepted. Factual replies need true. A factual
   * reply also needs the projected basket's `sourceHealth` to be `live`: a projection is fresh
   * once it accepts a snapshot taken while the source is stale, but its basket then says `stale`.
   */
  readonly fresh: boolean;
  /** IDs of the events applied in the projected generation. */
  readonly seenEventIds: ReadonlySet<EventId>;
  /**
   * The latest generation the projection has been shown an event of that is later than the
   * projected one (before the first snapshot: the latest generation of any event it has been
   * shown), while no snapshot of that generation or a later one has been accepted; null
   * otherwise. While it is set the projection is not fresh, and `resync` refuses a snapshot of an
   * earlier generation.
   */
  readonly awaitedGeneration: Generation | null;
  /**
   * The highest sequence the projection has been shown of `awaitedGeneration` while that is set,
   * and of the projected generation otherwise: the last sequence, or a later one that an event
   * not applied revealed. Null on a new projection. `resync` refuses a snapshot of that generation
   * below it, and a projection shown a sequence past its last one is not fresh.
   */
  readonly highestShownSequence: Sequence | null;
}

export type ProjectionOutcome = 'applied' | 'duplicate' | 'older' | 'gap' | 'newGeneration';

export interface ProjectionStep {
  readonly projection: Projection;
  readonly outcome: ProjectionOutcome;
}

/** A full basket, the last event sequence it includes, and the health of its register source. */
export interface Snapshot {
  readonly basket: Basket;
  readonly sequence: Sequence;
  /**
   * The health of the basket's register source when the snapshot was taken, from the lane's
   * source-health state (`SourceHealthState.health`); a solo source is always live. The basket
   * module's baskets always say `live`, because that module knows nothing of heartbeats, so nobody
   * takes the source health from such a basket alone: `resync` makes the projected basket `live`
   * only when this field and the basket's own `sourceHealth` both say `live`, and `stale`
   * otherwise.
   */
  readonly sourceHealth: SourceHealth;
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

/** The usual `staleAfterMs`: three missed 5-second heartbeats. The server passes its configured value. */
export const DEFAULT_STALE_AFTER_MS = 15_000;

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
