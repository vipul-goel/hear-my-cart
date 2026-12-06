import type { AppPlugin } from '../plugins.js';
import { registerHealthRoute } from './health.js';
import { registerStaticFiles } from './static.js';

/**
 * The http plugin: `GET /healthz`, and the built web app when the app found one. Like every
 * plugin it is encapsulated, so a hook added here would reach only these routes; behaviour every
 * route must share is installed on the root instance before the plugin list (see
 * installRequestHandling).
 */
export const httpPlugin: AppPlugin = async (fastify, context) => {
  registerHealthRoute(fastify);
  if (context.webRoot !== null) await registerStaticFiles(fastify, context.webRoot);
};
