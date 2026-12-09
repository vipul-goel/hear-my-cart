import {
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  LaneLabelSchema,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import type { RouteOptions } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { NOT_FOUND_BODY } from '../../http/index.js';
import {
  MINUTE,
  START_MS,
  TEST_SECRET,
  cookieHeaderOf,
  countingRandom,
  partsOf,
  productionSource,
} from '../../http/session/test-support.js';
import type { LaneMessage, SessionStore } from '../../services/index.js';
import { LANE_LABEL_DRAWS, drawLaneLabel, laneLabelOf } from './labels.js';
import {
  ADDRESS_A,
  ADDRESS_B,
  LOCAL_HOST,
  LOCAL_ORIGIN,
  PUBLIC_HOST,
  closeAll,
  cookieOf,
  laneOf,
  requestLane,
  requestPublicLane,
  scriptedRandom,
  sessionOf,
  setCookieOf,
  setCookiesOf,
  startApp,
  startLaneServer,
} from './test-support.js';

afterEach(closeAll);

/** The parts of a `Set-Cookie` value after the name and value, as written. */
function attributesOf(setCookie: string): string[] {
  return setCookie
    .split(';')
    .slice(1)
    .map((part) => part.trim());
}

describe('[T15] opening a lane', () => {
  it('[T15] an allowed origin gets 201, its lane, and one HttpOnly, SameSite=Strict session cookie for the browser session', async () => {
    const { fastify } = await startApp();
    const response = await requestLane(fastify);
    expect(response.statusCode).toBe(201);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    const body = CreateLaneResponseSchema.parse(response.json());
    expect(LaneLabelSchema.safeParse(body.lane).success).toBe(true);
    expect(Object.keys(response.json<object>())).toEqual(['lane']);

    const setCookie = setCookieOf(response);
    expect(setCookie).toMatch(/^hmc_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43};/);
    expect(attributesOf(setCookie)).toEqual(['Path=/', 'HttpOnly', 'SameSite=Strict']);
    const [cookie] = response.cookies;
    expect(response.cookies).toHaveLength(1);
    expect(cookie).toMatchObject({
      name: 'hmc_session',
      path: '/',
      httpOnly: true,
      sameSite: 'Strict',
    });
    for (const absent of ['domain', 'maxAge', 'expires', 'secure'] as const) {
      expect(cookie?.[absent]).toBeUndefined();
    }

    // The session travels only in the cookie.
    const { id, mac } = partsOf(setCookie);
    for (const part of [cookieHeaderOf(setCookie), id, mac]) {
      expect(response.body).not.toContain(part);
    }
  });

  it('[T15] in production the cookie is Secure too, and still has no Domain, Max-Age or Expires', async () => {
    const { fastify } = await startApp({ env: productionSource() });
    const response = await requestPublicLane(fastify);
    expect(response.statusCode).toBe(201);
    CreateLaneResponseSchema.parse(response.json());
    const setCookie = setCookieOf(response);
    expect(attributesOf(setCookie)).toEqual(['Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure']);
    expect(response.cookies[0]).toMatchObject({ name: 'hmc_session', secure: true });
    for (const absent of ['domain', 'maxAge', 'expires'] as const) {
      expect(response.cookies[0]?.[absent]).toBeUndefined();
    }
  });

  it('[T01] each request opens its own lane and session; each cookie reaches its own lane only', async () => {
    const server = await startLaneServer();
    const first = await requestLane(server.fastify);
    const second = await requestLane(server.fastify, { remoteAddress: ADDRESS_B });
    const laneA = laneOf(first);
    const laneB = laneOf(second);
    expect(laneA).not.toBe(laneB);
    for (const lane of [laneA, laneB]) {
      expect(lane).toMatch(/^Lane [1-9][0-9]{3}$/);
      expect(server.services.store.hasLane(lane)).toBe(true);
    }

    const sessionA = server.sessions.authenticate(cookieHeaderOf(setCookieOf(first)));
    const sessionB = server.sessions.authenticate(cookieHeaderOf(setCookieOf(second)));
    expect(sessionA?.capability).toEqual({ kind: 'lane', lane: laneA });
    expect(sessionB?.capability).toEqual({ kind: 'lane', lane: laneB });
    expect(sessionA).not.toBe(sessionB);
    expect(setCookieOf(first)).not.toBe(setCookieOf(second));
  });

  it('[T01] a lane label in use is drawn again, so labels are unique among open lanes', async () => {
    const random = scriptedRandom(31);
    const server = await startLaneServer({ random });
    random.queueLanes(234);
    const first = laneOf(await requestLane(server.fastify));
    expect(first).toBe('Lane 1234');
    random.queueLanes(234, 234, 3567);
    const before = random.laneDraws();
    const second = laneOf(await requestLane(server.fastify));
    expect(second).toBe('Lane 4567');
    expect(random.laneDraws() - before).toBe(3);
    expect(server.services.store.hasLane(first)).toBe(true);
    expect(server.services.store.hasLane(second)).toBe(true);
  });

  it('[T01] when every label drawn is in use the request gets 503 and nothing is opened', async () => {
    const random = scriptedRandom(32);
    const server = await startLaneServer({ random });
    random.queueLanes(234);
    const first = await requestLane(server.fastify);
    const lane = laneOf(first);
    const cookie = cookieHeaderOf(setCookieOf(first));
    const snapshot = server.services.store.current(lane);

    random.fixLane(234);
    const laneDraws = random.laneDraws();
    const draws = random.draws();
    const refused = await requestLane(server.fastify);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({ error: 'Service Unavailable' });
    expect(setCookiesOf(refused)).toEqual([]);
    expect(random.laneDraws() - laneDraws).toBe(LANE_LABEL_DRAWS);
    // Only lane numbers were drawn: no session ID, no event, so nothing was opened.
    expect(random.draws() - draws).toBe(LANE_LABEL_DRAWS);
    // The only label drawn names the open lane, and that lane is just as it was.
    expect(server.services.store.current(lane)).toStrictEqual(snapshot);
    expect(server.sessions.authenticate(cookie)?.capability.lane).toBe(lane);
  });

  it('[T01] a label freed by expiry can be drawn again, and the ended session never acts for the new one', async () => {
    const random = scriptedRandom(33);
    const server = await startLaneServer({ random });
    random.queueLanes(234);
    const first = await requestLane(server.fastify);
    expect(laneOf(first)).toBe('Lane 1234');
    const firstSession = sessionOf(server, first);
    server.scheduler.advanceBy(30 * MINUTE);
    expect(server.services.store.hasLane(laneOf(first))).toBe(false);

    random.queueLanes(234);
    const openedAt = server.scheduler.now();
    const second = await requestLane(server.fastify);
    expect(laneOf(second)).toBe('Lane 1234');
    const secondSession = sessionOf(server, second);
    expect(secondSession).not.toBe(firstSession);
    expect(secondSession.capability).toEqual(firstSession.capability);
    expect(server.sessions.authenticate(cookieOf(first))).toBeNull();

    server.scheduler.advanceBy(10 * MINUTE);
    expect(server.sessions.touch(firstSession)).toBe(false);
    server.scheduler.advanceBy(18 * MINUTE);
    expect(server.sessions.warning(firstSession)).toBeNull();
    expect(server.sessions.warning(secondSession)).toBe(openedAt + 30 * MINUTE);
    server.scheduler.advanceBy(2 * MINUTE);
    expect(server.services.store.hasLane(laneOf(second))).toBe(false);
    expect(server.sessions.authenticate(cookieOf(second))).toBeNull();
  });

  it('[T14] a second instance with the same session secret authenticates no cookie of the first', async () => {
    // Each instance has its own random source, as each process has its own.
    const first = await startLaneServer({ random: countingRandom(41) });
    const second = await startLaneServer({ random: countingRandom(42) });
    expect(first.config.sessionSecret.reveal()).toBe(TEST_SECRET);
    expect(second.config.sessionSecret.reveal()).toBe(TEST_SECRET);
    const fromFirst = cookieHeaderOf(setCookieOf(await requestLane(first.fastify)));
    const fromSecond = cookieHeaderOf(setCookieOf(await requestLane(second.fastify)));
    expect(second.sessions.authenticate(fromFirst)).toBeNull();
    expect(first.sessions.authenticate(fromSecond)).toBeNull();
    expect(first.sessions.authenticate(fromFirst)).not.toBeNull();
    expect(second.sessions.authenticate(fromSecond)).not.toBeNull();
  });

  it('[T15] a failure once the lane is being opened closes the lane again and gives 500 with nothing echoed', async () => {
    const asked: LaneLabel[] = [];
    const failing = (): SessionStore => ({
      open: (lane) => {
        asked.push(lane);
        throw new Error('the session store failed');
      },
      authenticate: () => null,
      touch: () => false,
      warning: () => null,
    });
    const server = await startLaneServer({ sessions: failing });
    const response = await requestLane(server.fastify);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'Internal Server Error' });
    expect(setCookiesOf(response)).toEqual([]);
    expect(asked).toHaveLength(1);
    for (const lane of asked) {
      expect(server.services.store.hasLane(lane)).toBe(false);
      expect(server.services.store.current(lane)).toBeNull();
      expect(server.services.pairing.laneView(lane)).toBeNull();
      expect(response.body).not.toContain(lane);
    }
    const failures = server.capture.records().filter((record) => record['level'] === 50);
    expect(failures.map((record) => record['msg'])).toEqual(['request failed']);
  });
});

