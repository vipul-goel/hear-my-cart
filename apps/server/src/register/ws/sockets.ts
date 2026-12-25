/**
 * The register sockets of one app: each one serves the lane of the session its cookie names, from
 * the accepted upgrade to its close (docs/TRD.md sections 7.2 and 14). The rules both sides keep are
 * listed in the register protocol (packages/contracts/src/register.ts); these notes say how the
 * server keeps them.
 *
 * - Authority comes only from the session the cookie names: its capability is the only one ever
 *   given to the cashier adapter. A socket whose cookie names no live session, or whose lane the
 *   store or pairing no longer knows, is closed at once with `REGISTER_CLOSE_CODES.sessionEnded`
 *   and is sent nothing. Nothing a browser sends names a lane, a role or a price.
 * - On connect, in one synchronous step: the store's current basket as a `Snapshot`, the lane's
 *   `PairingState` and a standing `PairingOffer`, a `Card` for each open card, a standing
 *   `SessionWarning`, then the subscription to the lane on the bus. Nothing is delivered in
 *   between, so nothing is lost or sent twice.
 * - Each socket has one bus listener, which only reads the store and sends frames. A delivery can
 *   arrive in the middle of a core step (../../services/store/store.ts), so it never acts through a
 *   service. Basket events of the generation the socket last sent a snapshot for become `Delta`s
 *   from the revision it last sent, with the total and state as of each revision; an event at or
 *   below that revision is skipped. The `basketStarted` of a later generation (Reset) becomes that
 *   generation's `Snapshot`; its `PairingState` follows as a pairing message. A change of the
 *   source's health, and not a heartbeat that changes nothing, becomes a `Snapshot` of the
 *   generation the socket is at; the revision its next `Delta` starts from stays as it was. Cards,
 *   pairing screens and warnings pass on as they are; other events send nothing. `laneClosed`
 *   sends an `Error` with reason `sessionExpired`, then closes the socket with `sessionEnded`.
 * - A text frame must hold a command that passes the protocol's strict schema; anything else gets
 *   an `Error` with reason `invalidMessage` and changes nothing. Every command that parses gets
 *   exactly one `Ack` on the socket that sent it. Action IDs are de-duplicated per session, across
 *   its sockets and reconnects (./actions.ts): a repeat gets the first result and reaches no
 *   service.
 * - `ExtendSession` goes to the session store alone. `Heartbeat` and `CardRendered` go to the
 *   cashier adapter without restarting the idle period. Every other command restarts it first, and
 *   is answered `sessionExpired` without reaching the adapter when the session is gone. The adapter
 *   is called at once, in arrival order, with the command minus its action ID, so a frame reaches
 *   the generation's serial queue in the order it arrived; versions are passed on unchanged.
 * - A failure of the cashier adapter is answered `unknown` and logged with one fixed line. A throw
 *   while serving a socket ends that socket alone, with close code 1011 and one fixed line.
 * - Limits (./limits.ts). A command over its socket's limit runs nothing, restarts no idle period
 *   and is answered `rejected` with reason `rateLimited`; a repeat of an earlier action ID runs
 *   nothing either, so it is answered as always and is no command to that limit. These refusals are
 *   remembered apart from the results of the actions that ran, so a flood pushes none of those out.
 *   The other limits, on the messages a socket sends, on the sockets of a session and on what waits
 *   to be sent, cut a socket off: its connection is dropped without a close code, which a browser
 *   takes as a lost connection. It reconnects with backoff, the session and its lane stand, and
 *   the result of every action the socket ran is still there under its action ID.
 * - No log line names a cookie, a session, a lane, an origin, an action ID, a command or a code.
 */
