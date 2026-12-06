import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp, createSystemClock, createSystemScheduler, type App } from '../app.js';
import { loadConfig } from '../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../logging/index.js';
import { locateWebRoot } from './index.js';

const PAGE = '<!doctype html><title>Register test page</title>';
const ASSET = 'globalThis.registerAsset = true;';

let base = '';
let webRoot = '';
const openApps: App[] = [];

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'web-root-'));
  webRoot = join(base, 'web');
  await mkdir(join(webRoot, 'assets'), { recursive: true });
  await mkdir(join(webRoot, 'api'), { recursive: true });
  await mkdir(join(webRoot, 'voice'), { recursive: true });
  await mkdir(join(webRoot, '.private'), { recursive: true });
  await writeFile(join(webRoot, 'index.html'), PAGE);
  await writeFile(join(webRoot, 'assets', 'app.js'), ASSET);
  await writeFile(join(webRoot, '.hidden'), 'hidden-content');
  await writeFile(join(webRoot, '.private', 'note.txt'), 'hidden-content');
  await writeFile(join(webRoot, 'healthz'), 'shadow-content');
  await writeFile(join(webRoot, 'api', 'data.json'), '{"shadow":"shadow-content"}');
  await writeFile(join(webRoot, 'voice', 'x.txt'), 'shadow-content');
  await mkdir(join(webRoot, 'register', 'deep'), { recursive: true });
  await writeFile(join(webRoot, 'register', 'index.html'), 'shadow-content');
  await writeFile(join(webRoot, 'register', 'lane.txt'), 'shadow-content');
  await writeFile(join(webRoot, 'register', 'deep', 'x.txt'), 'shadow-content');
  await writeFile(join(base, 'outside.txt'), 'outside-content');
  await mkdir(join(base, 'no-index'), { recursive: true });
  await writeFile(join(base, 'no-index', 'other.html'), PAGE);
});

afterAll(async () => {
  if (base !== '') await rm(base, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

async function start(root: string | null): Promise<{ app: App; capture: LineCapture }> {
  const result = loadConfig({});
  if (!result.ok) throw new Error('expected a configuration');
  const capture = createLineCapture();
  const app = await buildApp({
    config: result.config,
    logger: createLogger({ destination: capture.destination }),
    clock: createSystemClock(),
    scheduler: createSystemScheduler(),
    random: createSeededRandom(5),
    webRoot: root,
  });
  openApps.push(app);
  return { app, capture };
}

describe('[F10] the built web app is served', () => {
  it('[F10] serves index.html at / and its asset, over a real socket', async () => {
    const { app } = await start(webRoot);
    expect(app.webServed).toBe(true);
    const { origin } = await app.listen({ port: 0 });

    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await page.text()).toBe(PAGE);

    const asset = await fetch(`${origin}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toMatch(/javascript/);
    expect(await asset.text()).toBe(ASSET);
  });

  it('[F10] serves /index.html and answers HEAD', async () => {
    const { app } = await start(webRoot);
    expect((await app.fastify.inject({ method: 'GET', url: '/index.html' })).body).toBe(PAGE);
    expect((await app.fastify.inject({ method: 'HEAD', url: '/' })).statusCode).toBe(200);
  });

  it('[F10] the health check still wins over a file of the same name', async () => {
    const { app } = await start(webRoot);
    const response = await app.fastify.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"ok":true}');
  });

  it('[T15] reserved paths are never answered from static files', async () => {
    const { app } = await start(webRoot);
    const urls = [
      '/api/data.json',
      '/voice/x.txt',
      '/register',
      '/register/',
      '/register/index.html',
      '/register/lane.txt',
      '/register/deep/x.txt',
    ];
    for (const url of urls) {
      const response = await app.fastify.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.body).not.toContain('shadow-content');
    }
  });

  it('[T15] dotfiles and dot folders are refused', async () => {
    const { app } = await start(webRoot);
    for (const url of ['/.hidden', '/.private/note.txt', '/%2ehidden']) {
      const response = await app.fastify.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.body).not.toContain('hidden-content');
    }
  });

  it('[T15] path traversal is refused', async () => {
    const { app } = await start(webRoot);
    const attempts = [
      '/../outside.txt',
      '/%2e%2e/outside.txt',
      '/assets/../../outside.txt',
      '/assets/%2e%2e/%2e%2e/outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '/..%5coutside.txt',
    ];
    for (const url of attempts) {
      const response = await app.fastify.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(response.body).not.toContain('outside-content');
    }
  });

  it('[T15] there is no directory listing and no fallback to the page', async () => {
    const { app } = await start(webRoot);
    for (const url of ['/assets/', '/assets', '/some/client/route', '/missing.js?x=1']) {
      const response = await app.fastify.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.body).toBe('{"error":"Not Found"}');
    }
  });
});

describe('[F10] a missing web build', () => {
  it('[F10] a missing directory starts the app without static routes and says so once', async () => {
    const { app, capture } = await start(join(base, 'missing'));
    expect(app.webServed).toBe(false);
    expect((await app.fastify.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
    const notices = capture.records().filter((record) => record.webBuild === 'not served');
    expect(notices).toHaveLength(1);
    const healthy = await app.fastify.inject({ method: 'GET', url: '/healthz' });
    expect(healthy.body).toBe('{"ok":true}');
  });

  it('[F10] a directory without index.html is not served', async () => {
    const { app } = await start(join(base, 'no-index'));
    expect(app.webServed).toBe(false);
    expect((await app.fastify.inject({ method: 'GET', url: '/other.html' })).statusCode).toBe(404);
  });

  it('[F10] a null web root serves nothing and logs nothing about it', async () => {
    const { app, capture } = await start(null);
    expect(app.webServed).toBe(false);
    expect((await app.fastify.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
    expect(capture.records().filter((record) => record.webBuild !== undefined)).toHaveLength(0);
  });

  it('[F10] locateWebRoot accepts a complete build and rejects the rest', async () => {
    expect(await locateWebRoot(webRoot)).toBe(webRoot);
    expect(await locateWebRoot(join(base, 'missing'))).toBeNull();
    expect(await locateWebRoot(join(base, 'outside.txt'))).toBeNull();
    expect(await locateWebRoot(null)).toBeNull();
    await expect(locateWebRoot('relative/dist')).rejects.toThrow(TypeError);
  });
});