describe('[T15] refused lane requests', () => {
  it('[T15] a missing, null, malformed or foreign Origin gets 403, opens nothing and counts for nothing (EC-SEC-22)', async () => {
    const random = scriptedRandom(51);
    const { fastify, services } = await startApp({
      env: { LANES_PER_IP_PER_WINDOW: '2' },
      random,
    });
    const refusals: (string | null)[] = [
      null,
      '',
      'null',
      'localhost:3000',
      'http://localhost:3000/',
      'http://user@localhost:3000',
      'http://localhost:3001',
      'http://127.0.0.1:3000',
      'https://evil.example',
      'http://evil.example:3000',
    ];
    for (const origin of refusals) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const response = await requestLane(fastify, { origin });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: 'Forbidden' });
        expect(setCookiesOf(response)).toEqual([]);
      }
    }
    expect(random.laneDraws()).toBe(0);
    // None of them counted: the address still has its two lanes.
    const lanes = [laneOf(await requestLane(fastify)), laneOf(await requestLane(fastify))];
    expect(lanes.every((lane) => services.store.hasLane(lane))).toBe(true);
    expect((await requestLane(fastify)).statusCode).toBe(429);
  });

  it('[T15] in production any origin but the public one gets 403, and those refusals count for nothing', async () => {
    const random = scriptedRandom(52);
    const { fastify } = await startApp({
      env: { ...productionSource(), LANES_PER_IP_PER_WINDOW: '2' },
      random,
    });
    for (const [origin, host] of [
      [LOCAL_ORIGIN, LOCAL_HOST],
      ['http://127.0.0.1:3000', '127.0.0.1:3000'],
      ['http://example.com', PUBLIC_HOST],
      ['https://example.com:8443', 'example.com:8443'],
      ['https://www.example.com', 'www.example.com'],
      ['https://evil.example', 'evil.example'],
    ] as const) {
      const response = await requestLane(fastify, { origin, host });
      expect(response.statusCode).toBe(403);
      expect(setCookiesOf(response)).toEqual([]);
    }
    expect(random.laneDraws()).toBe(0);
    expect((await requestPublicLane(fastify)).statusCode).toBe(201);
    expect((await requestPublicLane(fastify)).statusCode).toBe(201);
    expect((await requestPublicLane(fastify)).statusCode).toBe(429);
  });

  it('[T15] a body other than {} as JSON gets 400 or 415, opens nothing and counts for nothing', async () => {
    const random = scriptedRandom(53);
    const { fastify } = await startApp({ env: { LANES_PER_IP_PER_WINDOW: '2' }, random });
    const refusals: { contentType?: string | null; body?: string | null; status: number[] }[] = [
      { body: null, contentType: null, status: [400] },
      { body: null, status: [400] },
      { body: '', status: [400] },
      { body: '{', status: [400] },
      { body: 'null', status: [400] },
      { body: '[]', status: [400] },
      { body: '"{}"', status: [400] },
      { body: '{"lane":"Lane 1234"}', status: [400] },
      { body: '{"role":"cashier"}', status: [400] },
      { body: '{"__proto__":{}}', status: [400] },
      { body: '{}{}', status: [400] },
      // Over the body limit: not read, so refused even when it is {} padded with spaces.
      { body: `{${' '.repeat(2000)}}`, status: [400] },
      { body: `{"pad":"${'x'.repeat(5000)}"}`, status: [400] },
      { body: '{}', contentType: 'text/plain', status: [400, 415] },
      { body: '{}', contentType: 'application/x-www-form-urlencoded', status: [400, 415] },
      { body: '', contentType: 'application/x-www-form-urlencoded', status: [400, 415] },
      { body: '{}', contentType: 'multipart/form-data; boundary=x', status: [400, 415] },
      { body: '{}', contentType: 'application/json-patch+json', status: [400, 415] },
      { body: '{}', contentType: null, status: [400, 415] },
    ];
    for (const refusal of refusals) {
      const response = await requestLane(fastify, refusal);
      expect(refusal.status).toContain(response.statusCode);
      expect(setCookiesOf(response)).toEqual([]);
      expect(response.body).not.toContain('Lane');
      expect(response.body).not.toContain('cashier');
    }
    expect(random.laneDraws()).toBe(0);
    for (const contentType of ['application/json', 'application/json; charset=utf-8']) {
      expect((await requestLane(fastify, { contentType, body: ' {\n} ' })).statusCode).toBe(201);
    }
    expect((await requestLane(fastify)).statusCode).toBe(429);
  });

  it('[T01][T15] nothing lists lanes: other methods on the lane path give no lane data', async () => {
    const { fastify, services } = await startApp();
    const lane = laneOf(await requestLane(fastify));
    expect(services.store.hasLane(lane)).toBe(true);
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as const) {
      for (const url of [DEMO_LANES_PATH, `${DEMO_LANES_PATH}/`, `${DEMO_LANES_PATH}?all=1`]) {
        const response = await requestLane(fastify, { method, url });
        expect([404, 405]).toContain(response.statusCode);
        expect(response.body).not.toContain(lane);
        expect(setCookiesOf(response)).toEqual([]);
        if (method !== 'HEAD') expect(response.json()).toEqual(NOT_FOUND_BODY);
      }
    }
    for (const url of [`${DEMO_LANES_PATH}/${encodeURIComponent(lane)}`, '/api/demo/lane']) {
      const response = await requestLane(fastify, { url });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain(lane);
    }
    expect(services.store.hasLane(lane)).toBe(true);
  });

  it('[T01][T15] the lane endpoint adds one route, POST on the lane path, and no other', async () => {
    const routes: Pick<RouteOptions, 'method' | 'url'>[] = [];
    await startLaneServer({
      beforeRoutes: (fastify) => {
        fastify.addHook('onRoute', (route) => {
          routes.push({ method: route.method, url: route.url });
        });
      },
    });
    expect(routes).toEqual([{ method: 'POST', url: DEMO_LANES_PATH }]);
  });
});

