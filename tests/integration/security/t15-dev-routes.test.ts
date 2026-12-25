import type { LaneLabel } from '@hear-my-cart/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_FAULTS_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
  testSeamUrl,
} from '../../../apps/server/src/dev/inject/routes.js';
import {
  finish,
  startWorld,
  type RegisterWorld,
} from '../../../apps/server/src/register/ws/test-support.js';
import { productionSource } from '../../support/environments.js';
import { laneState, laneWithSample } from './t15-support.js';

/*
 * The development routes answer this computer and nobody else (docs/TRD.md section 14). A request
 * that came through a tunnel or a proxy, that a page of another site sent under its own name, or
 * that another machine made is refused and changes nothing. In production there are no such routes.
 */

afterEach(finish);

/** Each route, with a body it takes, what it answers and the lane it is asked for. */
const ROUTES = [
  {
    does: 'a request on the lane',
    method: 'POST',
    path: TEST_SEAM_REQUESTS_PATH,
    body: { sku: 'COF-I', proposal: { kind: 'remove' } },
    taken: 201,
  },
  {
    does: 'a commit fault',
    method: 'PUT',
    path: TEST_SEAM_COMMIT_FAULT_PATH,
    body: { kind: 'lost' },
    taken: 204,
  },
  {
    does: 'a receipt fault',
    method: 'PUT',
    path: TEST_SEAM_RECEIPT_FAULT_PATH,
    body: { kind: 'drop' },
    taken: 204,
  },
  {
    does: 'no fault any more',
    method: 'DELETE',
    path: TEST_SEAM_FAULTS_PATH,
    body: undefined,
    taken: 204,
  },
] as const;
type Route = (typeof ROUTES)[number];

