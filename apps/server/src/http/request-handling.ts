import { STATUS_CODES } from 'node:http';

import type { Clock } from '@hear-my-cart/domain/kernel';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { UNMATCHED_ROUTE } from '../logging/index.js';

/** The body of every not-found reply. It never echoes the request. */
export const NOT_FOUND_BODY = Object.freeze({ error: 'Not Found' });

const JSON_TYPE = 'application/json; charset=utf-8';

/**
 * The route label of a request log line: the matched route pattern, or UNMATCHED_ROUTE. The
 * requested path is client input and is never logged.
 */
export function routeLabel(request: FastifyRequest): string {
  const pattern = request.routeOptions.url;
  return typeof pattern === 'string' ? pattern : UNMATCHED_ROUTE;
}

/** The status a thrown value asks for: its `statusCode` when that is 400 to 599, else 500. */
export function errorStatus(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 500;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
    ? statusCode
    : 500;
}

function statusBody(status: number): { error: string } {
  return { error: STATUS_CODES[status] ?? 'Error' };
}

function logRequestLine(
  request: FastifyRequest,
  route: string,
  statusCode: number,
  durationMs: number,
): void {
  request.log.info({ method: request.method, route, statusCode, durationMs }, 'request completed');
}

function elapsed(clock: Clock, start: number | undefined): number {
  return start === undefined ? 0 : Math.max(0, Math.round(clock.now() - start));
}

/**
 * Installs the request handling every route shares. It must be installed on the root instance
 * before any plugin is registered: plugins are encapsulated siblings, so a hook, not-found handler
 * or error handler added inside one plugin reaches neither the other plugins nor the root
 * not-found handler. Anything every route must share (cookie sessions, security headers, the
 * content security policy) belongs here or beside it on the root instance.
 *
 * - One log line per finished request with the method, the route pattern (or UNMATCHED_ROUTE),
 *   the status code and a whole-millisecond duration from the injected clock, and nothing else:
 *   no path, query, headers, host or remote address.
 * - A plain not-found reply that echoes nothing of the request.
 * - An error reply with only the status text, for any thrown value including null and
 *   primitives; server errors are logged through the redacting logger.
 *
 * The framework's own request logging must be turned off: pass
 * `logController: new LogController({ disableRequestLogging: true })` to Fastify, and pass
 * `createFrameworkErrorHandler(clock)` as its `frameworkErrors` option.
 */
export function installRequestHandling(fastify: FastifyInstance, clock: Clock): void {
  const startedAt = new WeakMap<FastifyRequest, number>();

  fastify.addHook('onRequest', (request, _reply, done) => {
    startedAt.set(request, clock.now());
    done();
  });

  fastify.addHook('onResponse', (request, reply, done) => {
    logRequestLine(
      request,
      routeLabel(request),
      reply.statusCode,
      elapsed(clock, startedAt.get(request)),
    );
    done();
  });

  fastify.setNotFoundHandler((_request, reply) =>
    reply.code(404).type(JSON_TYPE).send(NOT_FOUND_BODY),
  );

  fastify.setErrorHandler((error: unknown, request, reply) => {
    const status = errorStatus(error);
    if (status >= 500) request.log.error({ err: error }, 'request failed');
    else request.log.info({ err: error }, 'request refused');
    return reply.code(status).type(JSON_TYPE).send(statusBody(status));
  });
}

/**
 * The handler for errors the framework raises before routing, such as a malformed URL. It replies
 * with the status text only and writes one request line with UNMATCHED_ROUTE, so neither the reply
 * nor the log echoes the URL.
 */
export function createFrameworkErrorHandler(
  clock: Clock,
): (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => void {
  return (error, request, reply) => {
    const start = clock.now();
    const status = errorStatus(error);
    void reply.code(status).type(JSON_TYPE).send(statusBody(status));
    logRequestLine(request, UNMATCHED_ROUTE, status, elapsed(clock, start));
  };
}
