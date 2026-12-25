import type { AppPlugin } from '../../plugins.js';
import { securityHeadersFor } from './headers.js';
import { handshakeRefusalWith } from './unrouted.js';

export { securityHeadersFor, type SecurityHeaders } from './headers.js';
export { clientErrorHandlerWith, responseClassWith } from './unrouted.js';

/** Marks a plugin that runs in the scope it is registered in instead of a new one. */
const SKIP_OVERRIDE = Symbol.for('skip-override');

const security: AppPlugin = (fastify, { config }) => {
  const headers = securityHeadersFor(config);
  fastify.addHook('onRequest', (_request, reply, done) => {
    reply.headers(headers);
    done();
  });
  fastify.websocketServer.on('wsClientError', handshakeRefusalWith(headers));
  return Promise.resolve();
};

/**
 * The security plugin: every answer that a route, the not-found handler or the error handler gives
 * carries the security headers (`securityHeadersFor`), and so does a WebSocket handshake that the
 * socket library refuses.
 *
 * It runs in the root scope and is the first of the plugin list, so its request hook reaches the
 * routes of the plugins after it and runs before the request hooks of the routes themselves: a
 * refusal by one of those, such as an origin or a signature check, carries the headers too. An
 * answer that is given before routing runs no hook; buildApp gives those the same headers. The
 * answer that accepts a WebSocket (101) has no content and carries none of them.
 */
export const securityPlugin: AppPlugin = Object.assign(security, { [SKIP_OVERRIDE]: true });
