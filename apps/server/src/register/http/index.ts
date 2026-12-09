/**
 * `POST /api/demo/lanes`: opens a lane and its private cashier session for one browser
 * (docs/TRD.md sections 7.1 and 14; docs/FEATURES.md section 8, sessions and lanes).
 *
 * In order, each step refusing what it does not accept:
 * 1. The origin rule shared with the register socket (`isAllowedOrigin`): otherwise 403, before the
 *    body is read.
 * 2. The body must be `{}` as JSON (`CreateLaneRequestSchema`), sent as `application/json` and no
 *    larger than LANE_REQUEST_BODY_LIMIT: otherwise 400, or 415 for another content type. A body
 *    over the limit is not read, and is refused with 400 like any other body that is not `{}`.
 * 3. Per-address rate limit: `rateLimit.lanesPerIpPerWindow` lanes in any span of
 *    `rateLimit.windowMs`, on the injected clock and scheduler; otherwise 429 (EC-PAIR-27). Only
 *    requests that passed steps 1 and 2 count.
 * 4. A random label that no open lane has; 503 when every label drawn was in use.
 * 5. The lane is opened, then its session; the reply is 201 with `CreateLaneResponse`, the session
 *    cookie and `Cache-Control: no-store`. If anything throws once the lane is being opened, the
 *    lane is closed again and the request fails with 500.
 *
 * The route is the only one this plugin adds: nothing lists lanes, and a label alone grants nothing.
 * Every reply body is fixed text or the new lane's label; none echoes the request. Nothing here logs:
 * the request line holds the method, route pattern, status and duration only, and the client
 * address and the session cookie never reach a log line.
 */
import { STATUS_CODES } from 'node:http';

import {
  CreateLaneRequestSchema,
  DEMO_LANES_PATH,
  type CreateLaneResponse,
} from '@hear-my-cart/contracts';
import type { FastifyReply } from 'fastify';

import { isAllowedOrigin } from '../../http/session/index.js';
import { createAttemptLimiter } from '../../services/pairing/attempt-limit.js';
import type { RegisterRoutePlugin } from '../types.js';
import { drawLaneLabel } from './labels.js';

/** The largest lane request body read, in bytes. The body is `{}`. */
export const LANE_REQUEST_BODY_LIMIT = 1024;

const JSON_TYPE = 'application/json; charset=utf-8';

/** Refuses a request with its status and the status text only. */
function refuse(reply: FastifyReply, status: number): FastifyReply {
  return reply
    .code(status)
    .type(JSON_TYPE)
    .send({ error: STATUS_CODES[status] ?? 'Error' });
}

/** True for the framework's refusal of a body over the body limit. */
function isBodyTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'FST_ERR_CTP_BODY_TOO_LARGE'
  );
}

/** True when a body read as text is `{}` as JSON: an empty object and nothing else. */
function isEmptyObjectJson(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return CreateLaneRequestSchema.safeParse(parsed).success;
}

/**
 * Registers the lane endpoint in the plugin's own scope. Building it draws nothing from the random
 * source, starts no timer and writes no log line.
 */
export const registerLaneRoutes: RegisterRoutePlugin = (fastify, options) => {
  const { config, clock, scheduler, random, services, sessions } = options;
  const lanesPerAddress = createAttemptLimiter<string>({
    clock,
    scheduler,
    limit: config.rateLimit.lanesPerIpPerWindow,
    windowMs: config.rateLimit.windowMs,
  });

  // This scope reads one kind of body, JSON as text, which the handler parses; any other content
  // type is refused by the framework with 415.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: LANE_REQUEST_BODY_LIMIT },
    (_request, body, done) => {
      done(null, body);
    },
  );
  // A body over the limit is a body that is not `{}`. Any other error is thrown on to the app's
  // error handler, which replies and logs as for every route.
  fastify.setErrorHandler((error: unknown, _request, reply) => {
    if (isBodyTooLarge(error)) return refuse(reply, 400);
    throw error;
  });

  fastify.route({
    method: 'POST',
    url: DEMO_LANES_PATH,
    bodyLimit: LANE_REQUEST_BODY_LIMIT,
    onRequest: (request, reply, done) => {
      if (isAllowedOrigin(config, request.headers.origin, request.headers.host)) {
        done();
        return;
      }
      void refuse(reply, 403);
    },
    handler: (request, reply) => {
      if (!isEmptyObjectJson(request.body)) return refuse(reply, 400);
      if (!lanesPerAddress.take(request.ip)) return refuse(reply, 429);
      const lane = drawLaneLabel(random, (label) => services.store.hasLane(label));
      if (lane === null) return refuse(reply, 503);
      try {
        services.openLane(lane);
        const { setCookie } = sessions.open(lane);
        const response: CreateLaneResponse = { lane };
        return reply
          .code(201)
          .header('set-cookie', setCookie)
          .header('cache-control', 'no-store')
          .type(JSON_TYPE)
          .send(response);
      } catch (error: unknown) {
        // The label was free when drawn, so whatever is open under it now is this request's own.
        const failures: unknown[] = [error];
        try {
          services.closeLane(lane);
        } catch (closeError: unknown) {
          failures.push(closeError);
        }
        throw new Error('A lane could not be opened; it was closed again.', {
          cause: failures.length === 1 ? error : new AggregateError(failures),
        });
      }
    },
  });
  return Promise.resolve();
};
