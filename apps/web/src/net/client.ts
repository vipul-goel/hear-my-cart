import {
  CashierCommandSchema,
  REGISTER_CLOSE_CODES,
  type ActionId,
  type ServerEvent,
} from '@hear-my-cart/contracts';

import {
  INITIAL_REGISTER_STATE,
  reduceRegister,
  type RegisterInput,
  type RegisterState,
} from '../state/reducer.js';
import type { CommandDraft, LaneStart, RegisterActions, RegisterView } from '../state/view.js';
import { createActionIdSource } from './action-ids.js';
import { reconnectDelayMs } from './backoff.js';
import type { RegisterClientDependencies, RegisterSocket } from './dependencies.js';
import { registerSocketUrl } from './endpoints.js';
import { requestLane } from './lane-request.js';
import { parseServerMessage } from './messages.js';

/** `WebSocket.OPEN`. */
const SOCKET_OPEN = 1;

/** A normal closure: the code of every close the client makes itself. */
const NORMAL_CLOSURE = 1000;

/** One register screen's link to the server: its socket, timers, lane request and view. */
export interface RegisterClient {
  /** The current view: the same object until something changes. */
  readonly getView: () => RegisterView;
  /** Calls `listener` after each change of the view, and returns the function that stops it. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly actions: RegisterActions;
  /**
   * Starts the client. It tries the socket once to resume a session the browser may already hold,
   * after a reload or in a second tab. It never asks for a lane by itself.
   */
  readonly start: () => void;
  /** Stops the client: closes its socket, cancels its timers and ignores a lane answer still due. */
  readonly stop: () => void;
}

type SnapshotEvent = Extract<ServerEvent, { type: 'Snapshot' }>;

/**
 * Makes a register client over the browser `deps`. Making one opens nothing and reads no browser
 * global; `start` does. Two clients share no state.
 *
 * The socket follows the register protocol's rules (docs/TRD.md 7.2 and 12). After a close with
 * `REGISTER_CLOSE_CODES.sessionEnded` the client never reconnects. After any other close, and when
 * the reducer finds a gap in the updates, it reconnects after 1 s, then twice as long each time up
 * to 30 s, until a snapshot arrives. It sends a heartbeat as soon as the first snapshot of a
 * connection or of a new generation arrives, and every `heartbeatMs` after it while the socket is
 * open; a snapshot that only tells the source's health leaves that as it is. It sends commands only
 * while live, each with a new action ID, and never sends one again after a reconnect.
 */