describe('[T15] the lane rate limit', () => {
  it('[T15] an address over its limit gets 429 and opens nothing; another address is unaffected; the window slides (EC-PAIR-27)', async () => {
    const random = scriptedRandom(61);
    const { fastify, scheduler } = await startApp({
      env: { LANES_PER_IP_PER_WINDOW: '2' },
      random,
    });
    expect(laneOf(await requestLane(fastify))).toMatch(/^Lane /);
    scheduler.advanceBy(MINUTE);
    expect(laneOf(await requestLane(fastify))).toMatch(/^Lane /);

    const laneDraws = random.laneDraws();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const refused = await requestLane(fastify);
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: 'Too Many Requests' });
      expect(setCookiesOf(refused)).toEqual([]);
    }
    expect(random.laneDraws()).toBe(laneDraws);
    // The origin and the body are checked before the limit.
    expect((await requestLane(fastify, { origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await requestLane(fastify, { body: '[]' })).statusCode).toBe(400);

    expect(laneOf(await requestLane(fastify, { remoteAddress: ADDRESS_B }))).toMatch(/^Lane /);

    // The first lane leaves the window 10 minutes after it was opened; the second a minute later.
    scheduler.advanceTo(START_MS + 10 * MINUTE - 1);
    expect((await requestLane(fastify)).statusCode).toBe(429);
    scheduler.advanceBy(1);
    expect((await requestLane(fastify)).statusCode).toBe(201);
    expect((await requestLane(fastify)).statusCode).toBe(429);
    scheduler.advanceBy(MINUTE);
    expect((await requestLane(fastify)).statusCode).toBe(201);
  });

  it('[T15] the default limit is 10 lanes per address in 10 minutes', async () => {
    const { fastify, scheduler } = await startApp();
    for (let lane = 0; lane < 10; lane += 1) {
      expect((await requestLane(fastify)).statusCode).toBe(201);
    }
    expect((await requestLane(fastify)).statusCode).toBe(429);
    expect((await requestLane(fastify, { remoteAddress: ADDRESS_B })).statusCode).toBe(201);
    scheduler.advanceBy(10 * MINUTE);
    expect((await requestLane(fastify)).statusCode).toBe(201);
  });
});

