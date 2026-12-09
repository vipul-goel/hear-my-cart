import {
  BasketSchema,
  type ActionId,
  type Basket,
  type CommandResult,
  type LaneLabel,
  type RequestCard,
  type ServerErrorReason,
  type ServerEvent,
} from '@hear-my-cart/contracts';

import {
  INITIAL_VIEW,
  MAX_RECENT_COMMANDS,
  type CommandDraft,
  type LaneError,
  type RegisterView,
  type SentCommand,
  type SessionPhase,
} from './view.js';

/*
 * The register's state: a pure reducer over the server's events and the client's own inputs
 * (docs/TRD.md section 12). It keeps the rules of the register protocol in the contracts package:
 * the first Snapshot after a connect replaces everything the browser holds; a Delta applies only on
 * top of the revision held, and a repeated or older one changes nothing; a card is never replaced by
 * an older version of itself. Nothing is optimistic: the basket, the cards and the pairing change
 * only from server events. An input that changes nothing returns the same state object.
 */

/** Where the current socket stands. */
export type Connection =
  /** No socket. Server events change nothing. */
  | 'none'
  /** A socket is opening or open, and its first Snapshot has not arrived. */
  | 'awaitingSnapshot'
  /** The socket's first Snapshot arrived: the phase is `live`. */
  | 'synced';

export interface RegisterState {
  /** What the register screen shows. */
  readonly view: RegisterView;
  readonly connection: Connection;
  /** A Delta showed that updates were missed: the client closes its socket and reconnects. */
  readonly resync: boolean;
  /** The phase a lane request returns to if it fails. */
  readonly laneRequestFrom: 'noLane' | 'ended';
}

export type RegisterInput =
  /** The client is opening a socket. */
  | { readonly type: 'connecting' }
  /** The socket closed. `sessionEnded` when its close code says that no session is live. */
  | { readonly type: 'closed'; readonly sessionEnded: boolean }
  /** A server event that parsed, and the browser's clock when it arrived. */
  | { readonly type: 'event'; readonly event: ServerEvent; readonly receivedAt: number }
  /** A lane request is on its way. */
  | { readonly type: 'laneRequested' }
  /** The server opened a lane for this browser. */
  | { readonly type: 'laneOpened'; readonly lane: LaneLabel }
  /** The lane request failed. */
  | { readonly type: 'laneFailed'; readonly error: LaneError }
  /** The client sent a command with this action ID. */
  | { readonly type: 'sent'; readonly actionId: ActionId; readonly command: CommandDraft };

type EventOf<T extends ServerEvent['type']> = Extract<ServerEvent, { type: T }>;

const frozenView = (phase: SessionPhase): RegisterView => Object.freeze({ ...INITIAL_VIEW, phase });

/** After the session ended: nothing of the old lane is kept (EC-PAIR-30). */
const ENDED_VIEW = frozenView('ended');

const NO_CARDS: readonly RequestCard[] = Object.freeze([]);

/** Commands that `recent` never lists: render receipts and the client's own heartbeats. */
const UNLISTED_COMMANDS: ReadonlySet<CommandDraft['type']> = new Set(['CardRendered', 'Heartbeat']);

/**
 * Before the first socket has answered. The phase is `connecting`, not `noLane`, so that the screen
 * offers no new lane while a session the browser already holds may still resume.
 */
export const INITIAL_REGISTER_STATE: RegisterState = Object.freeze({
  view: frozenView('connecting'),
  connection: 'none',
  resync: false,
  laneRequestFrom: 'noLane',
});

export function reduceRegister(state: RegisterState, input: RegisterInput): RegisterState {
  switch (input.type) {
    case 'connecting':
      return update(
        state,
        { connection: 'awaitingSnapshot', resync: false },
        // A new connection clears the last connection's error.
        { phase: unsyncedPhase(state.view), serverError: null },
      );
    case 'closed':
      return closed(state, input.sessionEnded);
    case 'event':
      return receive(state, input.event, input.receivedAt);
    case 'laneRequested':
      return laneRequested(state);
    case 'laneOpened':
      return state.view.phase === 'opening'
        ? update(state, {}, { phase: 'connecting', lane: input.lane, laneError: null })
        : state;
    case 'laneFailed':
      return state.view.phase === 'opening'
        ? update(state, {}, { phase: state.laneRequestFrom, laneError: input.error })
        : state;
    case 'sent':
      return sent(state, input.actionId, input.command);
  }
}

