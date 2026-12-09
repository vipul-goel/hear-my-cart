import type { AppPlugin } from '../plugins.js';
import { registerServicesOf } from '../register/index.js';
import { registerTestSeam } from './inject/index.js';
import type { DevRouteOptions } from './types.js';

/**
 * The development plugin: test seams over the register's services, in their own encapsulated
 * scope. The plugin list never registers it in production, and it refuses to run there.
 */
export const devPlugin: AppPlugin = async (fastify, context) => {
  if (context.config.mode === 'production') {
    throw new Error('The development plugin is never registered in production.');
  }
  const options: DevRouteOptions = { ...context, services: registerServicesOf(fastify) };
  await fastify.register(registerTestSeam, options);
};
