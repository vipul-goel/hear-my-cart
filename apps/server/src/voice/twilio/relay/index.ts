import websocket from '@fastify/websocket';
import type { FastifyReply, onRequestHookHandler } from 'fastify';
import WebSocket from 'ws';

import { readSignatureHeader } from '../http/signed-request.js';
import {
  VOICE_RELAY_PATH,
  type HandshakeSignatureCheck,
  type RegisterRelaySocket,
} from '../types.js';
import {
  RELAY_CLOSE_CODES,
  RELAY_CLOSE_REASONS,
  openRelayConnection,
  type RelayConnection,
} from './connection.js';

export {
  RELAY_CLOSE_CODES,
  RELAY_CLOSE_REASONS,
  SETUP_TIMEOUT_MS,
  type RelayRefusal,
} from './connection.js';

/**
 * The largest relay frame accepted, in bytes. Every documented inbound message is a small JSON
 * object; a longer frame closes the socket (close code 1009) and ends its call.
 */
export const RELAY_MAX_PAYLOAD_BYTES = 64 * 1024;

/** The media type of a refused handshake's reply, which has an empty body. */
const PLAIN_CONTENT_TYPE = 'text/plain; charset=utf-8';

/** The code of a socket error from the socket library, when it is one of its fixed names. */
function socketErrorType(error: unknown): string {
  const code: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && /^WS_ERR_[A-Z_]{1,60}$/.test(code) ? code : 'unknown';
}

/**
 * Registers the relay WebSocket at `/voice/relay` in a child scope of `fastify`.
 *
 * - The socket plugin is registered inside that scope only, with a small frame limit.
 * - Before the upgrade is accepted, a hook reads the signature header and validates it against the
 *   validator's configured candidate forms of the public relay URL. A missing, repeated or
 *   invalid signature, or a validator that is not configured, gets a 403 with an empty body and no
 *   socket. The matched form's label is logged the first time it matches.
 * - A request without an upgrade is not served (404).
 * - Each accepted socket is handed to `openRelayConnection`, which requires `setup` first, claims
 *   the call, connects it once and tears it down once.
 * - When the app closes, every open socket is closed and each connected call is torn down once.
 *
 * There is no option, setting or mode that skips the signature check, and the signed URL never
 * comes from the request.
 */
export const registerRelaySocket: RegisterRelaySocket = async (fastify, deps) => {
  const { logger, signatures } = deps;
  const connections = new Set<RelayConnection>();
  const loggedForms = new Set<string>();

  const refuseHandshake = (
    reply: FastifyReply,
    reason: Extract<HandshakeSignatureCheck, { ok: false }>['reason'],
  ): void => {
    logger.warn({ outcome: 'refused', reason }, 'relay handshake refused');
    void reply
      .code(403)
      .header('cache-control', 'no-store')
      .header('connection', 'close')
      .type(PLAIN_CONTENT_TYPE)
      .send('');
  };

  const checkHandshake: onRequestHookHandler = (request, reply, done) => {
    // A request without an upgrade reaches the route, which answers 404.
    if (!request.ws) {
      done();
      return;
    }
    const signature = readSignatureHeader(request);
    const check: HandshakeSignatureCheck =
      signature === null
        ? { ok: false, reason: 'invalid' }
        : signatures.validateHandshake({ signature });
    if (!check.ok) {
      // Replying without calling `done` ends the request here: the upgrade never happens.
      refuseHandshake(reply, check.reason);
      return;
    }
    if (!loggedForms.has(check.form)) {
      loggedForms.add(check.form);
      logger.info({ outcome: 'matched', form: check.form }, 'relay handshake signature form');
    }
    done();
  };

  await fastify.register(async (scope) => {
    await scope.register(websocket, {
      options: { maxPayload: RELAY_MAX_PAYLOAD_BYTES },
      errorHandler: (error, socket) => {
        logger.warn({ outcome: 'failed', errorType: socketErrorType(error) }, 'relay socket error');
        socket.terminate();
      },
      preClose(done) {
        for (const connection of [...connections]) connection.shutdown();
        // A socket that never reached the route handler is closed too.
        for (const client of this.websocketServer.clients) {
          if (client.readyState === WebSocket.OPEN) {
            client.close(RELAY_CLOSE_CODES.goingAway, RELAY_CLOSE_REASONS.goingAway);
          }
        }
        this.websocketServer.close();
        done();
      },
    });

    scope.get(VOICE_RELAY_PATH, { websocket: true, onRequest: checkHandshake }, (socket) => {
      openRelayConnection(socket, deps, connections);
    });
  });
};