describe('[T01] an idle lane in the whole app', () => {
  it('[T01] the warning reaches the lane at 28 minutes and the lane is closed at 30 (EC-PAIR-28, EC-PAIR-31)', async () => {
    const { fastify, services, scheduler } = await startApp();
    const lane = laneOf(await requestLane(fastify));
    const messages: LaneMessage[] = [];
    services.bus.subscribeLane(lane, (message) => {
      messages.push(message);
    });
    scheduler.advanceBy(28 * MINUTE - 1);
    expect(messages).toEqual([]);
    scheduler.advanceBy(1);
    expect(messages).toEqual([{ kind: 'sessionWarning', expiresAt: START_MS + 30 * MINUTE }]);
    scheduler.advanceBy(2 * MINUTE - 1);
    expect(services.store.hasLane(lane)).toBe(true);
    scheduler.advanceBy(1);
    expect(messages.at(-1)).toEqual({ kind: 'laneClosed' });
    expect(services.store.hasLane(lane)).toBe(false);
    expect(services.store.current(lane)).toBeNull();
    expect(services.pairing.laneView(lane)).toBeNull();
  });
});

describe('[T15] what lane requests log', () => {
  it('[T15] no log line carries a cookie value, session ID, MAC, client address or the secret', async () => {
    const { fastify, scheduler, capture } = await startApp({
      env: { LANES_PER_IP_PER_WINDOW: '2' },
    });
    const marker = 'text-of-a-request-body';
    const first = await requestLane(fastify);
    // Later requests carry the first session's cookie, as a browser would.
    const cookie = cookieOf(first);
    const opened = [
      first,
      await requestLane(fastify, { cookie }),
      await requestLane(fastify, { remoteAddress: ADDRESS_B, cookie }),
    ];
    await requestLane(fastify, { cookie });
    await requestLane(fastify, { origin: 'https://evil.example', cookie });
    await requestLane(fastify, { body: `{"note":"${marker}"}`, cookie });
    await requestLane(fastify, { contentType: 'text/plain', body: marker, cookie });
    await requestLane(fastify, { body: `{"note":"${marker}${' '.repeat(2000)}"}`, cookie });
    await requestLane(fastify, { method: 'GET', cookie });
    scheduler.advanceBy(28 * MINUTE);
    scheduler.advanceBy(2 * MINUTE);

    const statuses = capture
      .records()
      .filter((record) => record['msg'] === 'request completed')
      .map((record) => record['statusCode']);
    expect(statuses).toEqual([201, 201, 201, 429, 403, 400, 415, 400, 404]);

    const text = capture.lines.join('');
    // Both client addresses are in the documentation range 2001:db8::/32.
    const secrets = [ADDRESS_A, ADDRESS_B, '2001:db8', TEST_SECRET, marker];
    for (const response of opened) {
      const setCookie = setCookieOf(response);
      const { id, mac } = partsOf(setCookie);
      secrets.push(cookieHeaderOf(setCookie), id, mac);
    }
    for (const secret of secrets) expect(text).not.toContain(secret);
  });
});

