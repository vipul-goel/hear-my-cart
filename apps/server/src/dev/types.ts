import type { FastifyPluginAsync } from 'fastify';

import type { PluginContext } from '../plugins.js';
import type { RegisterServices } from '../services/index.js';

/** What the development plugin's route plugins receive. */
export type DevRouteOptions = PluginContext & {
  readonly services: RegisterServices;
};

/** A development route plugin. Never registered in production. */
export type DevRoutePlugin = FastifyPluginAsync<DevRouteOptions>;
