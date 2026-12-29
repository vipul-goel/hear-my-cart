import { Buffer } from 'node:buffer';

import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';
import WebSocket, { type RawData } from 'ws';

import type { AppLogger } from '../../../logging/index.js';
import {
  logViewOf,
  setupMismatchOf,
  traceViewOf,
  type RelayTraceView,
  type SetupMismatch,
} from '../messages/index.js';
import type {
  AcceptedCall,
  CallEndSource,
  ClaimCallResult,
  ConnectRelayCall,
  OutboundRelayMessage,
  PendingCallStore,
  RelayCallHandler,
  RelayMessageCodec,
  RelaySocketPort,
  SignatureValidator,
} from '../types.js';

/** How long a socket may stay open without a `setup` message before it is closed. */
export const SETUP_TIMEOUT_MS = 10_000;

/** The close codes the relay socket sends. */
export const RELAY_CLOSE_CODES = Object.freeze({
  /** The call ended, or the call session closed the socket. */
  normal: 1000,
  /** The server is shutting down. */
  goingAway: 1001,
  /** The socket broke a rule: no valid `setup` first, or a call it may not claim. */
  policyViolation: 1008,
  /** The application failed while connecting or handling the call. */
  internalError: 1011,
});

/**
 * The close reasons the relay socket sends: fixed words that name no value, the same whatever
 * rule was broken, so a refused socket learns nothing about the call it named.
 */
export const RELAY_CLOSE_REASONS = Object.freeze({
  normal: 'call ended',
  goingAway: 'server closing',
  policyViolation: 'policy violation',
  internalError: 'internal error',
});

type ClaimRefusal = Extract<ClaimCallResult, { ok: false }>['reason'];

/**
 * Why a socket was closed before it was connected to a call. Fixed words only. A `not-setup`
 * refusal's log line also names the frame's kind, type and field names and, for an `info` frame,
 * the event's own name when it is 1 to 32 ASCII letters (the logger writes a 32-letter name as
 * [redacted]) and, for a speaking event, `on`, `off` or `other`, and for a `prompt` frame the two
 * words of its trace view; see NotSetupDetail. The other refusals' lines say the reason and nothing
 * else.
 *
 * - `not-setup`: the first message was not a valid `setup` (a binary frame, text that does not
 *   parse, another message type or a `setup` of an unexpected shape).
 * - `setup-timeout`: no message arrived in time.
 * - `wrong-account`: the `setup` named another account.
 * - the rest: the call store refused the claim.
 */
export type RelayRefusal = 'not-setup' | 'setup-timeout' | 'wrong-account' | ClaimRefusal;

/**
 * What the refusal line of a `not-setup` first frame adds: whether the frame was binary or text,
 * the trace view of a text frame, and for a frame of type `setup` the fields that kept it from
 * being read. It holds names and no value of the frame, except that the trace view of an `info`
 * frame carries the event's own name when it is 1 to 32 ASCII letters (the logger writes a
 * 32-letter name as [redacted]). Of a speaking event's value, and of whether a prompt was final and
 * where in the turn it stands, the trace view has only words of its own. With these the log says
 * which field a changed `setup` had.
 */
type NotSetupDetail =
  | { readonly frameKind: 'binary'; readonly relayType: 'unknown' }
  | ({ readonly frameKind: 'text' } & RelayTraceView & Partial<SetupMismatch>);

export interface RelayConnectionDeps {
  readonly logger: AppLogger;
  readonly scheduler: Scheduler;
  readonly signatures: SignatureValidator;
  readonly calls: PendingCallStore;
  readonly messages: RelayMessageCodec;
  readonly connect: ConnectRelayCall;
}

/** One relay socket, from the accepted upgrade to its end. */
export interface RelayConnection {
  /**
   * Closes the socket because the server is shutting down, and tears its call down once if it
   * had one. Idempotent.
   */
  shutdown(): void;
}

/** The name of a thrown value's type, when it is a short plain word: never its message. */
export function errorTypeOf(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z]{1,40}$/.test(name) ? name : 'unknown';
}