export function createRegisterClient(deps: RegisterClientDependencies): RegisterClient {
  let state = INITIAL_REGISTER_STATE;
  const listeners = new Set<() => void>();
  const nextActionId = createActionIdSource(deps.randomBytes);
  let running = false;
  /** The socket in use, or null. Whatever another socket reports is ignored. */
  let socket: RegisterSocket | null = null;
  let reconnectTimer: number | null = null;
  let heartbeatTimer: number | null = null;
  /** Reconnects scheduled since the last snapshot, for the backoff. */
  let retries = 0;
  /** Counts lane requests, so that an earlier one's answer, or one after `stop`, is ignored. */
  let laneRequests = 0;
  /** Set by a lane opened with the sample lines, until the first snapshot of that lane. */
  let sampleWanted = false;

  function dispatch(input: RegisterInput): void {
    const next = reduceRegister(state, input);
    if (next === state) return;
    const viewChanged = next.view !== state.view;
    state = next;
    if (viewChanged) for (const listener of [...listeners]) listener();
  }

  function send(draft: CommandDraft): ActionId | null {
    const open = socket;
    if (state.view.phase !== 'live' || open?.readyState !== SOCKET_OPEN) return null;
    const actionId = nextActionId();
    const command = CashierCommandSchema.safeParse({ ...draft, actionId });
    if (!command.success) return null;
    open.send(JSON.stringify(command.data));
    dispatch({ type: 'sent', actionId, command: { ...draft } });
    return actionId;
  }

  function openLane(start: LaneStart): void {
    const phase = state.view.phase;
    if (!running || (phase !== 'noLane' && phase !== 'ended')) return;
    dispatch({ type: 'laneRequested' });
    laneRequests += 1;
    const request = laneRequests;
    void requestLane(deps.fetch, deps.pageOrigin).then((outcome) => {
      if (!running || request !== laneRequests) return;
      if (!outcome.ok) {
        dispatch({ type: 'laneFailed', error: outcome.error });
        return;
      }
      dispatch({ type: 'laneOpened', lane: outcome.lane });
      sampleWanted = start === 'sample';
      retries = 0;
      connect();
    });
  }

  function connect(): void {
    cancelReconnect();
    leaveSocket();
    dispatch({ type: 'connecting' });
    let opened: RegisterSocket;
    try {
      opened = deps.openSocket(registerSocketUrl(deps.pageOrigin()));
    } catch {
      connectionLost();
      return;
    }
    socket = opened;
    opened.addEventListener('message', (event) => {
      if (socket === opened) receive(event.data);
    });
    opened.addEventListener('close', (event) => {
      if (socket === opened) socketClosed(event.code);
    });
  }

  function receive(data: unknown): void {
    const event = parseServerMessage(data);
    if (event === null) return;
    const before = state;
    dispatch({ type: 'event', event, receivedAt: deps.now() });
    if (state.resync) {
      // Updates were missed: leave this socket and reconnect for a snapshot.
      leaveSocket();
      scheduleReconnect();
    } else if (event.type === 'Snapshot' && startsBasket(before)) {
      snapshotApplied(event);
    }
  }

  /** Whether the last event gave a basket to start from: the connection's first, or a new generation's. */
  function startsBasket(before: RegisterState): boolean {
    if (state === before) return false;
    return (
      before.connection !== 'synced' ||
      before.view.basket?.generation !== state.view.basket?.generation
    );
  }

  function snapshotApplied(snapshot: SnapshotEvent): void {
    retries = 0;
    startHeartbeats(snapshot.heartbeatMs);
    if (!sampleWanted) return;
    // Only for the first snapshot of the lane just opened, and only at revision 0.
    sampleWanted = false;
    const { basket } = snapshot;
    if (basket.revision === 0) send({ type: 'LoadSample', generation: basket.generation });
  }

  function socketClosed(code: number): void {
    if (code !== REGISTER_CLOSE_CODES.sessionEnded) {
      connectionLost();
      return;
    }
    // No live session: the session expired or its lane closed, or there never was one.
    socket = null;
    stopHeartbeats();
    sampleWanted = false;
    retries = 0;
    dispatch({ type: 'closed', sessionEnded: true });
  }

  function connectionLost(): void {
    socket = null;
    stopHeartbeats();
    dispatch({ type: 'closed', sessionEnded: false });
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (!running || reconnectTimer !== null) return;
    const delayMs = reconnectDelayMs(retries);
    retries += 1;
    reconnectTimer = deps.setTimeout(() => {
      reconnectTimer = null;
      if (running) connect();
    }, delayMs);
  }

  function cancelReconnect(): void {
    if (reconnectTimer === null) return;
    deps.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  /** Stops using the current socket: closes it and ignores whatever it reports afterwards. */
  function leaveSocket(): void {
    stopHeartbeats();
    const left = socket;
    socket = null;
    left?.close(NORMAL_CLOSURE);
  }

  function startHeartbeats(intervalMs: number): void {
    stopHeartbeats();
    const beat = (): void => {
      heartbeatTimer = null;
      if (send({ type: 'Heartbeat' }) === null) return;
      heartbeatTimer = deps.setTimeout(beat, intervalMs);
    };
    beat();
  }

  function stopHeartbeats(): void {
    if (heartbeatTimer === null) return;
    deps.clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }

  function start(): void {
    if (running) return;
    running = true;
    retries = 0;
    connect();
  }

  function stop(): void {
    if (!running) return;
    running = false;
    laneRequests += 1;
    sampleWanted = false;
    cancelReconnect();
    leaveSocket();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return Object.freeze({
    getView: () => state.view,
    subscribe,
    actions: Object.freeze({ openLane, send }),
    start,
    stop,
  });
}