/** The phase without a current snapshot: `reconnecting` once a basket was shown. */
function unsyncedPhase(view: RegisterView): SessionPhase {
  return view.basket === null ? 'connecting' : 'reconnecting';
}

function closed(state: RegisterState, sessionEnded: boolean): RegisterState {
  if (state.connection === 'none') return state;
  if (!sessionEnded) {
    // Shown as it was until the next snapshot replaces it; no command is sent meanwhile.
    return update(
      state,
      { connection: 'none', resync: false },
      { phase: unsyncedPhase(state.view) },
    );
  }
  // No live session. If this browser had one (a lane it opened, or a snapshot), it ended;
  // otherwise there never was one and the browser offers a new lane.
  const hadSession = state.view.lane !== null || state.view.basket !== null;
  return {
    ...state,
    connection: 'none',
    resync: false,
    view: hadSession ? ENDED_VIEW : INITIAL_VIEW,
  };
}

function laneRequested(state: RegisterState): RegisterState {
  const from = state.view.phase;
  if (from !== 'noLane' && from !== 'ended') return state;
  return update(state, { laneRequestFrom: from }, { phase: 'opening', laneError: null });
}

function sent(state: RegisterState, actionId: ActionId, command: CommandDraft): RegisterState {
  if (state.connection !== 'synced' || UNLISTED_COMMANDS.has(command.type)) return state;
  const entry: SentCommand = { actionId, command, result: null };
  return update(state, {}, { recent: [...state.view.recent, entry].slice(-MAX_RECENT_COMMANDS) });
}

function receive(state: RegisterState, event: ServerEvent, receivedAt: number): RegisterState {
  switch (state.connection) {
    case 'none':
      return state;
    case 'awaitingSnapshot':
      // The server sends the Snapshot first on every connect; anything before it would be
      // replaced by it anyway.
      if (event.type === 'Snapshot') return firstSnapshot(state, event, receivedAt);
      return event.type === 'Error' ? serverError(state, event.reason) : state;
    case 'synced':
      return receiveSynced(state, event, receivedAt);
  }
}

function receiveSynced(
  state: RegisterState,
  event: ServerEvent,
  receivedAt: number,
): RegisterState {
  switch (event.type) {
    case 'Snapshot':
      return resetSnapshot(state, event, receivedAt);
    case 'Delta':
      return delta(state, event);
    case 'Card':
    case 'CardUpdate':
      return card(state, event.card);
    case 'PairingState':
      return pairingState(state, event);
    case 'PairingOffer':
      return pairingOffer(state, event);
    case 'Ack':
      return ack(state, event.actionId, event.result);
    case 'SessionWarning':
      // Null withdraws the warning (EC-PAIR-28).
      return update(state, {}, { sessionExpiresAt: event.expiresAt });
    case 'Error':
      return serverError(state, event.reason);
  }
}

/** The first Snapshot after a connect replaces everything, cards included (docs/TRD.md 12). */
function firstSnapshot(
  state: RegisterState,
  snapshot: EventOf<'Snapshot'>,
  receivedAt: number,
): RegisterState {
  const { basket, catalog, serverTime } = snapshot;
  return update(
    state,
    { connection: 'synced' },
    {
      phase: 'live',
      laneError: null,
      lane: basket.lane ?? state.view.lane,
      basket,
      catalog,
      pairing: null,
      pairingOffer: null,
      cards: NO_CARDS,
      sessionExpiresAt: null,
      serverClockOffsetMs: serverTime - receivedAt,
    },
  );
}

/**
 * A later Snapshot on the same connection comes from Reset: it replaces the basket and catalog and
 * clears the pairing, and every card stays, so that an approved request of the earlier generation
 * still shows its outcome. Reset always starts a later generation, so a Snapshot of the generation
 * held or an earlier one changes nothing: an older state never replaces a newer one.
 */
function resetSnapshot(
  state: RegisterState,
  snapshot: EventOf<'Snapshot'>,
  receivedAt: number,
): RegisterState {
  const held = state.view.basket;
  const { basket, catalog, serverTime } = snapshot;
  if (held !== null && basket.generation <= held.generation) return state;
  return update(
    state,
    {},
    {
      lane: basket.lane ?? state.view.lane,
      basket,
      catalog,
      pairing: null,
      pairingOffer: null,
      serverClockOffsetMs: serverTime - receivedAt,
    },
  );
}