import {
  REGISTER_CLOSE_CODES,
  type ActionId,
  type Basket,
  type BasketId,
  type BasketState,
  type CashierCommand,
  type CommandResult,
  type Event,
  type Generation,
  type Line,
  type Paise,
  type Revision,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { Clock } from '@hear-my-cart/domain/kernel';
import WebSocket, { type RawData } from 'ws';

import type { AppConfig } from '../../config/index.js';
import type { AppLogger } from '../../logging/index.js';
import type {
  CashierSession,
  LaneMessage,
  LanePairingView,
  RegisterServices,
  SessionStore,
  Unsubscribe,
} from '../../services/index.js';
import { createActionLedger, type ActionLedger } from './actions.js';
import {
  INVALID_MESSAGE,
  SESSION_EXPIRED,
  cardEventOf,
  pairingEventOf,
  parseCommand,
  registerCatalogOf,
  textOf,
} from './frames.js';
import {
  MAX_COMMANDS_PER_WINDOW,
  MAX_MESSAGES_PER_WINDOW,
  MAX_SOCKETS_PER_SESSION,
  MAX_UNSENT_BYTES,
  SOCKET_LIMIT_LINES,
  createWindowLimiter,
  type WindowLimiter,
} from './limits.js';

/** A close the register socket makes for its own reasons: a code and fixed words that name no value. */
export interface RegisterSocketClose {
  readonly code: number;
  readonly reason: string;
}

/** The closes the register socket makes. */
export const REGISTER_SOCKET_CLOSES = Object.freeze({
  /** No live session, or its lane closed. The browser does not reconnect: it offers a new lane. */
  sessionEnded: Object.freeze({ code: REGISTER_CLOSE_CODES.sessionEnded, reason: 'session ended' }),
  /**
   * The app is closing, and the register's own shutdown closed the socket. The code is the
   * going-away code the app's generic close also uses, so the browser reconnects with backoff; the
   * reason is the register's own, so the two closes can be told apart.
   */
  goingAway: Object.freeze({ code: 1001, reason: 'register closing' }),
  /** Serving the socket failed. The browser reconnects with backoff and is sent a new snapshot. */
  internalError: Object.freeze({ code: 1011, reason: 'internal error' }),
} satisfies Record<string, RegisterSocketClose>);

/** The fixed line written when serving a socket failed; the socket is closed with 1011. */
export const SOCKET_FAILED_LINE = 'register socket failed';
/** The fixed line written when the cashier adapter failed an action, which is answered `unknown`. */
export const ACTION_FAILED_LINE = 'register action failed';

const APPLIED: CommandResult = Object.freeze({ outcome: 'applied' });
const UNKNOWN: CommandResult = Object.freeze({ outcome: 'unknown' });
const SESSION_GONE: CommandResult = Object.freeze({
  outcome: 'rejected',
  reason: 'sessionExpired',
});
const TOO_MANY: CommandResult = Object.freeze({ outcome: 'rejected', reason: 'rateLimited' });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A command without its action ID: what the session store or the cashier adapter is asked to do. */
type RequestedAction = DistributiveOmit<CashierCommand, 'actionId'>;

/** A basket event that carries a revision and changes what the register shows of the basket. */
type BasketChange = Extract<
  Event,
  { readonly kind: 'sampleLoaded' | 'lineChanged' | 'basketStateChanged' }
>;

/** What a socket last sent of its lane's basket: the snapshot or delta it is at. */
interface SentBasket {
  readonly basketId: BasketId;
  readonly generation: Generation;
  readonly revision: Revision;
  readonly totalPaise: Paise;
  readonly state: BasketState;
}

/** What a session remembers of its commands, across its sockets and reconnects. */
interface SessionActions {
  /** The results of the actions that ran. */
  readonly ran: ActionLedger;
  /** The commands refused over a socket's limit, so that a repeat of one is refused again. */
  readonly refused: ActionLedger;
}

/** One served socket. */
interface Connection {
  readonly socket: WebSocket;
  readonly session: CashierSession;
  readonly actions: SessionActions;
  readonly messages: WindowLimiter;
  readonly commands: WindowLimiter;
  /** True once a command of this socket was refused over the limit: that is logged once. */
  overLimit: boolean;
  /** When the socket was last heard from, as a place in the order of all frames and connects. */
  heard: number;
  sent: SentBasket;
  /** False once the server has started to close the socket or the socket has closed. */
  open: boolean;
  unsubscribe: Unsubscribe | null;
}

export interface RegisterSocketsDeps {
  readonly config: Pick<AppConfig, 'timing'>;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly services: RegisterServices;
  readonly sessions: SessionStore;
}

export interface RegisterSockets {
  /**
   * Serves a socket whose upgrade passed the origin check, as the session its request's `Cookie`
   * header names. Never throws.
   */
  accept(socket: WebSocket, cookieHeader: string | undefined): void;
  /** Closes every socket still served, because the app is closing. */
  shutdown(): void;
}

function sentOf(basket: Basket): SentBasket {
  return {
    basketId: basket.id,
    generation: basket.generation,
    revision: basket.revision,
    totalPaise: basket.totalPaise,
    state: basket.state,
  };
}

function ignoreSendError(): void {
  // A frame that cannot be written means the socket is closing; its close event ends the connection.
}

function closeSocket(socket: WebSocket, close: RegisterSocketClose): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(close.code, close.reason);
  }
}

