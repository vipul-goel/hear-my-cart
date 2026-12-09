import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createFaultSwitch, createRegisterServices } from '../../services/index.js';
import type { RegisterServices } from '../../services/index.js';
import type { DevRouteOptions } from '../types.js';
import { TEST_SEAM_ROUTES, registerTestSeam } from './index.js';
import {
  closeApps,
  everyRoute,
  laneWithSample,
  localConfig,
  pluginContext,
  productionConfig,
  scopeOf,
  startApp,
} from './test-support.js';

afterEach(closeApps);

/** The seam's routes, written out: the paths the docs and the browser tests name. */
const SEAM_ROUTES = [
  { method: 'POST', path: '/api/dev/lanes/:lane/requests' },
  { method: 'PUT', path: '/api/dev/lanes/:lane/faults/commit' },
  { method: 'PUT', path: '/api/dev/lanes/:lane/faults/receipt' },
  { method: 'DELETE', path: '/api/dev/lanes/:lane/faults' },
] as const;

/** Register services as the app builds them outside production: with a fault switch. */
function localServices(): RegisterServices {
  const { config, logger, clock, scheduler, random } = pluginContext(localConfig());
  return createRegisterServices({
    config,
    logger,
    clock,
    scheduler,
    random,
    faults: createFaultSwitch(),
  });
}

describe('[T15] the test seam outside production', () => {
  it('[T15] a local app has every seam route (the control for the production checks)', async () => {
    const { app } = await startApp();

    expect(TEST_SEAM_ROUTES).toEqual(SEAM_ROUTES);
    for (const { method, path } of SEAM_ROUTES) {
      expect(app.fastify.hasRoute({ method, url: path }), `${method} ${path}`).toBe(true);
    }
  });
});

describe('[T15] the test seam in production', () => {
  it('[T15] has no route in a production app: each is absent, and answers 404 with no lane data', async () => {
    const world = await startApp(productionConfig());
    const { app, services } = world;

    expect(app.plugins).not.toContain('dev');
    expect(services.faults).toBeNull();
    for (const { method, path } of SEAM_ROUTES) {
      expect(app.fastify.hasRoute({ method, url: path }), `${method} ${path}`).toBe(false);
    }

    // An open lane with the sample loaded: the routes still do not exist for it.
    const lane = await laneWithSample(world, 'Lane A');
    const from = lane.messages.length;
    for (const label of [lane.label, 'Lane Nowhere']) {
      for (const response of await everyRoute(world, label)) {
        expect(response.statusCode).toBe(404);
        expect(response.body).toBe('{"error":"Not Found"}');
      }
    }
    expect(services.requests.openRequest(scopeOf(world, lane.label))).toBeNull();
    expect(services.requests.openCards(lane.label)).toEqual([]);
    expect(lane.messages.slice(from)).toEqual([]);
  });

  it('[T15] refuses to run when called with a production context, and adds no route', async () => {
    const fastify = Fastify();
    const options: DevRouteOptions = {
      ...pluginContext(productionConfig()),
      services: localServices(),
    };

    await expect(registerTestSeam(fastify, options)).rejects.toThrow(
      'never registered in production',
    );
    for (const { method, path } of SEAM_ROUTES) {
      expect(fastify.hasRoute({ method, url: path })).toBe(false);
    }
    await fastify.close();
  });

  it('[T15] refuses to run without a fault switch, and adds no route', async () => {
    const fastify = Fastify();
    const options: DevRouteOptions = {
      ...pluginContext(localConfig()),
      services: { ...localServices(), faults: null },
    };

    await expect(registerTestSeam(fastify, options)).rejects.toThrow('fault switch');
    for (const { method, path } of SEAM_ROUTES) {
      expect(fastify.hasRoute({ method, url: path })).toBe(false);
    }
    await fastify.close();
  });
});
