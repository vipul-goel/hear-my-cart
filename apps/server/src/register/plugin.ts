import type { FastifyInstance } from 'fastify';

import { createSessionStore } from '../http/session/index.js';
import type { AppPlugin } from '../plugins.js';
import {
  createFaultSwitch,
  createRegisterServices,
  type RegisterServices,
} from '../services/index.js';
import { registerLaneRoutes } from './http/index.js';
import type { RegisterRouteOptions } from './types.js';
import { registerEventSocket } from './ws/index.js';

/** The name under which the register plugin shares its services with the plugins after it. */
export const REGISTER_SERVICES = 'registerServices';

/** Marks a plugin that runs in the scope it is registered in instead of a new one. */
const SKIP_OVERRIDE = Symbol.for('skip-override');

const register: AppPlugin = async (fastify, context) => {
  const { config, logger, clock, scheduler, random } = context;
  const shared = { config, logger, clock, scheduler, random };
  const services = createRegisterServices({
    ...shared,
    faults: config.mode === 'production' ? null : createFaultSwitch(),
  });
  const sessions = createSessionStore({
    ...shared,
    bus: services.bus,
    closeLane: services.closeLane,
  });
  fastify.decorate(REGISTER_SERVICES, services);

  const options: RegisterRouteOptions = { ...context, services, sessions };
  await fastify.register(registerLaneRoutes, options);
  await fastify.register(registerEventSocket, options);
};

/**
 * The register plugin: builds the register's services and the cashier session store for the app,
 * and registers the lane endpoint and the register socket, each in its own encapsulated scope.
 *
 * The plugin itself runs in the root scope, so the services it decorates there reach the plugins
 * registered after it (`registerServicesOf`). It adds nothing else to the root: no hook, no route
 * and no other decorator. A fault switch exists only outside production.
 */
export const registerPlugin: AppPlugin = Object.assign(register, { [SKIP_OVERRIDE]: true });

/**
 * The register services of the app an instance belongs to.
 * @throws Error when the register plugin was not registered before the caller's plugin.
 */
export function registerServicesOf(fastify: FastifyInstance): RegisterServices {
  if (!fastify.hasDecorator(REGISTER_SERVICES)) {
    throw new Error('The register plugin must be registered before this plugin.');
  }
  return fastify.getDecorator<RegisterServices>(REGISTER_SERVICES);
}