/** The text of a text frame. The socket has already checked that it is valid UTF-8. */
function textOf(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function ignoreSendError(): void {
  // A frame that cannot be written means the socket is closing; its close event ends the call.
}

/**
 * Takes over a socket whose upgrade passed the signature check. `registry` holds every live
 * connection of the app; the connection removes itself when it is over.
 *
 * - The first frame must be a text frame that parses as `setup`, within SETUP_TIMEOUT_MS. Then
 *   the account is checked, then the call is claimed with its relay token. Anything else closes
 *   the socket with a policy violation; such a socket never reaches `connect` and ends no call.
 * - After a claim, `connect` is called once with the socket's port. Every later text frame is
 *   parsed, logged by its trace view and handed to the handler in arrival order; a repeated
 *   `setup` and a binary frame are dropped and logged. The trace view holds the type and field
 *   names; for an `info` event, its own name when it is 1 to 32 ASCII letters (the logger writes a
 *   32-letter name as [redacted]) and, for a speaking event, `on`, `off` or `other`; and for a
 *   prompt, `final` or `unfinished`, and `start`, `interim`, `end` or `none` for where in the
 *   caller's turn it stands. No other value of the frame is logged.
 * - The store's end-of-call listener is the only place the handler's `onClosed` is called: a
 *   socket close ends the call in the store, and a status callback ends it there too, so either
 *   order gives one teardown.
 * - A log line names the call by its handle and says fixed words. Of a message it holds the type
 *   and field names only (its log view, its trace view, or the fields that kept a `setup` from
 *   being read), plus, on a trace view, an `info` event's own name when it is 1 to 32 ASCII
 *   letters (the logger writes a 32-letter name as [redacted]), the word for a speaking event and
 *   the two words for a prompt. No other value of a message is logged.
 */
export function openRelayConnection(
  socket: WebSocket,
  deps: RelayConnectionDeps,
  registry: Set<RelayConnection>,
): RelayConnection {
  const { logger, scheduler, signatures, calls, messages, connect } = deps;

  let phase: 'awaiting-setup' | 'connected' | 'done' = 'awaiting-setup';
  let setupTimer: TimerHandle | null = null;
  let accepted: AcceptedCall | null = null;
  let handler: RelayCallHandler | null = null;
  /** True while `connect` runs, so a teardown during it can be passed on once it returns. */
  let connecting = false;
  let endedWhileConnecting: CallEndSource | null = null;
  /** True once the server has started to close the socket: no message is delivered after it. */
  let closeRequested = false;
  let stopListening: (() => void) | null = null;

  const isOpen = (): boolean => socket.readyState === WebSocket.OPEN;

  const closeSocket = (code: number, reason: string): void => {
    closeRequested = true;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(code, reason);
    }
  };

  const callFields = (): { call?: string } => (accepted === null ? {} : { call: accepted.handle });

  const forget = (): void => {
    setupTimer?.cancel();
    setupTimer = null;
    stopListening?.();
    stopListening = null;
    registry.delete(connection);
  };

  const notifyClosed = (target: RelayCallHandler, source: CallEndSource): void => {
    try {
      target.onClosed(source);
    } catch (error) {
      logger.error({ ...callFields(), errorType: errorTypeOf(error) }, 'relay teardown failed');
    }
  };

  /** The single teardown of an accepted call, run by the store's end-of-call listener. */
  const teardown = (source: CallEndSource): void => {
    if (phase === 'done') return;
    phase = 'done';
    forget();
    // A status callback ended the call while its socket is open: close it normally.
    closeSocket(RELAY_CLOSE_CODES.normal, RELAY_CLOSE_REASONS.normal);
    logger.info({ ...callFields(), outcome: 'ended', source }, 'relay call ended');
    if (handler !== null) notifyClosed(handler, source);
    else if (connecting) endedWhileConnecting = source;
  };

  /** Ends the accepted call in the store; its listener tears the connection down. */
  const endCall = (): void => {
    if (accepted === null || phase !== 'connected') return;
    calls.end(accepted.callSid, 'socket');
    // The store calls the listener for every call it ends; this covers a call it no longer knew.
    teardown('socket');
  };

  const refuse = (reason: RelayRefusal, detail?: NotSetupDetail): void => {
    if (phase !== 'awaiting-setup') return;
    phase = 'done';
    forget();
    logger.warn({ outcome: 'refused', reason, ...detail }, 'relay socket refused');
    closeSocket(RELAY_CLOSE_CODES.policyViolation, RELAY_CLOSE_REASONS.policyViolation);
  };

  const fail = (): void => {
    closeSocket(RELAY_CLOSE_CODES.internalError, RELAY_CLOSE_REASONS.internalError);
    endCall();
  };

  const port: RelaySocketPort = Object.freeze({
    get open(): boolean {
      return !closeRequested && phase === 'connected' && isOpen();
    },
    send(message: OutboundRelayMessage): boolean {
      if (closeRequested || phase !== 'connected' || !isOpen()) return false;
      let frame: string;
      try {
        frame = messages.serializeOutbound(message);
      } catch (error) {
        // A refused message is a programming fault: it is logged by its type and passed on.
        logger.error(
          { ...callFields(), ...logViewOf(message), errorType: errorTypeOf(error) },
          'relay message refused',
        );
        throw error;
      }
      socket.send(frame, ignoreSendError);
      return true;
    },
    close(): void {
      if (closeRequested) return;
      closeSocket(RELAY_CLOSE_CODES.normal, RELAY_CLOSE_REASONS.normal);
    },
  });

  const accept = (call: AcceptedCall): void => {
    phase = 'connected';
    accepted = call;
    stopListening = calls.onEnded((ended) => {
      if (ended.callSid === call.callSid) teardown(ended.source);
    });
    logger.info({ call: call.handle, outcome: 'connected' }, 'relay call connected');

    let created: RelayCallHandler;
    connecting = true;
    try {
      created = connect(call, port);
    } catch (error) {
      connecting = false;
      logger.error({ call: call.handle, errorType: errorTypeOf(error) }, 'relay connect failed');
      // There is no handler, so the teardown has nobody to tell.
      fail();
      return;
    }
    connecting = false;
    if (endedWhileConnecting !== null) {
      notifyClosed(created, endedWhileConnecting);
      return;
    }
    handler = created;
  };

  const readSetup = (data: RawData, isBinary: boolean): void => {
    if (isBinary) {
      refuse('not-setup', { frameKind: 'binary', relayType: 'unknown' });
      return;
    }
    const frame = textOf(data);
    const message = messages.parseInbound(frame);
    if (message.type !== 'setup') {
      refuse('not-setup', {
        frameKind: 'text',
        ...traceViewOf(frame, message),
        ...setupMismatchOf(frame),
      });
      return;
    }
    setupTimer?.cancel();
    setupTimer = null;
    if (!signatures.isExpectedAccount(message.accountSid)) {
      refuse('wrong-account');
      return;
    }
    const claim = calls.claim(message.callSid, message.relayToken);
    if (!claim.ok) {
      refuse(claim.reason);
      return;
    }
    accept(claim.call);
  };

  const deliver = (data: RawData, isBinary: boolean): void => {
    if (closeRequested || handler === null) return;
    if (isBinary) {
      logger.warn(
        { ...callFields(), outcome: 'dropped', reason: 'binary-frame' },
        'relay frame dropped',
      );
      return;
    }
    const frame = textOf(data);
    const message = messages.parseInbound(frame);
    if (message.type === 'setup') {
      logger.warn(
        { ...callFields(), outcome: 'dropped', reason: 'repeated-setup' },
        'relay frame dropped',
      );
      return;
    }
    // One line per message, in arrival order, before the handler acts on it; the logger adds the
    // time in milliseconds. It holds the type and the frame's field names; for an `info` event, its
    // own name when it is 1 to 32 ASCII letters (the logger writes a 32-letter name as [redacted])
    // and, for a speaking event, `on`, `off` or `other`; for a prompt, whether it was final and
    // where in the caller's turn it stands, in fixed words. It holds no other value of the frame.
    logger.info(
      { ...callFields(), event: 'relayMessage', ...traceViewOf(frame, message) },
      'relay message received',
    );
    try {
      handler.onMessage(message);
    } catch (error) {
      logger.error(
        { ...callFields(), ...logViewOf(message), errorType: errorTypeOf(error) },
        'relay handler failed',
      );
      fail();
    }
  };

  const connection: RelayConnection = {
    shutdown(): void {
      if (phase === 'awaiting-setup') {
        phase = 'done';
        forget();
        logger.info({ outcome: 'closed', reason: 'server-closing' }, 'relay socket closed');
        closeSocket(RELAY_CLOSE_CODES.goingAway, RELAY_CLOSE_REASONS.goingAway);
        return;
      }
      if (phase === 'connected') {
        closeSocket(RELAY_CLOSE_CODES.goingAway, RELAY_CLOSE_REASONS.goingAway);
        endCall();
      }
    },
  };

  registry.add(connection);
  setupTimer = scheduler.schedule(SETUP_TIMEOUT_MS, () => {
    setupTimer = null;
    refuse('setup-timeout');
  });

  socket.on('message', (data, isBinary) => {
    if (phase === 'awaiting-setup') readSetup(data, isBinary);
    else if (phase === 'connected') deliver(data, isBinary);
  });

  socket.on('close', () => {
    if (phase === 'awaiting-setup') {
      phase = 'done';
      forget();
      logger.info({ outcome: 'closed', reason: 'no-setup' }, 'relay socket closed');
      return;
    }
    closeRequested = true;
    endCall();
  });

  return connection;
}
