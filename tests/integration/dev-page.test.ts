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
import WebSocket from 'ws';

import { TYPED_CALL_PATH } from '../../apps/server/src/dev/typed-call/protocol.js';
import webConfig from '../../apps/web/vite.config.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../support/harness.js';

/*
 * The register page in local mode, at the address the web development server prints: what that
 * server forwards to the real app, and with which host (docs/TEST_PLAN.md T18). The proxy entries
 * are the ones of the web app's own configuration.
 */

const WEB_ROOT = fileURLToPath(new URL('../../apps/web/', import.meta.url));

const devServers: ViteDevServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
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
  readonly devServer: ViteDevServer;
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
  return { testApp, devServer, origin: new URL(printed).origin };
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

/** Starts the WebSocket handshake the typed caller's terminal makes: no compression, no origin. */
function startHandshake(origin: string): WebSocket {
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}${TYPED_CALL_PATH}`, {
    perMessageDeflate: false,
  });
  // A handshake that is cut off at the end of a test is an error of the socket, and expected.
  socket.on('error', () => undefined);
  sockets.push(socket);
  return socket;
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

  it('[T18] the socket of a typed call is not reached, by a plain request or by the handshake of the terminal', async () => {
    const page = await openDevPage();
    const { testApp, devServer } = page;
    let connections = 0;
    testApp.app.fastify.server.on('connection', () => {
      connections += 1;
    });

    const plain = await fetch(`${page.origin}${TYPED_CALL_PATH}`);
    await plain.arrayBuffer();
    // The development server leaves the handshake without an answer, so the test waits until it has
    // come in there. This listener runs after the proxy's, which has then forwarded it or not.
    const cameIn = new Promise<string | undefined>((resolve) => {
      devServer.httpServer?.once('upgrade', (request: { readonly url?: string }) => {
        resolve(request.url);
      });
    });
    const throughPage = startHandshake(page.origin);
    expect(await cameIn).toBe(TYPED_CALL_PATH);

    // A request that is forwarded, made last: its connection to the app is the first and only one.
    const health = await fetch(`${page.origin}/healthz`);
    expect(await health.text()).toBe('{"ok":true}');
    expect(connections).toBe(1);
    expect(throughPage.readyState).toBe(WebSocket.CONNECTING);

    // The same handshake at the server's own address connects, so the log would have shown a call.
    startHandshake(testApp.origin);
    await vi.waitFor(() => {
      expect(recordsOf(testApp, 'typed call connected')).toHaveLength(1);
    });
    expect(recordsOf(testApp, 'typed call handshake refused')).toEqual([]);
  });
});
