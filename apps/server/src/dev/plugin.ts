import type { AppPlugin } from '../plugins.js';
import { registerServicesOf } from '../register/index.js';
import { registerTestSeam } from './inject/index.js';
import { registerTypedCalls } from './typed-call/index.js';
import type { DevRouteOptions } from './types.js';

/**
 * The development plugin: test seams over the register's services, and the socket on which a person
 * at a terminal calls the running server, each in its own encapsulated scope. The plugin list never
 * registers it in production, and it refuses to run there, as each of its routes does. Nothing else
 * registers them.
 */
export const devPlugin: AppPlugin = async (fastify, context) => {
  if (context.config.mode === 'production') {
    throw new Error('The development plugin is never registered in production.');
  }
  const options: DevRouteOptions = { ...context, services: registerServicesOf(fastify) };
  await fastify.register(registerTestSeam, options);
  await fastify.register(registerTypedCalls, options);
};