/**
 * A Delta of the held basket and generation applies when it starts at the revision held, and changes
 * nothing when it ends at or below it (a repeat or a reordered older update). A Delta of an earlier
 * generation changes nothing. Any other Delta shows that updates were missed: the screen stops
 * being live and the client reconnects for a snapshot.
 */
function delta(state: RegisterState, change: EventOf<'Delta'>): RegisterState {
  const basket = state.view.basket;
  if (basket === null || change.generation < basket.generation) return state;
  if (change.basketId === basket.id && change.generation === basket.generation) {
    if (change.revision <= basket.revision) return state;
    if (change.fromRevision === basket.revision) {
      const next = applyDelta(basket, change);
      if (next !== null) return update(state, {}, { basket: next });
    }
  }
  return update(state, { connection: 'none', resync: true }, { phase: 'reconnecting' });
}

/**
 * The basket after a Delta: each changed line replaced in place, new lines added at the end, and
 * the new revision, total and state. Null when the result is not a consistent basket, for example a
 * total that is not the sum of the lines, which also shows that updates were missed.
 */
function applyDelta(basket: Basket, change: EventOf<'Delta'>): Basket | null {
  const held = new Set(basket.lines.map((line) => line.lineId));
  const changed = new Map(change.lines.map((line) => [line.lineId, line]));
  const next: Basket = {
    ...basket,
    revision: change.revision,
    state: change.state,
    totalPaise: change.totalPaise,
    lines: [
      ...basket.lines.map((line) => changed.get(line.lineId) ?? line),
      ...change.lines.filter((line) => !held.has(line.lineId)),
    ],
  };
  return BasketSchema.safeParse(next).success ? next : null;
}

/**
 * One card per request ID, in the order each was first received. A Card or CardUpdate replaces the
 * card held for its ID unless the held one has a higher request version, so a replayed older version
 * never replaces a newer one. Either may name a card not held, for example after a reload.
 */
function card(state: RegisterState, next: RequestCard): RegisterState {
  const cards = state.view.cards;
  const index = cards.findIndex((held) => held.requestId === next.requestId);
  if (index === -1) return update(state, {}, { cards: [...cards, next] });
  const held = cards[index];
  if (held !== undefined && held.requestVersion > next.requestVersion) return state;
  return update(state, {}, { cards: cards.map((each, at) => (at === index ? next : each)) });
}

/**
 * The pairing state of the held basket's generation; a state of another generation changes
 * nothing. A standing offer stays only while the status is `confirmed`.
 */
function pairingState(state: RegisterState, event: EventOf<'PairingState'>): RegisterState {
  if (event.generation !== state.view.basket?.generation) return state;
  const { generation, status, code, codeExpiresAt, voidReason } = event;
  return update(
    state,
    {},
    {
      pairing: { generation, status, code, codeExpiresAt, voidReason },
      pairingOffer: status === 'confirmed' ? state.view.pairingOffer : null,
    },
  );
}

/** A pending caller of the held basket's generation; an offer of another generation changes nothing. */
function pairingOffer(state: RegisterState, event: EventOf<'PairingOffer'>): RegisterState {
  if (event.generation !== state.view.basket?.generation) return state;
  const { generation, offerId, expiresAt } = event;
  return update(state, {}, { pairingOffer: { generation, offerId, expiresAt } });
}

/** Sets the result of the matching command in `recent`. A repeated Ack changes nothing. */
function ack(state: RegisterState, actionId: ActionId, result: CommandResult): RegisterState {
  const recent = state.view.recent;
  const index = recent.findIndex((entry) => entry.actionId === actionId);
  const sentCommand = recent[index];
  if (sentCommand === undefined || sentCommand.result !== null) return state;
  return update(
    state,
    {},
    { recent: recent.map((entry, at) => (at === index ? { ...entry, result } : entry)) },
  );
}

function serverError(state: RegisterState, reason: ServerErrorReason): RegisterState {
  return update(state, {}, { serverError: reason });
}

/**
 * The state with these fields and view changes. The same state object when nothing differs, and the
 * same view object when no view field differs, so that nothing renders again for no change.
 */
function update(
  state: RegisterState,
  fields: Partial<Omit<RegisterState, 'view'>>,
  changes: Partial<RegisterView>,
): RegisterState {
  const view = differs(state.view, changes) ? { ...state.view, ...changes } : state.view;
  if (view === state.view && !differs(state, fields)) return state;
  return { ...state, ...fields, view };
}

function differs<T extends object>(current: T, changes: Partial<T>): boolean {
  return (Object.keys(changes) as (keyof T)[]).some((key) => changes[key] !== current[key]);
}
