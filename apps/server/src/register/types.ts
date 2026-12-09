import type { FastifyPluginAsync } from 'fastify';

import type { PluginContext } from '../plugins.js';
import type { RegisterServices, SessionStore } from '../services/index.js';

/** What the register's route plugins receive: the plugin context and the services they serve. */
export type RegisterRouteOptions = PluginContext & {
  readonly services: RegisterServices;
  readonly sessions: SessionStore;
};

/** A register route plugin. Each is registered in its own encapsulated scope. */
export type RegisterRoutePlugin = FastifyPluginAsync<RegisterRouteOptions>;