describe('[F10] building the lane endpoint', () => {
  it('[F10] registering the lane endpoint draws no random value, starts no timer and writes no log line', async () => {
    const random = countingRandom(71);
    const server = await startLaneServer({ random });
    expect(random.draws()).toBe(0);
    expect(server.scheduler.pendingCount()).toBe(0);
    expect(server.capture.lines).toEqual([]);
  });
});

describe('[T01] lane labels', () => {
  it('[T01] a label is Lane and four digits from 1000 to 9999, and matches the lane label schema', () => {
    const random = countingRandom(81);
    for (let draw = 0; draw < 500; draw += 1) {
      const label = drawLaneLabel(random, () => false);
      expect(label).toMatch(/^Lane [1-9][0-9]{3}$/);
      expect(LaneLabelSchema.safeParse(label).success).toBe(true);
    }
    expect(laneLabelOf(1000)).toBe('Lane 1000');
    expect(laneLabelOf(9999)).toBe('Lane 9999');
  });

  it('[T01] a label in use is drawn again, up to the limit of draws', () => {
    const taken = new Set<string>(['Lane 1000', 'Lane 1001']);
    const values = [0, 1, 0, 2];
    const random = { nextUint32: () => 0, nextInt: () => values.shift() ?? 0 };
    expect(drawLaneLabel(random, (label) => taken.has(label))).toBe('Lane 1002');
    let draws = 0;
    const stuck = {
      nextUint32: () => 0,
      nextInt: () => {
        draws += 1;
        return 0;
      },
    };
    expect(drawLaneLabel(stuck, (label) => taken.has(label))).toBeNull();
    expect(draws).toBe(LANE_LABEL_DRAWS);
  });
});
