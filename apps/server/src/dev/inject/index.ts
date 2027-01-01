import type { Basket, Draft, LaneLabel, Line, LineId } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, type Result } from '@hear-my-cart/domain/kernel';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';

import { NOT_FOUND_BODY } from '../../http/index.js';
import type {
  EventBus,
  FaultSwitch,
  RegisterServices,
  RequestService,
  RequestServiceRefusal,
} from '../../services/index.js';
import type { DevRoutePlugin } from '../types.js';
import {
  CommitFaultBodySchema,
  CreateRequestBodySchema,
  LaneParamsSchema,
  ReceiptFaultBodySchema,
  type CreateRequestBody,
} from './bodies.js';
import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_FAULTS_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
} from './routes.js';
import { comesFromThisComputer } from './source.js';

export {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_FAULTS_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
  TEST_SEAM_ROUTES,
  testSeamUrl,
} from './routes.js';
export type { TestSeamPath, TestSeamRoute } from './routes.js';

/** The largest body a seam route reads, in bytes. Every body the seam takes is far smaller. */
export const TEST_SEAM_BODY_LIMIT = 4 * 1024;

/** The body of a request the seam cannot read. It echoes nothing of the request. */
const BAD_REQUEST_BODY = Object.freeze({ error: 'Bad Request' });
/** The body of a refusal by the seam's own check. It does not say which part of it failed. */
const FORBIDDEN_BODY = Object.freeze({ error: 'Forbidden' });

function badRequest(reply: FastifyReply): FastifyReply {
  return reply.code(400).send(BAD_REQUEST_BODY);
}

/** A lane that is not open gets the reply of a path no route takes. */
function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send(NOT_FOUND_BODY);
}

/** A request that does not come from this computer, whatever lane it names. */
function forbidden(reply: FastifyReply): FastifyReply {
  return reply.code(403).header('cache-control', 'no-store').send(FORBIDDEN_BODY);
}

/** The request service's refusal, and nothing of the request. */
function refused(reply: FastifyReply, refusal: RequestServiceRefusal): FastifyReply {
  return reply.code(409).send({ error: refusal });
}

/** The lane a request's path names, or null for a label no lane can have. */
function laneOf(request: FastifyRequest): LaneLabel | null {
  const parsed = LaneParamsSchema.safeParse(request.params);
  return parsed.success ? parsed.data.lane : null;
}

/** The ID of an item's active line: its line with a quantity above zero. */
function activeLineId(lines: readonly Line[], sku: string): LineId | null {
  return lines.find((line) => line.sku === sku && line.quantity > 0)?.lineId ?? null;
}

/**
 * Drafts what the body asks for on the lane's current basket: an addition of an item of the store, a
 * topic alone, or a change, a review or a topic of the line the body names.
 */
function draftFor(
  requests: RequestService,
  basket: Basket,
  scope: BasketScope,
  body: CreateRequestBody,
): Result<Draft, RequestServiceRefusal> {
  if ('lineId' in body) return requests.draft(scope, body.lineId, body.proposal);
  if (!('sku' in body)) return requests.draftTopic(scope, body.proposal);
  const { sku, proposal } = body;
  if (proposal.kind === 'addItem') {
    const { kind, quantity } = proposal;
    return requests.draftItem(scope, { kind, sku, variant: STANDARD_VARIANT, quantity });
  }
  const lineId = activeLineId(basket.lines, sku);
  return lineId === null ? err('lineNotFound') : requests.draft(scope, lineId, proposal);
}

/**
 * `POST /api/dev/lanes/:lane/requests`: drafts the request on the lane's current basket and
 * submits that draft at once, standing in for the shopper's confirmed keypress. The request is
 * QUEUED and its card goes to the lane's register, as for a request a shopper confirmed. A draft
 * the basket already had is replaced, as the request service replaces it for any new draft. A
 * refusal of the draft or the submit is answered 409 with the request service's reason, and
 * leaves no draft behind. Every kind of request can be created so (`CreateRequestBodySchema`).
 */
function addRequestRoute(fastify: FastifyInstance, services: RegisterServices): void {
  const { store, requests } = services;
  fastify.post(TEST_SEAM_REQUESTS_PATH, { bodyLimit: TEST_SEAM_BODY_LIMIT }, (request, reply) => {
    const lane = laneOf(request);
    const body = CreateRequestBodySchema.safeParse(request.body);
    if (lane === null || !body.success) return badRequest(reply);
    const current = store.current(lane);
    if (current === null) return notFound(reply);

    const { basket } = current;
    const scope: BasketScope = { basketId: basket.id, generation: basket.generation };
    const drafted = draftFor(requests, basket, scope, body.data);
    if (!drafted.ok) return refused(reply, drafted.error);
    const { draftId } = drafted.value;
    const submitted = requests.submit(scope, draftId);
    if (!submitted.ok) {
      requests.discardDraft(scope, draftId, 'cancelled');
      return refused(reply, submitted.error);
    }
    const { requestId, generation, version, status } = submitted.value;
    return reply.code(201).send({ requestId, generation, requestVersion: version, status });
  });
}

