import { Buffer } from 'node:buffer';

import { CallSidSchema, type CallSid } from '@hear-my-cart/contracts';
import type { RandomSource, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';
import WebSocket, { type RawData } from 'ws';

import type { AppLogger } from '../../logging/index.js';
import type { PlaybackTracker } from '../../voice/session/index.js';
import { logViewOf } from '../../voice/twilio/messages/index.js';
import { errorTypeOf } from '../../voice/twilio/relay/connection.js';
import type {
  AcceptedCall,
  CallEndSource,
  ClaimCallResult,
  AdmitCallResult,
  PendingCallStore,
  RelayCallHandler,
  RelayMessageCodec,
  RelaySocketPort,
} from '../../voice/twilio/types.js';
import { relayMessagesFor, type TypedInput } from './input.js';
import { createTypedCallPlayback } from './playback.js';
import { createTypedCallPort } from './port.js';
import {
  TYPED_CALL_CLOSES,
  frameOf,
  readTerminalMessage,
  type ServerMessage,
  type TypedCallClose,
} from './protocol.js';

/**
 * Connects a typed call to the application: builds its session over the port and the tracker, starts
 * it, and returns what receives the call's messages and its teardown.
 */
export type ConnectTypedCall = (
  call: AcceptedCall,
  port: RelaySocketPort,
  tracker: PlaybackTracker,
) => RelayCallHandler;

export interface TypedConnectionDeps {
  readonly logger: AppLogger;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  /** The store of the typed calls alone: no phone call is ever in it. */
  readonly calls: PendingCallStore;
  readonly messages: RelayMessageCodec;
  readonly connect: ConnectTypedCall;
}

/** One typed call's socket, from its handshake to its end. */
export interface TypedConnection {
  /**
   * Closes the socket because the server is stopping, and ends the call once. The close is
   * `goingAway`, or `ended` when the agent has just ended the call and that close is still due.
   * Idempotent.
   */
  shutdown(): void;
}

/** What a log line says ended a call: the close the server chose, or that the terminal hung up. */
type EndReason = TypedCallClose | 'hungUp';

const HEXADECIMAL = '0123456789abcdef';

/**
 * A call identifier of the platform's form, drawn as the call is dialled. The store and the session
 * know a call by one; no platform ever gave this one out.
 */
function drawCallSid(random: RandomSource): CallSid {
  let text = 'CA';
  for (let index = 0; index < 32; index += 1) {
    text += HEXADECIMAL.charAt(random.nextInt(HEXADECIMAL.length));
  }
  return CallSidSchema.parse(text);
}

type DialRefusal =
  | Extract<AdmitCallResult, { ok: false }>['reason']
  | Extract<ClaimCallResult, { ok: false }>['reason'];

/**
 * Admits a call and claims it in the same step, with no caller's number: it shares the limit on
 * code entries with every call whose number is withheld.
 */
function dial(
  calls: PendingCallStore,
  callSid: CallSid,
): { readonly ok: true; readonly call: AcceptedCall } | { ok: false; reason: DialRefusal } {
  const admitted = calls.admit(callSid);
  return admitted.ok ? calls.claim(callSid, admitted.relayToken) : admitted;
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
 * Takes over a socket whose handshake was taken, and runs one call on it. `registry` holds every
 * live connection; the connection removes itself when it is over.
 *
 * - The call is admitted and claimed at once. A store that is full closes the socket as `busy`.
 * - `connect` is called once. A throw of it, or of the session on a message, closes the socket as
 *   `failed` and ends the call.
 * - What was typed reaches the session as the platform's messages, in order. A report that a line
 *   was shown goes to the playback and never to the session. A binary frame, or a frame that is not
 *   exactly one message of the terminal, closes the socket as `unreadable` and ends the call.
 * - When the agent ends the call, the call ends on the scheduler's next turn, outside the `send`
 *   that brought the end, and the socket is closed as `ended`.
 * - Whatever ends the call, it ends in the store, and the store's end-of-call listener is the one
 *   place that tears it down: the handler's `onClosed` is called there, once.
 * - Once the server has begun to close the socket, nothing that arrives is handled.
 * - A log line names the call by its handle and says fixed words. Of what arrives it holds the
 *   type alone.
 */
export function openTypedConnection(
  socket: WebSocket,
  deps: TypedConnectionDeps,
  registry: Set<TypedConnection>,
): void {
  const { scheduler, random, calls, messages, connect } = deps;

  const closeSocket = (close: TypedCallClose): void => {
    const { code, reason } = TYPED_CALL_CLOSES[close];
    if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  };

  const callSid = drawCallSid(random);
  const dialled = dial(calls, callSid);
  if (!dialled.ok) {
    const { reason } = dialled;
    deps.logger.warn({ outcome: 'refused', reason }, 'typed call refused');
    closeSocket(reason === 'full' ? 'busy' : 'failed');
    return;
  }
  const { call } = dialled;
  const logger = deps.logger.child({ call: call.handle });

  let handler: RelayCallHandler | null = null;
  /** True while `connect` runs, so an end during it can be passed on once it returns. */
  let connecting = false;
  let endedWhileConnecting: CallEndSource | null = null;
  /** Why the server is closing the socket, from the moment it decided to; null until then. */
  let closing: TypedCallClose | null = null;
  let over = false;
  let endTimer: TimerHandle | null = null;

  const notifyClosed = (target: RelayCallHandler, source: CallEndSource): void => {
    try {
      target.onClosed(source);
    } catch (error) {
      logger.error({ errorType: errorTypeOf(error) }, 'typed call teardown failed');
    }
  };

  /** The single teardown of the call, run by the store's end-of-call listener. */
  const teardown = (source: CallEndSource): void => {
    if (over) return;
    over = true;
    endTimer?.cancel();
    endTimer = null;
    stopListening();
    registry.delete(connection);
    const reason: EndReason = closing ?? 'hungUp';
    closeSocket(closing ?? 'ended');
    logger.info({ outcome: 'ended', reason }, 'typed call ended');
    if (handler !== null) notifyClosed(handler, source);
    else if (connecting) endedWhileConnecting = source;
  };

  /** Ends the call in the store; its listener tears the connection down. */
  const endCall = (): void => {
    if (over) return;
    calls.end(callSid, 'socket');
    // The store tells its listeners of every call it ends; this covers one it no longer knew.
    teardown('socket');
  };

  /** Closes the socket with this reason, unless it is being closed already, and ends the call. */
  const endWith = (close: TypedCallClose): void => {
    closing ??= close;
    endCall();
  };

  const playback = createTypedCallPlayback();
  const port = createTypedCallPort({
    logger,
    messages,
    playback,
    isOpen: () => closing === null && !over && socket.readyState === WebSocket.OPEN,
    write: (message: ServerMessage) => {
      socket.send(frameOf(message), ignoreSendError);
    },
    ended: () => {
      if (closing !== null || over) return;
      closing = 'ended';
      endTimer = scheduler.schedule(0, () => {
        endTimer = null;
        endCall();
      });
    },
  });

  const deliver = (input: TypedInput, target: RelayCallHandler): void => {
    for (const message of relayMessagesFor(input, messages)) {
      // A key may have ended the call: the ones typed after it are dropped.
      if (closing !== null || over) return;
      logger.info({ event: 'typedMessage', ...logViewOf(message) }, 'typed call message received');
      target.onMessage(message);
    }
  };

  const receive = (data: RawData, isBinary: boolean): void => {
    if (closing !== null || over || handler === null) return;
    const message = isBinary ? null : readTerminalMessage(textOf(data));
    if (message === null) {
      logger.warn({ outcome: 'closed', reason: 'unreadable' }, 'typed call frame unreadable');
      endWith('unreadable');
      return;
    }
    try {
      if (message.type === 'shown') {
        const outcome = playback.shown(message.line) ? 'finished' : 'ignored';
        logger.info({ event: 'lineShown', outcome }, 'typed call line shown');
      } else {
        deliver(message, handler);
      }
    } catch (error) {
      logger.error({ errorType: errorTypeOf(error) }, 'typed call session failed');
      endWith('failed');
    }
  };

  const connection: TypedConnection = {
    shutdown(): void {
      endWith('goingAway');
    },
  };

  registry.add(connection);
  const stopListening = calls.onEnded((ended) => {
    if (ended.callSid === callSid) teardown(ended.source);
  });
  socket.on('message', receive);
  socket.on('close', endCall);
  logger.info({ outcome: 'connected' }, 'typed call connected');

  let created: RelayCallHandler;
  connecting = true;
  try {
    created = connect(call, port, playback.tracker);
  } catch (error) {
    connecting = false;
    logger.error({ errorType: errorTypeOf(error) }, 'typed call connect failed');
    // There is no handler, so the teardown has nobody to tell.
    endWith('failed');
    return;
  }
  connecting = false;
  if (endedWhileConnecting !== null) {
    notifyClosed(created, endedWhileConnecting);
    return;
  }
  handler = created;
}
