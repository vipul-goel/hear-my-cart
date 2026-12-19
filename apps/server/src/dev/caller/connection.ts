import { WebSocket, type ClientOptions } from 'ws';

import { LOCAL_HOST } from '../../config/index.js';
import { TYPED_CALL_PATH } from '../typed-call/protocol.js';

/*
 * The terminal's end of the typed call's socket. Dialling opens it, and closing it hangs up. It
 * always goes to this computer, and it sends the five headers a WebSocket handshake needs and no
 * other: the server refuses a handshake that carries anything else.
 */

/** How long the server may take to answer the handshake, in milliseconds. */
export const HANDSHAKE_TIMEOUT_MS = 5_000;
/** How long the server may take to answer the close, before the socket is dropped. */
export const CLOSE_TIMEOUT_MS = 1_000;

const HANG_UP_CODE = 1000;

/**
 * Why no connection was made: nothing listens on the port; the server there does not know the
 * typed call's path; it refused the handshake; or anything else.
 */
export type DialFailure = 'noServer' | 'noTypedCall' | 'refused' | 'failed';

/** An open typed call. */
export interface TypedCallConnection {
  /** Sends one text frame. Does nothing once the socket is closing. */
  send(frame: string): void;
  /** Hangs up. Resolves once the socket is closed, whoever closed it. Safe to call again. */
  close(): Promise<void>;
}

/** What the terminal is told. First `opened` or `failed`, once; the others only after `opened`. */
export interface DialEvents {
  readonly opened: (connection: TypedCallConnection) => void;
  readonly failed: (why: DialFailure) => void;
  /** One frame from the server; null for a frame that is not text. */
  readonly frame: (text: string | null) => void;
  /** The socket closed, with its close code. Once. */
  readonly closed: (code: number) => void;
}

/** Dials the server that listens on this port of this computer. */
export type Dial = (port: number, events: DialEvents) => void;

function failureOfStatus(status: number | undefined): DialFailure {
  if (status === 404) return 'noTypedCall';
  if (status === 403) return 'refused';
  return 'failed';
}

function failureOfError(error: Error): DialFailure {
  return 'code' in error && error.code === 'ECONNREFUSED' ? 'noServer' : 'failed';
}

/** The real connection, over the ws package. */
export function dialTypedCall(
  port: number,
  events: DialEvents,
  handshakeTimeoutMs: number = HANDSHAKE_TIMEOUT_MS,
): void {
  // `closeTimeout` is an option of the package that its type declarations do not list.
  const options: ClientOptions & { readonly closeTimeout: number } = {
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: handshakeTimeoutMs,
    closeTimeout: CLOSE_TIMEOUT_MS,
  };
  const socket = new WebSocket(`ws://${LOCAL_HOST}:${String(port)}${TYPED_CALL_PATH}`, options);

  let opened = false;
  let failed = false;
  const fail = (why: DialFailure): void => {
    if (opened || failed) return;
    failed = true;
    events.failed(why);
  };
  const gone = new Promise<void>((resolve) => {
    socket.once('close', () => {
      resolve();
    });
  });

  socket.once('open', () => {
    opened = true;
    events.opened({
      send(frame: string): void {
        if (socket.readyState === WebSocket.OPEN) socket.send(frame);
      },
      close(): Promise<void> {
        socket.close(HANG_UP_CODE);
        return gone;
      },
    });
  });
  socket.once('unexpected-response', (_request, response) => {
    fail(failureOfStatus(response.statusCode));
    socket.terminate();
  });
  // Every error is followed by the close, which tells the terminal.
  socket.on('error', (error) => {
    fail(failureOfError(error));
  });
  socket.on('message', (data, isBinary) => {
    // The default binary type gives every frame as one buffer.
    events.frame(!isBinary && Buffer.isBuffer(data) ? data.toString('utf8') : null);
  });
  socket.once('close', (code) => {
    if (opened) events.closed(code);
    else fail('failed');
  });
}
