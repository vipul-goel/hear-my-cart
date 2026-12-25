import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../app.js';
import { loadConfig } from '../../config/index.js';
import { TEST_SEAM_ROUTES, testSeamUrl } from './index.js';
import { comesFromThisComputer } from './source.js';
import {
  closeApps,
  faultsOf,
  laneWithSample,
  pluginContext,
  scopeOf,
  startApp,
  type World,
} from './test-support.js';

afterEach(closeApps);

/** An address of another computer, from the documentation range. */
const ELSEWHERE = '2001:db8::a';
const FORBIDDEN = '{"error":"Forbidden"}';

/** Bodies the routes take, by path. */
const BODIES: Readonly<Record<string, object>> = {
  requests: { sku: 'COF-I', proposal: { kind: 'remove' } },
  commit: { kind: 'lost' },
  receipt: { kind: 'drop' },
};

/** Every route of the seam for the lane, asked in the way `from` says. */
async function askEvery(
  world: World,
  lane: string,
  from: Pick<InjectOptions, 'remoteAddress' | 'headers'>,
): Promise<LightMyRequestResponse[]> {
  const answers: LightMyRequestResponse[] = [];
  for (const { method, path } of TEST_SEAM_ROUTES) {
    const payload = BODIES[path.split('/').at(-1) ?? ''];
    answers.push(
      await world.app.fastify.inject({
        method,
        url: testSeamUrl(path, lane),
        ...from,
        ...(payload === undefined ? {} : { payload }),
      }),
    );
  }
  return answers;
}

const statuses = (answers: readonly LightMyRequestResponse[]): number[] =>
  answers.map((answer) => answer.statusCode);

const HERE = [201, 204, 204, 204];

describe('[T15] the test seam answers this computer only', () => {
  it.each([
    ['another computer', { remoteAddress: ELSEWHERE }],
    ['another computer that names a loopback host', { remoteAddress: '192.0.2.10' }],
    ['another computer that says it is this one', forwarded('x-forwarded-for', '127.0.0.1', true)],
    ['a proxy on this computer: Forwarded', forwarded('forwarded', 'for=192.0.2.10')],
    ['a proxy on this computer: X-Forwarded-For', forwarded('x-forwarded-for', '127.0.0.1')],
    ['a proxy on this computer: X-Forwarded-Host', forwarded('x-forwarded-host', 'localhost')],
    ['a proxy on this computer: X-Forwarded-Proto', forwarded('x-forwarded-proto', 'https')],
    ['a proxy on this computer: X-Real-IP', forwarded('x-real-ip', '192.0.2.10')],
    ['a proxy on this computer: Via', forwarded('via', '1.1 proxy')],
    ['a content network: CF-Connecting-IP', forwarded('cf-connecting-ip', '192.0.2.10')],
    ['a host’s edge: X-Railway-Edge', forwarded('x-railway-edge', 'edge')],
    ['a public name', { headers: { host: 'example.com' } }],
    ['a name that starts like a loopback one', { headers: { host: 'localhost.example.com' } }],
    ['a name with a loopback address in it', { headers: { host: '127.0.0.1.example.com:3000' } }],
    ['an address of this computer on its network', { headers: { host: '192.0.2.10:3000' } }],
  ] as const)('[T15] %s is refused on every route, and nothing changes', async (_name, from) => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const before = lane.messages.length;

    const answers = await askEvery(world, lane.label, from);
    expect(statuses(answers)).toEqual([403, 403, 403, 403]);
    for (const answer of answers) {
      expect(answer.body).toBe(FORBIDDEN);
      expect(answer.headers['cache-control']).toBe('no-store');
    }
    // A lane that is not open is refused in the same way, so the answer names no open lane.
    expect(statuses(await askEvery(world, 'Lane Nowhere', from))).toEqual([403, 403, 403, 403]);

    expect(lane.messages.slice(before)).toEqual([]);
    expect(world.services.requests.openRequest(scopeOf(world, lane.label))).toBeNull();
    expect(faultsOf(world).commitFault(lane.label)).toEqual({ kind: 'none' });
    expect(faultsOf(world).receiptFault(lane.label)).toEqual({ kind: 'none' });
  });

  it.each([
    ['the server’s own address', { headers: { host: '127.0.0.1:3000' } }],
    ['the page server, which passes on its own port', { headers: { host: 'localhost:5173' } }],
    ['a loopback name without a port', { headers: { host: 'localhost' } }],
    ['the IPv6 loopback address', { remoteAddress: '::1', headers: { host: '[::1]:3000' } }],
    ['an IPv4 loopback address written as IPv6', { remoteAddress: '::ffff:127.0.0.1' }],
  ] as const)('[T15] %s is served on every route', async (_name, from) => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    expect(statuses(await askEvery(world, lane.label, from))).toEqual(HERE);
  });

  it('[T15] a refusal leaves the app’s request line alone, with the route and nothing of the request', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane Zephyr');
    world.capture.clear();
    await askEvery(world, lane.label, {
      remoteAddress: ELSEWHERE,
      headers: { via: 'quietmarker' },
    });
    expect(world.capture.records().map((record) => record.msg)).toEqual(
      TEST_SEAM_ROUTES.map(() => 'request completed'),
    );
    const text = world.capture.lines.join('');
    for (const value of ['Zephyr', ELSEWHERE, 'quietmarker']) expect(text).not.toContain(value);
  });

  it('[T15] the trusted-proxy setting changes nothing: the connection’s own address is read', async () => {
    const loaded = loadConfig({ TRUSTED_PROXY_COUNT: '1' });
    if (!loaded.ok) throw new Error('expected a configuration');
    const app = await buildApp(pluginContext(loaded.config));
    try {
      for (const [remoteAddress, forwardedFor] of [
        ['127.0.0.1', ELSEWHERE],
        [ELSEWHERE, '127.0.0.1'],
      ] as const) {
        const answer = await app.fastify.inject({
          method: 'POST',
          url: '/api/dev/lanes/Lane%20A/requests',
          remoteAddress,
          headers: { 'x-forwarded-for': forwardedFor },
          payload: BODIES.requests ?? {},
        });
        expect(answer.statusCode).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it('[T15] a target that is a whole URL, no Host and a second Host of another name are refused', () => {
    const from = (url: string | undefined, ...rawHeaders: string[]) =>
      comesFromThisComputer({ url, rawHeaders, socket: { remoteAddress: '127.0.0.1' } });
    const path = '/api/dev/lanes/Lane%20A/requests';
    expect(from(path, 'Host', 'localhost:3000', 'Accept', '*/*')).toBe(true);
    expect(from(`http://localhost:3000${path}`, 'Host', 'localhost:3000')).toBe(false);
    expect(from(undefined, 'Host', 'localhost:3000')).toBe(false);
    expect(from(path, 'Accept', '*/*')).toBe(false);
    expect(from(path, 'Host', 'localhost:3000', 'host', 'example.com')).toBe(false);
    expect(
      comesFromThisComputer({ url: path, rawHeaders: ['Host', 'localhost'], socket: {} }),
    ).toBe(false);
  });
});

/** A request with one more header, from this computer or from another one. */
function forwarded(name: string, value: string, elsewhere = false) {
  return { headers: { [name]: value }, ...(elsewhere ? { remoteAddress: ELSEWHERE } : {}) };
}