/** Where a request comes from. Left out: this computer, by the name of the local page. */
interface From {
  readonly host?: string;
  readonly peer?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

function ask(
  world: RegisterWorld,
  route: Route,
  lane: LaneLabel,
  { host = 'localhost:3000', peer = '127.0.0.1', headers = {} }: From = {},
): Promise<LightMyRequestResponse> {
  return world.fastify.inject({
    method: route.method,
    url: testSeamUrl(route.path, lane),
    remoteAddress: peer,
    headers: { host, ...headers },
    ...(route.body === undefined ? {} : { payload: route.body }),
  });
}

/** A lane every route would change: a bill to ask about, and two faults to replace or clear. */
async function openTarget(world: RegisterWorld): Promise<LaneLabel> {
  const { lane } = await laneWithSample(world);
  world.services.faults?.setCommitFault(lane, { kind: 'delay', delayMs: 5 });
  world.services.faults?.setReceiptFault(lane, { kind: 'delay', delayMs: 5 });
  return lane;
}

const OUTSIDE: readonly (readonly [how: string, from: From])[] = [
  ...[
    ['Forwarded', 'for=203.0.113.7'],
    ['X-Forwarded-For', '203.0.113.7'],
    ['X-Forwarded-Host', 'example.com'],
    ['X-Forwarded-Proto', 'https'],
    ['X-Real-IP', '203.0.113.7'],
    ['Via', '1.1 proxy.example'],
    // The values this computer itself would have, and none at all: the header alone says enough.
    ['X-Forwarded-For', '127.0.0.1'],
    ['X-Forwarded-Host', 'localhost:3000'],
    ['X-Forwarded-For', ''],
  ].map(([name = '', value = '']) => {
    const from: From = { headers: { [name]: value } };
    return [`a header ${name}: ${value}`, from] as const;
  }),
  ...[
    'example.com',
    'example.com:3000',
    'localhost.evil.example:3000',
    '127.0.0.1.evil.example',
    'evil.example:127',
    '192.168.1.20:3000',
    '0.0.0.0:3000',
    '[2001:db8::a]:3000',
  ].map((host) => [`a Host of ${host}`, { host }] as const),
  ...['192.0.2.10', '10.0.0.5', '::ffff:192.0.2.10', '2001:db8::a'].map(
    (peer) => [`a connection from ${peer}`, { peer }] as const,
  ),
];

describe('[T15] development routes asked from outside', () => {
  it.each(ROUTES)(
    '[T15] $method for $does is refused and changes nothing; the same request from this computer is taken',
    async (route) => {
      const world = await startWorld({ env: { LANES_PER_IP_PER_WINDOW: '100' } });
      let lane = await openTarget(world);
      let before = laneState(world, lane);
      const wrong: Record<string, string> = {};
      for (const [how, from] of OUTSIDE) {
        const response = await ask(world, route, lane, from);
        const refused = response.statusCode >= 400 && response.statusCode < 500;
        const told = response.body.includes(lane);
        const changed = laneState(world, lane) !== before;
        if (refused && !told && !changed) continue;
        wrong[how] = `${String(response.statusCode)}${changed ? ', and the lane changed' : ''}`;
        // The next one is asked of a lane this one has not touched.
        lane = await openTarget(world);
        before = laneState(world, lane);
      }
      expect(wrong).toEqual({});

      expect((await ask(world, route, lane)).statusCode).toBe(route.taken);
      expect(laneState(world, lane)).not.toBe(before);
    },
  );

  it('[T15] a trusted proxy opens them to nobody: neither the address it names nor the host is taken for this computer', async () => {
    const world = await startWorld({ env: { TRUSTED_PROXY_COUNT: '1' } });
    const lane = await openTarget(world);
    const before = laneState(world, lane);
    const loopback = { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost:3000' };
    for (const route of ROUTES) {
      for (const from of [
        { peer: '192.0.2.10', headers: loopback },
        { peer: '192.0.2.10' },
        { host: 'example.com', headers: loopback },
        { headers: loopback },
      ]) {
        const { statusCode } = await ask(world, route, lane, from);
        expect(statusCode, `${route.does} ${JSON.stringify(from)}`).toBeGreaterThanOrEqual(400);
        expect(laneState(world, lane)).toBe(before);
      }
    }
    for (const route of ROUTES) {
      expect((await ask(world, route, lane)).statusCode, route.does).toBe(route.taken);
    }
  });
});

describe('[T15] development routes asked from this computer', () => {
  it.each([
    ['localhost on any port', { host: 'localhost:51999' }],
    ['localhost with no port', { host: 'localhost' }],
    ['127.0.0.1', { host: '127.0.0.1:41000' }],
    ['the IPv6 loopback name', { host: '[::1]:3000', peer: '::1' }],
    ['an IPv4 loopback address as IPv6 writes it', { peer: '::ffff:127.0.0.1' }],
  ] satisfies [string, From][])('[T15] by %s, every one is taken', async (_name, from) => {
    const world = await startWorld();
    const lane = await openTarget(world);
    for (const route of ROUTES) {
      expect((await ask(world, route, lane, from)).statusCode, route.does).toBe(route.taken);
    }
    // The routes have done what they are for: one card, and no fault after the last of them.
    expect(world.services.requests.openCards(lane)).toHaveLength(1);
    expect(world.services.faults?.commitFault(lane)).toEqual({ kind: 'none' });
    expect(world.services.faults?.receiptFault(lane)).toEqual({ kind: 'none' });
  });
});

describe('[T15] development routes in production', () => {
  it('[T15] each is answered as a path that never existed is, from this computer and from outside, and changes nothing (EC-SEC-16)', async () => {
    const world = await startWorld({ env: productionSource() });
    const { lane } = await laneWithSample(world);
    const before = laneState(world, lane);
    /** Everything of an answer but the time it was given. */
    const answerOf = ({ statusCode, headers, body }: LightMyRequestResponse): unknown => {
      const kept: Record<string, unknown> = { ...headers };
      delete kept['date'];
      return { statusCode, headers: kept, body };
    };
    const places: From[] = [
      {},
      { host: 'example.com', peer: '192.0.2.10' },
      { headers: { 'x-forwarded-for': '203.0.113.7' } },
    ];
    for (const from of places) {
      for (const route of ROUTES) {
        const { method, body } = route;
        const never = await world.fastify.inject({
          method,
          url: '/api/nothing/was/ever/here',
          remoteAddress: from.peer ?? '127.0.0.1',
          headers: { host: from.host ?? 'localhost:3000', ...from.headers },
          ...(body === undefined ? {} : { payload: body }),
        });
        expect(never.statusCode).toBe(404);
        expect(never.body).toBe('{"error":"Not Found"}');
        expect(answerOf(await ask(world, route, lane, from)), route.does).toEqual(answerOf(never));
      }
    }
    expect(laneState(world, lane)).toBe(before);
  });
});
