import type { FastifyInstance } from 'fastify';

/** The liveness route. */
export const HEALTH_PATH = '/healthz';

/**
 * `GET /healthz`: liveness only. The body is always exactly `{"ok":true}`, whatever the
 * configuration, and is never cached. It exposes no session identifier, secret, version, time or
 * configuration value.
 */
export function registerHealthRoute(fastify: FastifyInstance): void {
  fastify.get(HEALTH_PATH, (_request, reply) =>
    reply.header('cache-control', 'no-store').send({ ok: true }),
  );
}