/**
 * Clears a lane's faults when the lane closes, so that a later lane that draws the same label
 * starts with none. The first fault set for a lane subscribes to the lane on the bus, once; the
 * bus forgets that subscription when it delivers the lane's `laneClosed`. The listener touches
 * nothing but the fault switch.
 */
function createCloseWatch(bus: EventBus, faults: FaultSwitch): (lane: LaneLabel) => void {
  const watched = new Set<LaneLabel>();
  return (lane) => {
    if (watched.has(lane)) return;
    watched.add(lane);
    bus.subscribeLane(lane, (message) => {
      if (message.kind !== 'laneClosed') return;
      watched.delete(lane);
      faults.clear(lane);
    });
  };
}

/**
 * `PUT /api/dev/lanes/:lane/faults/commit` and `/faults/receipt` set one of an open lane's faults
 * from the body; `DELETE /api/dev/lanes/:lane/faults` sets both back to none. Each answers 204.
 */
function addFaultRoutes(
  fastify: FastifyInstance,
  services: RegisterServices,
  faults: FaultSwitch,
): void {
  const { store } = services;
  const watchClose = createCloseWatch(services.bus, faults);

  function setFault<F>(schema: ZodType<F>, set: (lane: LaneLabel, fault: F) => void) {
    return (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
      const lane = laneOf(request);
      const body = schema.safeParse(request.body);
      if (lane === null || !body.success) return badRequest(reply);
      if (!store.hasLane(lane)) return notFound(reply);
      try {
        set(lane, body.data);
      } catch (error: unknown) {
        // The schema takes only the delays the switch takes; should the two ever differ, the
        // switch's refusal is still the client's mistake.
        if (error instanceof RangeError) return badRequest(reply);
        throw error;
      }
      watchClose(lane);
      return reply.code(204).send();
    };
  }

  fastify.put(
    TEST_SEAM_COMMIT_FAULT_PATH,
    { bodyLimit: TEST_SEAM_BODY_LIMIT },
    setFault(CommitFaultBodySchema, (lane, fault) => {
      faults.setCommitFault(lane, fault);
    }),
  );
  fastify.put(
    TEST_SEAM_RECEIPT_FAULT_PATH,
    { bodyLimit: TEST_SEAM_BODY_LIMIT },
    setFault(ReceiptFaultBodySchema, (lane, fault) => {
      faults.setReceiptFault(lane, fault);
    }),
  );
  fastify.delete(TEST_SEAM_FAULTS_PATH, (request, reply) => {
    const lane = laneOf(request);
    if (lane === null) return badRequest(reply);
    if (!store.hasLane(lane)) return notFound(reply);
    faults.clear(lane);
    return reply.code(204).send();
  });
}

/**
 * The test seam: development routes over the register's services, with which browser and
 * integration tests, and a developer by hand, create a confirmed request on a lane and set the
 * lane's commit and receipt faults (docs/TEST_PLAN.md, section 3).
 *
 * - Every route is for programs on this computer. A request from another one, or one that a proxy
 *   or tunnel passed on, is 403 before anything of it is read (./source.ts).
 * - Every route names an open lane by its label. A lane that is not open is 404, like a path no
 *   route takes; a label no lane can have, or a body the route does not take, is 400; a body over
 *   TEST_SEAM_BODY_LIMIT is 413. No reply echoes the request.
 * - The routes reach the register only through the services they are given: the store to find
 *   the lane, the request service to draft and submit, and the fault switch, which the cashier
 *   adapter reads when a register write or a render receipt starts.
 * - A fault set here ends when its lane closes.
 * - Nothing here writes a log line: a request leaves only the app's request line, which names the
 *   route pattern and never the lane.
 *
 * It is never registered in production (EC-SEC-16), and it refuses to run there, or without the
 * fault switch, which exists only outside production.
 */
export const registerTestSeam: DevRoutePlugin = (fastify, options) => {
  if (options.config.mode === 'production') {
    return Promise.reject(new Error('The test seam is never registered in production.'));
  }
  const { services } = options;
  const { faults } = services;
  if (faults === null) {
    return Promise.reject(new Error('The test seam needs the fault switch, and there is none.'));
  }
  // The dev plugin gives the seam a scope of its own, so this reaches the seam's routes alone.
  fastify.addHook('onRequest', (request, reply, done) => {
    if (comesFromThisComputer(request.raw)) done();
    else void forbidden(reply);
  });
  addRequestRoute(fastify, services);
  addFaultRoutes(fastify, services, faults);
  return Promise.resolve();
};
