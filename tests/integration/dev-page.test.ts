import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  LaneLabelSchema,
} from '@hear-my-cart/contracts';
import { registerServicesOf } from '@hear-my-cart/server/register';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ProxyOptions, type ViteDevServer } from 'vite';

import webConfig from '../../apps/web/vite.config.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../support/harness.js';

/*
 * The register page in local mode, at the address the web development server prints: what that
 * server forwards to the real app, and with which host (docs/TEST_PLAN.md T18). The proxy entries
 * are the ones of the web app's own configuration.
 */

const WEB_ROOT = fileURLToPath(new URL('../../apps/web/', import.meta.url));

const devServers: ViteDevServer[] = [];

afterEach(async () => {
  try {
    await Promise.all(devServers.splice(0).map((devServer) => devServer.close()));
  } finally {
    await closeAllTestApps();
  }
});

/** Throws unless the target is an origin alone: anything after it would be lost with the target. */
function expectBareOrigin(path: string, target: unknown): void {
  if (typeof target !== 'string' || !URL.canParse(target) || new URL(target).origin !== target) {
    throw new Error(`The proxy entry ${path} has a target this test does not know.`);
  }
}

/**
 * The proxy entries of the web app's configuration, each in the form it has there, with the test
 * app's address as the target. An entry is a target, or a target with options that are on or off.
 * Any other form throws, since it could reach an address other than the test app's.
 */
function proxyTo(origin: string): Record<string, string | ProxyOptions> {
  const entries = Object.entries(webConfig.server?.proxy ?? {});
  if (entries.length === 0) throw new Error('The web configuration has no proxy entry.');
  return Object.fromEntries(
    entries.map(([path, entry]): [string, string | ProxyOptions] => {
      if (typeof entry === 'string') {
        expectBareOrigin(path, entry);
        return [path, origin];
      }
      const { target, ...options } = entry;
      expectBareOrigin(path, target);
      for (const [name, value] of Object.entries(options)) {
        if (typeof value !== 'boolean') {
          throw new Error(
            `The proxy entry ${path} has an option this test does not know: ${name}.`,
          );
        }
      }
      return [path, { ...entry, target: origin }];
    }),
  );
}

interface DevPage {
  readonly testApp: TestApp;
  /** The page's origin: the address the development server prints, without its last slash. */
  readonly origin: string;
}

/**
 * The real app, and in front of it the web development server on a free port, with no more of it
 * than the proxy needs: no plugin, page, dependency scan, file watcher or hot reload socket.
 */
async function openDevPage(): Promise<DevPage> {
  const testApp = await createTestApp();
  const devServer = await createServer({
    configFile: false,
    envDir: false,
    root: WEB_ROOT,
    // Nothing is written there while no dependency is optimised; never the web app's own cache.
    cacheDir: join(tmpdir(), 'hear-my-cart-dev-page-test'),
    publicDir: false,
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      ...webConfig.server,
      port: 0,
      open: false,
      watch: null,
      hmr: false,
      ws: false,
      proxy: proxyTo(testApp.origin),
    },
  });
  devServers.push(devServer);
  await devServer.listen();
  const printed = devServer.resolvedUrls?.local[0];
  if (printed === undefined) throw new Error('The development server has no local address.');
  return { testApp, origin: new URL(printed).origin };
}

/** Asks for a lane at the page's address, as a browser does for a page of `origin`. */
function askForLane(page: DevPage, origin: string): Promise<Response> {
  return fetch(`${page.origin}${DEMO_LANES_PATH}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: '{}',
  });
}

/** Every lane the server holds, found by asking its store for each label there can be. */
function lanesHeld({ app }: TestApp): string[] {
  const { store } = registerServicesOf(app.fastify);
  const held: string[] = [];
  for (let digits = 1_000; digits <= 9_999; digits += 1) {
    const label = LaneLabelSchema.parse(`Lane ${String(digits)}`);
    if (store.hasLane(label)) held.push(label);
  }
  return held;
}

function recordsOf({ capture }: TestApp, message: string): Record<string, unknown>[] {
  return capture.records().filter((record) => record.msg === message);
}

describe('[T18] the register page at the address of the web development server', () => {
  it('[T18] opens a lane and gets its cookie', async () => {
    const page = await openDevPage();

    const response = await askForLane(page, page.origin);
    expect(response.status).toBe(201);
    expect(response.headers.getSetCookie()).toHaveLength(1);
    const { lane } = CreateLaneResponseSchema.parse(await response.json());
    expect(lanesHeld(page.testApp)).toEqual([lane]);
  });

  it('[T18] a page of another origin is refused by the server, with no cookie and no lane', async () => {
    const page = await openDevPage();

    const response = await askForLane(page, 'https://example.com');
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.text()).not.toMatch(/lane/i);
    expect(lanesHeld(page.testApp)).toEqual([]);
    // The refusal is the app's own, not one of the development server in front of it.
    await vi.waitFor(() => {
      const statuses = recordsOf(page.testApp, 'request completed').map((line) => line.statusCode);
      expect(statuses).toEqual([403]);
    });
  });
});
