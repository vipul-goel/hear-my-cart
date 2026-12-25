import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import { probeGreeting, welcome } from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import WebSocket from 'ws';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../../support/harness.js';
import { callerFor, closeCallers, flush } from '../voice/voice-call.js';

/*
 * What a production server answers at all (docs/TEST_PLAN.md, T15; docs/TRD.md section 7.1): the
 * routes it registers, read from its own route tree, are the documented ones and no other.
 */

/**
 * The documented endpoints, each with the methods the framework holds for it. HEAD is on every GET
 * route because the framework adds it; it answers as GET does, without the content. A socket is a
 * GET route, since an upgrade is a GET request: without an upgrade it answers 404, and so does the
 * HEAD beside it.
 */
const DOCUMENTED: Readonly<Record<string, string>> = {
  '/voice/incoming': 'POST',
  '/voice/relay': 'GET, HEAD',
  '/voice/status': 'POST',
  '/api/demo/lanes': 'POST',
  '/register/events': 'GET, HEAD',
  '/healthz': 'GET, HEAD',
};
const SOCKETS = ['/voice/relay', REGISTER_EVENTS_PATH] as const;

/** The routes that exist only outside production, as a request to a lane would name them. */
const DEVELOPMENT_ONLY = [
  ['POST', '/api/dev/lanes/Lane%201000/requests'],
  ['PUT', '/api/dev/lanes/Lane%201000/faults/commit'],
  ['PUT', '/api/dev/lanes/Lane%201000/faults/receipt'],
  ['DELETE', '/api/dev/lanes/Lane%201000/faults'],
  ['GET', '/dev/caller'],
] as const;

const FLOWS = ['full', 'probe'] as const;

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
});

/** Every route the server registered, from the tree the framework prints: its path and methods. */
function routesOf({ app }: TestApp): Record<string, string> {
  const routes: Record<string, string> = {};
  /** The paths of the branches above the line being read. */
  const above: string[] = [];
  for (const line of app.fastify.printRoutes({ commonPrefix: false }).trimEnd().split('\n')) {
    const read = /^((?:│ {3}| {4})*)[├└]── (\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (read === null) throw new Error(`The route tree has a line this test cannot read: ${line}`);
    const [, indent = '', part = '', methods] = read;
    const depth = indent.length / 4;
    above.length = depth;
    const path = `${above.at(-1) ?? ''}${part}`.replace(/^\/\//, '/');
    above.push(path);
    if (methods !== undefined) routes[path] = methods.split(', ').sort().join(', ');
  }
  return routes;
}

/** A small built page in a folder of its own, removed after the test. */
async function builtPage(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'production-routes-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Register</title>');
  await writeFile(join(root, 'assets', 'index.js'), 'export {};');
  await writeFile(join(root, 'assets', 'index.css'), 'body { margin: 0; }');
  return root;
}

/** The status an upgrade request to `path` is refused with, or 101 when it is accepted. */
function upgradeStatus(testApp: TestApp, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${testApp.port}${path}`);
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.once('open', () => {
      socket.terminate();
      resolve(101);
    });
    socket.once('error', reject);
  });
}

describe('[T15] the routes of a production server', () => {
  it.each(FLOWS)(
    '[T15] with the voice flow %s they are exactly the documented endpoints',
    async (flow) => {
      const testApp = await createTestApp({ env: { ...productionSource(), VOICE_FLOW: flow } });
      expect(testApp.config.mode).toBe('production');
      expect(testApp.config.voiceFlow).toBe(flow);
      expect(routesOf(testApp)).toEqual(DOCUMENTED);
    },
  );

  it('[T15] a built page adds one route for each of its files, and none that takes any other path', async () => {
    const testApp = await createTestApp({ env: productionSource(), webRoot: await builtPage() });
    expect(testApp.app.webServed).toBe(true);
    expect(routesOf(testApp)).toEqual({
      ...DOCUMENTED,
      '/': 'GET, HEAD',
      '/index.html': 'GET, HEAD',
      '/assets/index.js': 'GET, HEAD',
      '/assets/index.css': 'GET, HEAD',
    });
  });

  it('[T15] the HEAD beside a route gives no content, and a socket route serves nothing without an upgrade', async () => {
    const testApp = await createTestApp({ env: productionSource() });
    const health = await fetch(`${testApp.origin}/healthz`, { method: 'HEAD' });
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('');
    for (const path of SOCKETS) {
      for (const method of ['GET', 'HEAD']) {
        const answer = await fetch(`${testApp.origin}${path}`, { method });
        expect(answer.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it('[T15] no other method is answered on a documented path', async () => {
    const testApp = await createTestApp({ env: productionSource() });
    for (const [path, methods] of Object.entries(DOCUMENTED)) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        if (methods.split(', ').includes(method)) continue;
        const answer = await fetch(`${testApp.origin}${path}`, { method });
        expect(answer.status, `${method} ${path}`).toBe(404);
        expect(await answer.text(), `${method} ${path}`).toBe('{"error":"Not Found"}');
      }
    }
  });
});

describe('[T15] development routes', () => {
  it.each(FLOWS)(
    '[T15] a production server with the voice flow %s answers each like a path it does not have',
    async (flow) => {
      const testApp = await createTestApp({ env: { ...productionSource(), VOICE_FLOW: flow } });
      expect(testApp.app.plugins).not.toContain('dev');
      for (const [method, path] of DEVELOPMENT_ONLY) {
        const answer = await fetch(`${testApp.origin}${path}`, { method });
        expect(answer.status, `${method} ${path}`).toBe(404);
        expect(await answer.text(), `${method} ${path}`).toBe('{"error":"Not Found"}');
      }
      expect(await upgradeStatus(testApp, '/dev/caller')).toBe(404);
    },
  );

  it('[T15] the control: a local server has every one of them, and nothing else that production has not', async () => {
    const testApp = await createTestApp();
    expect(routesOf(testApp)).toEqual({
      ...DOCUMENTED,
      '/api/dev/lanes/:lane/requests': 'POST',
      '/api/dev/lanes/:lane/faults': 'DELETE',
      '/api/dev/lanes/:lane/faults/commit': 'PUT',
      '/api/dev/lanes/:lane/faults/receipt': 'PUT',
      '/dev/caller': 'GET, HEAD',
    });
  });
});

describe('[T15] the probe flow in production', () => {
  /** What a caller hears first on a production server with this setting of the voice flow. */
  async function firstWords(flow: Record<string, string>): Promise<string | undefined> {
    const testApp = await createTestApp({ env: { ...productionSource(), ...flow } });
    const caller = callerFor(testApp.origin, {
      accountSid: PRODUCTION_VALUES.accountSid,
      signingSecret: PRODUCTION_VALUES.authToken,
    });
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    return call.utterances()[0];
  }

  it('[T15] a call runs it when the voice flow says so, and only then', async () => {
    expect(await firstWords({ VOICE_FLOW: 'probe' })).toBe(probeGreeting());
    expect(await firstWords({ VOICE_FLOW: 'full' })).toBe(welcome());
    expect(await firstWords({})).toBe(welcome());
  });

  it.each(['PROBE', 'debug', 'probe,full', 'true'])(
    '[T15] the setting “%s” starts no server at all',
    async (flow) => {
      await expect(
        createTestApp({ env: { ...productionSource(), VOICE_FLOW: flow } }),
      ).rejects.toThrow('VOICE_FLOW: must be one of: full, probe');
    },
  );
});
