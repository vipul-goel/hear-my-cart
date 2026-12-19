import type { onRequestHookHandler } from 'fastify';

import type { DevRoutePlugin } from '../types.js';
import { createTypedCalls } from './calls.js';
import { handshakeRefusalOf } from './handshake.js';
import { TYPED_CALL_PATH } from './protocol.js';

/**
 * The typed call's socket, `/dev/caller`: a person at a terminal (dev/caller) dials the running
 * development server and gets the call a phone gets, over the same register, with the same
 * pairing, conversation, consent gate, requests, outcomes, solo demo and teardown. `protocol.ts`
 * has what the two sides say.
 *
 * - The handshake is checked before the upgrade (`handshake.ts` says what is refused, and what the
 *   check does not see). A refusal is a 403 with an empty body on a connection that is then closed:
 *   no socket is opened and no call is made. Its log line says a fixed reason word and no value of
 *   the request.
 * - A request without an upgrade is not served (404).
 * - Each accepted socket is one call (`connection.ts`). What the calls have in common is built when
 *   the first one connects (`calls.ts`).
 * - When the app closes, each open socket is closed with the going-away code and its call ends once.
 *   A call that its agent has just ended, with the close due on the next turn, is closed as ended.
 *
 * What differs from a phone call: no platform carries it, so nothing is signed and there is no
 * caller's number, and the terminal's report that it has shown a line takes the place of hearing
 * it (`playback.ts`). A phone call cannot use that report: its tracker is one the configuration
 * names, which fails closed or reads the platform's events, and nothing outside the development
 * folder builds this one.
 *
 * Only the development plugin registers it. It refuses to run in production, and without the app's
 * WebSocket registration.
 */
export const registerTypedCalls: DevRoutePlugin = (fastify, options) => {
  if (options.config.mode === 'production') {
    return Promise.reject(new Error('The typed call is never registered in production.'));
  }
  const sockets = fastify.socketRoutes;
  if (sockets === undefined) {
    return Promise.reject(new Error('The typed call needs the app WebSocket registration.'));
  }
  const { logger } = options;
  const typedCalls = createTypedCalls(options);

  const checkHandshake: onRequestHookHandler = (request, reply, done) => {
    // A request without an upgrade reaches the route, which answers 404.
    if (!request.ws) {
      done();
      return;
    }
    const reason = handshakeRefusalOf(request.raw);
    if (reason === null) {
      done();
      return;
    }
    // Replying without calling `done` ends the request here: the upgrade never happens.
    logger.warn({ outcome: 'refused', reason }, 'typed call handshake refused');
    void reply
      .code(403)
      .header('cache-control', 'no-store')
      .header('connection', 'close')
      .type('text/plain; charset=utf-8')
      .send('');
  };

  sockets.onShutdown(() => {
    typedCalls.shutdown();
  });

  fastify.get(
    TYPED_CALL_PATH,
    {
      websocket: true,
      onRequest: checkHandshake,
      config: {
        onSocketError: ({ errorType }) => {
          logger.warn({ outcome: 'failed', errorType }, 'typed call socket error');
        },
      },
    },
    (socket) => {
      typedCalls.open(socket);
    },
  );
  return Promise.resolve();
};
