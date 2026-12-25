import { afterEach, describe, expect, it } from 'vitest';

import { productionSource } from '../../../../tests/support/environments.js';
import { closeAllTestApps, createTestApp } from '../../../../tests/support/harness.js';

/* The times are read from the log (docs/TRD.md, section 16): no route of the server gives them. */

afterEach(closeAllTestApps);

describe('[F10] no metrics route in production', () => {
  it('[F10] a production app has no route for metrics, latency or statistics', async () => {
    const { app, config } = await createTestApp({ env: productionSource() });
    expect(config.mode).toBe('production');

    const routes = app.fastify.printRoutes({ commonPrefix: false });
    expect(routes, 'the list holds the routes of the app').toContain('healthz');
    expect(routes).not.toMatch(/metric|latenc|stats|prometheus/i);

    for (const url of ['/metrics', '/api/metrics', '/metrics/latency', '/api/latency', '/stats']) {
      const response = await app.fastify.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
