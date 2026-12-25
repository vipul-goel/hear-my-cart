import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type ProxyOptions, type ViteDevServer } from 'vite';

import webConfig from '../../../apps/web/vite.config.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../../support/harness.js';

/*
 * The routes that put a request card or a fault on a lane answer this computer only
 * (docs/TEST_PLAN.md, T15). The web app's development server stands in front of the app while the
 * page is worked on, and passes on the page's own Host. It adds no forwarding header with the
 * settings the web app has, so the routes are reached through it as before; what another proxy or
 * another name brings is refused on the same way.
 */

const WEB_ROOT = fileURLToPath(new URL('../../../apps/web/', import.meta.url));
const ROUTE = '/api/dev/lanes/Lane%201000/faults';

const pageServers: ViteDevServer[] = [];

afterEach(async () => {
  await Promise.all(pageServers.splice(0).map((server) => server.close()));
  await closeAllTestApps();
});

/** The web app's own proxy settings, with the test app as the target of each. */
function proxyTo(origin: string): Record<string, ProxyOptions> {
  const entries = Object.entries(webConfig.server?.proxy ?? {});
  if (entries.length === 0) throw new Error('The web configuration has no proxy entry.');
  return Object.fromEntries(
    entries.map(([path, entry]) => [
      path,
      { ...(typeof entry === 'string' ? {} : entry), target: origin },
    ]),
  );
}

/** The app with the page server in front of it, and the port the page is on. */
async function behindPageServer(): Promise<{ testApp: TestApp; port: number }> {
  const testApp = await createTestApp();
  const server = await createServer({
    configFile: false,
    envDir: false,
    root: WEB_ROOT,
    // Nothing is written there while no dependency is optimised.
    cacheDir: join(tmpdir(), 'hear-my-cart-page-server-test'),
    publicDir: false,
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      ...webConfig.server,
      host: '127.0.0.1',
      port: 0,
      open: false,
      watch: null,
      hmr: false,
      ws: false,
      proxy: proxyTo(testApp.origin),
    },
  });
  pageServers.push(server);
  await server.listen();
  const address = server.httpServer?.address();
  if (typeof address !== 'object' || address === null) throw new Error('expected a port');
  return { testApp, port: address.port };
}

/** Clears the faults of a lane that is not open: 404 when the route takes it, 403 when refused. */
function clearFaults(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const asked = request(
      { host: '127.0.0.1', port, path: ROUTE, method: 'DELETE', headers },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    asked.on('error', reject);
    asked.end();
  });
}

describe('[T15] the development routes behind the page server', () => {
  it('[T15] are reached at the page’s own address, whose port is not the app’s', async () => {
    const { testApp, port } = await behindPageServer();
    expect(port).not.toBe(testApp.port);
    for (const name of ['127.0.0.1', 'localhost']) {
      expect(await clearFaults(port, { host: `${name}:${port}` }), name).toBe(404);
    }
  });

  it('[T15] refuse what a tunnel to the page server brings: its headers, or its own name', async () => {
    const { port } = await behindPageServer();
    const host = `localhost:${port}`;
    expect(await clearFaults(port, { host, 'x-forwarded-for': '192.0.2.10' })).toBe(403);
    expect(await clearFaults(port, { host, forwarded: 'for=192.0.2.10' })).toBe(403);
    expect(await clearFaults(port, { host, via: '1.1 proxy' })).toBe(403);
    // The page server itself refuses a name it does not know, so nothing reaches the app.
    expect(await clearFaults(port, { host: 'other.example.org' })).toBe(403);
  });
});
