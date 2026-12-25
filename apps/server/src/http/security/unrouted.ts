/*
 * The answers that are given without a route, and so without a hook that could add the security
 * headers. There are three kinds:
 *
 * - The HTTP server answers by itself: a request without a Host header (400), an expectation it
 *   does not know (417). The framework answers a request that arrives while the app closes (503).
 *   All of them go through a response object, so the server is given one that starts with the
 *   headers (`responseClassWith`).
 * - The bytes that arrived are no HTTP request, so there is no response object and the answer is
 *   written to the connection (`clientErrorHandlerWith`).
 * - The WebSocket library refuses a handshake that a socket route let through, such as one without
 *   a key, and also writes to the connection (`handshakeRefusalWith`).
 */
import { ServerResponse, STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import type { SecurityHeaders } from './headers.js';

/** The status of each error of the HTTP parser and its timers that is not a plain bad request. */
const CLIENT_ERROR_STATUS: ReadonlyMap<string, number> = new Map([
  ['ERR_HTTP_REQUEST_TIMEOUT', 408],
  ['HPE_CHUNK_EXTENSIONS_OVERFLOW', 413],
  ['HPE_HEADER_OVERFLOW', 431],
]);

/** A whole answer as text, with the status text as its only content, for a connection that ends. */
function answerText(status: number, headers: SecurityHeaders): string {
  const reason = STATUS_CODES[status] ?? 'Error';
  const body = JSON.stringify({ error: reason });
  const all: SecurityHeaders = {
    connection: 'close',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...headers,
  };
  const lines = Object.entries(all).map(([name, value]) => `${name}: ${value}`);
  return [`HTTP/1.1 ${status} ${reason}`, ...lines, '', body].join('\r\n');
}

/** The HTTP server's response class, with every response starting with `headers`. */
export function responseClassWith(headers: SecurityHeaders): typeof ServerResponse {
  return class<Request extends IncomingMessage = IncomingMessage> extends ServerResponse<Request> {
    // The HTTP server passes its own options after the request; they go on as they came.
    constructor(...args: ConstructorParameters<typeof ServerResponse<Request>>) {
      super(...args);
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    }
  };
}

/**
 * Answers bytes that are no HTTP request, and closes the connection. Nothing of them is echoed and
 * nothing is logged. A connection that is already gone gets no answer.
 */
export function clientErrorHandlerWith(
  headers: SecurityHeaders,
): (error: Error & { readonly code?: string }, socket: Socket) => void {
  return (error, socket) => {
    if (error.code === 'ECONNRESET' || socket.destroyed) return;
    const status = CLIENT_ERROR_STATUS.get(error.code ?? '') ?? 400;
    if (socket.writable) socket.write(answerText(status, headers));
    socket.destroy(error);
  };
}

/** Answers a WebSocket handshake that the socket library refuses, and closes the connection. */
export function handshakeRefusalWith(
  headers: SecurityHeaders,
): (error: Error, socket: Duplex) => void {
  const answer = answerText(400, { 'sec-websocket-version': '13', ...headers });
  return (_error, socket) => {
    socket.once('finish', () => {
      socket.destroy();
    });
    socket.end(answer);
  };
}