/**
 * Builds the register sockets of one app. Building draws nothing from the random source, starts no
 * timer and writes no log line.
 */
export function createRegisterSockets(deps: RegisterSocketsDeps): RegisterSockets {
  const { config, logger, clock, services, sessions } = deps;
  const { bus, cashier, pairing, requests, store } = services;
  const catalog = registerCatalogOf(services.catalog);
  /** Each session's action results, kept while the session object is reachable. */
  const remembered = new WeakMap<CashierSession, SessionActions>();
  const connections = new Set<Connection>();
  /** Counts the frames and connects of all sockets, for `Connection.heard`. */
  let heardCount = 0;

  function actionsOf(session: CashierSession): SessionActions {
    const known = remembered.get(session);
    if (known !== undefined) return known;
    const actions = { ran: createActionLedger(), refused: createActionLedger() };
    remembered.set(session, actions);
    return actions;
  }

  /*
   * Sending and closing
   */

  function send(connection: Connection, event: ServerEvent): void {
    if (!connection.open || connection.socket.readyState !== WebSocket.OPEN) return;
    if (connection.socket.bufferedAmount > MAX_UNSENT_BYTES) {
      cutOff(connection, SOCKET_LIMIT_LINES.unsent);
      return;
    }
    connection.socket.send(JSON.stringify(event), ignoreSendError);
  }

  /** Stops serving a connection: nothing is sent on it again. Idempotent. */
  function forget(connection: Connection): void {
    connection.open = false;
    connections.delete(connection);
    const unsubscribe = connection.unsubscribe;
    connection.unsubscribe = null;
    unsubscribe?.();
  }

  function end(connection: Connection, close: RegisterSocketClose): void {
    if (!connection.open) return;
    forget(connection);
    closeSocket(connection.socket, close);
  }

  /**
   * Ends a connection that met a limit: this socket only, with one fixed line. It is dropped at
   * once, with no close handshake to wait for: what is over a limit must not stay for its answer.
   */
  function cutOff(connection: Connection, line: string): void {
    if (!connection.open) return;
    logger.warn(line);
    forget(connection);
    connection.socket.terminate();
  }

  /** Makes room for one more socket of a session: cuts off those heard from longest ago. */
  function makeRoom(session: CashierSession): void {
    const own = [...connections]
      .filter((connection) => connection.session === session)
      .sort((a, b) => a.heard - b.heard);
    const over = own.length - (MAX_SOCKETS_PER_SESSION - 1);
    for (const connection of own.slice(0, Math.max(0, over))) {
      cutOff(connection, SOCKET_LIMIT_LINES.sockets);
    }
  }

  /** Ends a connection whose serving threw: this socket only, with one fixed line. */
  function fail(connection: Connection): void {
    if (!connection.open) return;
    logger.error(SOCKET_FAILED_LINE);
    end(connection, REGISTER_SOCKET_CLOSES.internalError);
  }

  /*
   * The basket
   */

  function snapshotFrame(basket: Basket): ServerEvent {
    return {
      type: 'Snapshot',
      basket,
      catalog: [...catalog],
      heartbeatMs: config.timing.heartbeatMs,
      serverTime: clock.now(),
    };
  }

  function sendSnapshot(connection: Connection, basket: Basket): void {
    send(connection, snapshotFrame(basket));
    connection.sent = sentOf(basket);
  }

  function sendDelta(
    connection: Connection,
    event: BasketChange,
    lines: readonly Line[],
    totalPaise: Paise,
    state: BasketState,
  ): void {
    const sent = connection.sent;
    if (
      event.basketId !== sent.basketId ||
      event.generation !== sent.generation ||
      event.revision <= sent.revision
    ) {
      return;
    }
    send(connection, {
      type: 'Delta',
      basketId: sent.basketId,
      generation: sent.generation,
      fromRevision: sent.revision,
      revision: event.revision,
      lines: [...lines],
      totalPaise,
      state,
    });
    connection.sent = { ...sent, revision: event.revision, totalPaise, state };
  }

  /** The generation Reset started: its basket, as the store holds it now, replaces the last one. */
  function sendNewGeneration(connection: Connection, event: Event): void {
    if (event.generation <= connection.sent.generation) return;
    const snapshot = store.snapshot({ basketId: event.basketId, generation: event.generation });
    if (snapshot === null) throw new Error('The store does not hold the generation that started.');
    sendSnapshot(connection, snapshot.basket);
  }

  /**
   * The source's health changed: a snapshot of the generation the socket is at. The browser takes
   * only the health from it, so `sent` stays, and every later delta starts where the last one ended.
   */
  function sendSourceHealth(connection: Connection, event: Event): void {
    if (event.generation !== connection.sent.generation) return;
    const snapshot = store.snapshot({ basketId: event.basketId, generation: event.generation });
    if (snapshot === null) throw new Error('The store does not hold the generation of the source.');
    send(connection, snapshotFrame(snapshot.basket));
  }

  function onEvent(connection: Connection, event: Event): void {
    const { totalPaise, state } = connection.sent;
    switch (event.kind) {
      case 'basketStarted':
        sendNewGeneration(connection, event);
        return;
      case 'sampleLoaded':
        sendDelta(connection, event, event.payload.lines, event.payload.totalPaise, state);
        return;
      case 'lineChanged':
        sendDelta(connection, event, [event.payload.after], event.payload.totalPaise, state);
        return;
      case 'basketStateChanged':
        sendDelta(connection, event, [], totalPaise, event.payload.to);
        return;
      case 'sourceHealthChanged':
        sendSourceHealth(connection, event);
        return;
      case 'requestChanged':
      case 'pairingChanged':
      case 'closeBlocked':
        // Cards and screens come as their own messages; a refused Ready or End is answered by its
        // Ack alone.
        return;
    }
  }

  /** The socket's one bus listener: reads the store and sends frames, and acts through no service. */
  function onLaneMessage(connection: Connection, message: LaneMessage): void {
    if (!connection.open) return;
    try {
      switch (message.kind) {
        case 'event':
          onEvent(connection, message.event);
          return;
        case 'card':
          send(connection, cardEventOf(message.delivery, message.card));
          return;
        case 'pairing':
          send(connection, pairingEventOf(message.generation, message.screen));
          return;
        case 'sessionWarning':
          send(connection, { type: 'SessionWarning', expiresAt: message.expiresAt });
          return;
        case 'laneClosed':
          send(connection, SESSION_EXPIRED);
          end(connection, REGISTER_SOCKET_CLOSES.sessionEnded);
          return;
      }
    } catch {
      fail(connection);
    }
  }

  /*
   * Commands
   */

  function actionFailed(): CommandResult {
    logger.error(ACTION_FAILED_LINE);
    return UNKNOWN;
  }

  /** Runs an action for the session now. The cashier adapter, if reached, is called before this returns. */
  function perform(session: CashierSession, action: RequestedAction): Promise<CommandResult> {
    if (action.type === 'ExtendSession') {
      return Promise.resolve(sessions.touch(session) ? APPLIED : SESSION_GONE);
    }
    // Heartbeats and receipts are not cashier actions: they never restart the idle period. Every
    // other action restarts it first, which also withdraws a standing warning through the bus.
    if (action.type !== 'Heartbeat' && action.type !== 'CardRendered' && !sessions.touch(session)) {
      return Promise.resolve(SESSION_GONE);
    }
    return cashier.act(session.capability, action);
  }

  /** An action's result: never a rejection, since every command that parses is answered. */
  function run(session: CashierSession, action: RequestedAction): Promise<CommandResult> {
    try {
      return perform(session, action).catch(actionFailed);
    } catch {
      return Promise.resolve(actionFailed());
    }
  }

  function answer(connection: Connection, actionId: ActionId, result: CommandResult): void {
    try {
      // A result for a socket that has closed is kept for repeats and not sent.
      send(connection, { type: 'Ack', actionId, result });
    } catch {
      fail(connection);
    }
  }

  /** The result a command is answered with: its action ID's first one, or that of running it now. */
  function resultOf(connection: Connection, command: CashierCommand): Promise<CommandResult> {
    const { actionId, ...action } = command;
    const { ran, refused } = connection.actions;
    const first = ran.known(actionId) ?? refused.known(actionId);
    if (first !== null) return first;
    if (connection.commands.take()) {
      return ran.resultOf(actionId, () => run(connection.session, action));
    }
    if (!connection.overLimit) {
      connection.overLimit = true;
      logger.warn(SOCKET_LIMIT_LINES.commands);
    }
    return refused.resultOf(actionId, () => Promise.resolve(TOO_MANY));
  }

  function onFrame(connection: Connection, data: RawData, isBinary: boolean): void {
    if (!connection.open) return;
    connection.heard = heardCount += 1;
    try {
      if (!connection.messages.take()) {
        cutOff(connection, SOCKET_LIMIT_LINES.messages);
        return;
      }
      const command = isBinary ? null : parseCommand(textOf(data));
      if (command === null) {
        send(connection, INVALID_MESSAGE);
        return;
      }
      void resultOf(connection, command).then((settled) => {
        answer(connection, command.actionId, settled);
      });
    } catch {
      fail(connection);
    }
  }

  /*
   * Connecting
   */

  /** Starts serving a socket for a session: its frames and its close reach the connection. */
  function track(socket: WebSocket, session: CashierSession, basket: Basket): Connection {
    makeRoom(session);
    const connection: Connection = {
      socket,
      session,
      actions: actionsOf(session),
      messages: createWindowLimiter(clock, MAX_MESSAGES_PER_WINDOW),
      commands: createWindowLimiter(clock, MAX_COMMANDS_PER_WINDOW),
      overLimit: false,
      heard: (heardCount += 1),
      sent: sentOf(basket),
      open: true,
      unsubscribe: null,
    };
    connections.add(connection);
    socket.on('message', (data: RawData, isBinary: boolean) => {
      onFrame(connection, data, isBinary);
    });
    socket.on('close', () => {
      forget(connection);
    });
    return connection;
  }

  /**
   * Sends what the lane shows now and subscribes to what follows, in one synchronous step: no
   * delivery comes between what is read and sent here and the subscription.
   */
  function connect(connection: Connection, basket: Basket, view: LanePairingView): void {
    const { session } = connection;
    const { lane } = session.capability;
    sendSnapshot(connection, basket);
    send(connection, pairingEventOf(view.generation, view.state));
    if (view.offer !== null) send(connection, pairingEventOf(view.generation, view.offer));
    for (const card of requests.openCards(lane)) send(connection, cardEventOf('new', card));
    const warning = sessions.warning(session);
    if (warning !== null) send(connection, { type: 'SessionWarning', expiresAt: warning });
    // A connection that was cut off on the way takes no more messages.
    if (!connection.open) return;
    connection.unsubscribe = bus.subscribeLane(lane, (message) => {
      onLaneMessage(connection, message);
    });
  }

  function accept(socket: WebSocket, cookieHeader: string | undefined): void {
    let connection: Connection | null = null;
    try {
      const session = sessions.authenticate(cookieHeader);
      if (session === null) {
        closeSocket(socket, REGISTER_SOCKET_CLOSES.sessionEnded);
        return;
      }
      const { lane } = session.capability;
      const current = store.current(lane);
      const view = pairing.laneView(lane);
      if (current === null || view === null) {
        closeSocket(socket, REGISTER_SOCKET_CLOSES.sessionEnded);
        return;
      }
      connection = track(socket, session, current.basket);
      connect(connection, current.basket, view);
    } catch {
      if (connection !== null) {
        fail(connection);
        return;
      }
      logger.error(SOCKET_FAILED_LINE);
      closeSocket(socket, REGISTER_SOCKET_CLOSES.internalError);
    }
  }

  return Object.freeze({
    accept,
    shutdown(): void {
      for (const connection of [...connections]) end(connection, REGISTER_SOCKET_CLOSES.goingAway);
    },
  });
}
