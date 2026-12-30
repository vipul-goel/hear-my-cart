import {
  BasketSchema,
  isOpenRequestStatus,
  type ActionId,
  type Basket,
  type CommandResult,
  type LaneLabel,
  type RequestCard,
  type ServerErrorReason,
  type ServerEvent,
} from '@hear-my-cart/contracts';

import {
  NO_AWAITED,
  awaitedCommand,
  awaitedOnNewBasket,
  refusalKindOf,
  refusalsAfter,
  refusalsOnNewBasket,
  withoutRefusal,
  type AwaitedCommand,
} from './refusals.js';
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
 *
 * A request can close while the browser is disconnected: its card is then not among the open cards
 * of the next connection. The browser may say so only once it knows that every open card was sent
 * again. The server sends them all, right after the Snapshot, before it reads any command of that
 * socket, and it answers a command on the socket that sent it. So the first Ack of a connection
 * shows it: the one of the heartbeat the client sends as soon as the Snapshot arrives, if no other.
 * The pairing state and a pending caller are sent before that Ack too, so it also tells the view that
 * everything has arrived (`connectStateReceived`), and only then is a next step chosen.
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
  /**
   * Cards that were open when a connection was lost and that the server has not sent since. The
   * first Ack of a connection shows that their requests closed.
   */
  readonly notSentAgain: readonly RequestCard[];
  /**
   * The commands of this connection that can be refused in their section and have no Ack yet. After
   * a Reset, of those sent before it, only the scans and the card commands.
   */
  readonly awaited: readonly AwaitedCommand[];
  /** How many such commands were sent, for `CommandRefusal.order`. */
  readonly sentCount: number;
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
  notSentAgain: NO_CARDS,
  awaited: NO_AWAITED,
  sentCount: 0,
});

