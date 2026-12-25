import { REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import type { onRequestHookHandler } from 'fastify';

import { isAllowedOrigin } from '../../http/session/index.js';
import type { RegisterRoutePlugin } from '../types.js';
import { createRegisterSockets } from './sockets.js';

export {
  ACTION_FAILED_LINE,
  REGISTER_SOCKET_CLOSES,
  SOCKET_FAILED_LINE,
  type RegisterSocketClose,
} from './sockets.js';
export { REMEMBERED_RESULTS_PER_SESSION } from './actions.js';
export {
  MAX_COMMANDS_PER_WINDOW,
  MAX_MESSAGES_PER_WINDOW,
  MAX_SOCKETS_PER_SESSION,
  MAX_UNSENT_BYTES,
  SOCKET_LIMIT_LINES,
  SOCKET_WINDOW_MS,
} from './limits.js';

/** The line written for a socket error; the app's registration then terminates the socket. */
export const SOCKET_ERROR_LINE = 'register socket error';

/** The reply to an upgrade from an origin the register does not serve: fixed text, never cached. */
const REFUSED_TEXT = 'Forbidden';
const PLAIN_TYPE = 'text/plain; charset=utf-8';

/**
 * `/register/events`: the register's WebSocket (docs/TRD.md sections 7.2 and 14). Registered by the
 * register plugin in its own scope.
 *
 * - It uses the app's one WebSocket registration (`fastify.socketRoutes`, made on the root instance
 *   before any plugin) and registers no socket plugin of its own: without that registration it
 *   throws and adds no route. Frames longer than the registration's limit close the socket with
 *   1009.
 * - Before the upgrade, the origin rule the lane endpoint uses (`isAllowedOrigin`) reads the
 *   `Origin` and `Host` headers and nothing else: an upgrade from any other origin gets a 403 with
 *   fixed text and no socket. A request without an upgrade is not served (404).
 * - After the upgrade, the session cookie alone says which lane the socket serves (./sockets.ts).
 * - A socket error writes one `register socket error` line with the error's fixed type; the app's
 *   registration then terminates the socket.
 * - When the app closes, the register's shutdown closes its own sockets with the going-away code
 *   and the register's own reason. The app runs the shutdowns in the order the socket routes added
 *   them, before its generic close of any socket still open.
 *
 * Registering draws nothing from the random source, starts no timer and writes no log line.
 */
export const registerEventSocket: RegisterRoutePlugin = (fastify, options) => {
  const socketRoutes = fastify.socketRoutes;
  if (socketRoutes === undefined) {
    return Promise.reject(
      new Error(
        'The register socket needs the app WebSocket registration on the root instance, before any plugin.',
      ),
    );
  }
  const { config, logger, clock, services, sessions } = options;
  const sockets = createRegisterSockets({ config, logger, clock, services, sessions });

  const checkOrigin: onRequestHookHandler = (request, reply, done) => {
    // A request without an upgrade reaches the route, which answers 404.
    if (!request.ws || isAllowedOrigin(config, request.headers.origin, request.headers.host)) {
      done();
      return;
    }
    // Replying without calling `done` ends the request here: the upgrade never happens.
    void reply
      .code(403)
      .header('cache-control', 'no-store')
      .header('connection', 'close')
      .type(PLAIN_TYPE)
      .send(REFUSED_TEXT);
  };

  // Runs when the app closes, in the order the socket routes added their shutdowns, before the
  // app's generic close of any socket still open.
  socketRoutes.onShutdown(() => {
    sockets.shutdown();
  });

  fastify.get(
    REGISTER_EVENTS_PATH,
    {
      websocket: true,
      onRequest: checkOrigin,
      config: {
        onSocketError: ({ errorType }) => {
          logger.warn({ outcome: 'failed', errorType }, SOCKET_ERROR_LINE);
        },
      },
    },
    (socket, request) => {
      sockets.accept(socket, request.headers.cookie);
    },
  );
  return Promise.resolve();
};
