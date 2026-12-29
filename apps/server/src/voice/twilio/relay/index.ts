import type { FastifyReply, onRequestHookHandler } from 'fastify';

import { readSignatureHeader } from '../http/signed-request.js';
import {
  VOICE_RELAY_PATH,
  type HandshakeSignatureCheck,
  type RegisterRelaySocket,
} from '../types.js';
import { openRelayConnection, type RelayConnection } from './connection.js';

export {
  RELAY_CLOSE_CODES,
  RELAY_CLOSE_REASONS,
  SETUP_TIMEOUT_MS,
  type RelayRefusal,
} from './connection.js';

/**
 * The largest relay frame accepted, in bytes. Every documented inbound message is a small JSON
 * object; a longer frame closes the socket (close code 1009) and ends its call. The relay sets no
 * limit of its own: the app's WebSocket registration sets one limit for every socket route, and the
 * relay refuses to register when that limit is not this one.
 */
export const RELAY_MAX_PAYLOAD_BYTES = 64 * 1024;

/** The media type of a refused handshake's reply, which has an empty body. */
const PLAIN_CONTENT_TYPE = 'text/plain; charset=utf-8';

/**
 * Registers the relay WebSocket at `/voice/relay` in a child scope of `fastify`.
 *
 * - It uses the app's one WebSocket registration (`fastify.socketRoutes`, made on the root
 *   instance before any plugin) and registers no socket plugin of its own. Without that
 *   registration, or under a frame limit other than RELAY_MAX_PAYLOAD_BYTES, it throws and
 *   registers nothing.
 * - Before the upgrade is accepted, a hook reads the signature header and validates it against the
 *   public relay URL as the TwiML names it; the validator accepts a port variant of that URL too. A
 *   missing, repeated or invalid signature, or a validator that is not configured, gets a 403 with
 *   an empty body and no socket. The label of the form is logged the first time a signature matches
 *   it, and is the same for a port variant.
 * - A request without an upgrade is not served (404).
 * - Each accepted socket is handed to `openRelayConnection`, which requires `setup` first, claims
 *   the call, connects it once and tears it down once.
 * - A socket error writes one `relay socket error` line with the error's fixed type; the app's
 *   registration then terminates the socket.
 * - When the app closes, its registration runs the socket routes' shutdowns in the order they were
 *   added, then closes any socket still open with its generic going-away close. The register's
 *   shutdown runs first, because the register plugin comes before voice in the plugin list; the
 *   relay's runs next, before that generic close. So every open relay socket is still closed with
 *   the relay's own going-away code and reason, and each connected call is torn down once.
 *
 * There is no option, setting or mode that skips the signature check, and the signed URL never
 * comes from the request.
 */
export const registerRelaySocket: RegisterRelaySocket = async (fastify, deps) => {
  const sockets = fastify.socketRoutes;
  if (sockets === undefined) {
    throw new Error(
      'The relay socket needs the app WebSocket registration on the root instance, before any plugin.',
    );
  }
  if (sockets.maxPayloadBytes !== RELAY_MAX_PAYLOAD_BYTES) {
    throw new Error('The app WebSocket frame limit is not the relay frame limit.');
  }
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

  // Runs when the app closes: after the shutdowns added before it (the register's, whose plugin
  // comes first) and before the app's generic close of any socket still open.
  sockets.onShutdown(() => {
    for (const connection of [...connections]) connection.shutdown();
  });

  await fastify.register((scope, _options, done) => {
    scope.get(
      VOICE_RELAY_PATH,
      {
        websocket: true,
        onRequest: checkHandshake,
        config: {
          onSocketError: ({ errorType }) => {
            logger.warn({ outcome: 'failed', errorType }, 'relay socket error');
          },
        },
      },
      (socket) => {
        openRelayConnection(socket, deps, connections);
      },
    );
    done();
  });
};