export function reduceRegister(state: RegisterState, input: RegisterInput): RegisterState {
  switch (input.type) {
    case 'connecting':
      return update(
        state,
        // A command of an earlier socket is not answered on this one.
        { connection: 'awaitingSnapshot', resync: false, awaited: NO_AWAITED },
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
    notSentAgain: NO_CARDS,
    awaited: NO_AWAITED,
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
  const recent = [...state.view.recent, entry].slice(-MAX_RECENT_COMMANDS);
  const kind = refusalKindOf(command);
  if (kind === null) return update(state, {}, { recent });
  const order = state.sentCount + 1;
  const awaited = awaitedCommand(state.view, kind, { order, actionId, command });
  return update(
    state,
    { awaited: [...state.awaited, awaited], sentCount: order },
    { recent, refusals: withoutRefusal(state.view.refusals, kind) },
  );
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
      return laterSnapshot(state, event, receivedAt);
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
      return ack(openCardsSent(state), event.actionId, event.result);
    case 'SessionWarning':
      // Null withdraws the warning (EC-PAIR-28).
      return update(state, {}, { sessionExpiresAt: event.expiresAt });
    case 'Error':
      return serverError(state, event.reason);
  }
}

/**
 * The first Snapshot after a connect replaces everything, cards included (docs/TRD.md 12). The
 * cards that were open are remembered until the server sends them again or shows that it will not.
 * When the session is now another one, for example after another tab opened a new lane, nothing that
 * was said of the earlier lane stays. When Reset happened meanwhile, the refusals that name the
 * earlier basket go, as they do on an open connection.
 */
function firstSnapshot(
  state: RegisterState,
  snapshot: EventOf<'Snapshot'>,
  receivedAt: number,
): RegisterState {
  const { basket, catalog, serverTime } = snapshot;
  const { view } = state;
  const sameLane = basket.lane === view.lane;
  const sameBasket = sameLane && basket.id === view.basket?.id;
  const newGeneration = view.basket !== null && basket.generation > view.basket.generation;
  const wereOpen = view.cards.filter((held) => isOpenRequestStatus(held.status));
  const kept = newGeneration ? refusalsOnNewBasket(view.refusals) : view.refusals;
  return update(
    state,
    {
      connection: 'synced',
      notSentAgain: sameLane ? [...state.notSentAgain, ...wereOpen] : NO_CARDS,
    },
    {
      phase: 'live',
      closedWhileDisconnected: sameBasket ? view.closedWhileDisconnected : NO_CARDS,
      refusals: sameLane ? kept : INITIAL_VIEW.refusals,
      laneError: null,
      lane: basket.lane ?? state.view.lane,
      basket,
      catalog,
      pairing: null,
      pairingOffer: null,
      cards: NO_CARDS,
      connectStateReceived: false,
      sessionExpiresAt: null,
      serverClockOffsetMs: serverTime - receivedAt,
    },
  );
}

/**
 * A later Snapshot on the same connection. One of a later generation comes from Reset: it replaces
 * the basket and catalog and clears the pairing, and every card stays, so that an approved request
 * of the earlier generation still shows its outcome. The refusals that stand for scans, lines and
 * discounts go with the earlier basket; those of card commands stay with the cards. A later answer to
 * a quantity, a removal or a discount of the earlier basket brings no refusal, and one to a scan or a
 * card command still does. One of the generation held comes from a change of the source's health, and
 * only that is taken from it. One of an earlier generation changes nothing: an older state never
 * replaces a newer one.
 */
function laterSnapshot(
  state: RegisterState,
  snapshot: EventOf<'Snapshot'>,
  receivedAt: number,
): RegisterState {
  const held = state.view.basket;
  const { basket, catalog, serverTime } = snapshot;
  if (held !== null && basket.generation <= held.generation) return sourceHealth(state, basket);
  return update(
    state,
    { awaited: awaitedOnNewBasket(state.awaited) },
    {
      lane: basket.lane ?? state.view.lane,
      basket,
      catalog,
      pairing: null,
      pairingOffer: null,
      closedWhileDisconnected: NO_CARDS,
      refusals: refusalsOnNewBasket(state.view.refusals),
      serverClockOffsetMs: serverTime - receivedAt,
    },
  );
}

/**
 * The source's health as a Snapshot of the basket held gives it; the lines, revision, total and
 * state stay as they are held. A Snapshot of another generation, or of a lower revision than the one
 * held, changes nothing.
 */
function sourceHealth(state: RegisterState, shown: Basket): RegisterState {
  const held = state.view.basket;
  if (
    held === null ||
    shown.id !== held.id ||
    shown.generation !== held.generation ||
    shown.revision < held.revision ||
    shown.sourceHealth === held.sourceHealth
  ) {
    return state;
  }
  return update(state, {}, { basket: { ...held, sourceHealth: shown.sourceHealth } });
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
  const { cards, closedWhileDisconnected } = state.view;
  const index = cards.findIndex((held) => held.requestId === next.requestId);
  if (index === -1) {
    return update(
      state,
      // Its card says how the request stands, so nothing else has to.
      { notSentAgain: withoutCard(state.notSentAgain, next) },
      {
        cards: [...cards, next],
        closedWhileDisconnected: withoutCard(closedWhileDisconnected, next),
      },
    );
  }
  const held = cards[index];
  if (held !== undefined && held.requestVersion > next.requestVersion) return state;
  return update(state, {}, { cards: cards.map((each, at) => (at === index ? next : each)) });
}

/** The cards without the one of this request: the same array when it is not among them. */
function withoutCard(cards: readonly RequestCard[], { requestId }: RequestCard) {
  return cards.some((each) => each.requestId === requestId)
    ? cards.filter((each) => each.requestId !== requestId)
    : cards;
}

/** Every open card was sent on this connection: the requests still missing closed meanwhile. */
function openCardsSent(state: RegisterState): RegisterState {
  if (state.notSentAgain.length === 0) return state;
  return update(
    state,
    { notSentAgain: NO_CARDS },
    {
      closedWhileDisconnected: [...state.view.closedWhileDisconnected, ...state.notSentAgain],
    },
  );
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

/**
 * Sets the result of the matching command in `recent`, and its refusal or the end of an earlier
 * one. Any Ack, a refusal too, shows that everything sent on connecting has arrived. A repeated Ack
 * changes nothing.
 */
function ack(state: RegisterState, actionId: ActionId, result: CommandResult): RegisterState {
  const { recent, refusals } = state.view;
  const listed = recent.some((entry) => entry.actionId === actionId && entry.result === null);
  const answered = state.awaited.find((entry) => entry.actionId === actionId);
  return update(
    state,
    answered === undefined ? {} : { awaited: state.awaited.filter((entry) => entry !== answered) },
    {
      connectStateReceived: true,
      recent: listed
        ? recent.map((entry) => (entry.actionId === actionId ? { ...entry, result } : entry))
        : recent,
      refusals: answered === undefined ? refusals : refusalsAfter(refusals, answered, result),
    },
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
