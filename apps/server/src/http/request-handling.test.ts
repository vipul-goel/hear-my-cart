import { createSeededRandom, type Clock } from '@hear-my-cart/domain/kernel';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp, createSystemScheduler, type App } from '../app.js';
import { loadConfig } from '../config/index.js';
import {
  UNMATCHED_ROUTE,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../logging/index.js';
import { createFrameworkErrorHandler, installRequestHandling } from './index.js';

/*
 * Real and injected requests carrying sensitive input go through an app whose logger writes to a
 * capturing destination; the captured lines are then checked. Sensitive values are built at run
 * time. Every app gets a controlled clock, so each request line's duration is known exactly.
 */

const openApps: App[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

/** A clock that never moves: every duration is 0. */
function fixedClock(at = 2 ** 40): Clock {
  return { now: () => at };
}

/** A clock that moves `step` milliseconds each time it is read. */
function steppedClock(step: number): Clock {
  let current = 2 ** 40;
  return {
    now: () => {
      const value = current;
      current += step;
      return value;
    },
  };
}

async function start(clock: Clock): Promise<{ app: App; capture: LineCapture }> {
  const result = loadConfig({});
  if (!result.ok) throw new Error('expected a configuration');
  const capture = createLineCapture();
  const app = await buildApp({
    config: result.config,
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock,
    scheduler: createSystemScheduler(),
    random: createSeededRandom(9),
    webRoot: null,
  });
  openApps.push(app);
  return { app, capture };
}

const code = '48' + '15' + '23';
const phoneGroups = ['415', '555', '01' + '23'];
const phone = '+1' + phoneGroups.join('');
const signature = ['n4ZK', 'jT4h', 'OoUD', 'Z4tA', '3b8b', 'A1f3', 'hjk='].join('');
const sessionId = 'Qm9' + 'xY7_'.repeat(10);
const bearer = ['eyJh', 'bGci', 'OiJI', 'UzI1', 'NiJ9'].join('');

/** A documentation-range address, assembled at run time. */
const forwardedFor = ['203', '0', '113', '9'].join('.');

const sensitiveHeaders = {
  'x-twilio-signature': signature,
  cookie: `hmc_session=${sessionId}`,
  authorization: `Bearer ${bearer}`,
  'x-forwarded-for': forwardedFor,
  'x-client-note': 'quiet-note',
};

/** Fragments no captured line may hold, whatever the request. */
const FORBIDDEN = [
  signature,
  'jT4hOoUD',
  sessionId,
  'hmc_session',
  bearer,
  code,
  phone,
  ...phoneGroups,
  'quietmarker',
  'quiet-note',
  forwardedFor,
  '127.0.0.1',
  'remoteAddress',
  'remotePort',
  'hostname',
  'headers',
  'Route GET',
  // Parts of requested paths that matched no route.
  'unknown',
  'nowhere',
  'lanes',
  '%zz',
  // Part of the call identifier in a webhook's query string.
  'a1b2c3d4',
];

function expectClean(capture: LineCapture): void {
  const raw = capture.lines.join('');
  const withoutTime = capture.textWithoutTime();
  for (const fragment of FORBIDDEN) {
    expect(withoutTime, fragment).not.toContain(fragment);
    if (!/^\d+$/.test(fragment)) expect(raw, fragment).not.toContain(fragment);
  }
  expect(joinSeparatedDigits(withoutTime)).not.toMatch(/\p{Nd}{4,}/u);
}

function requestLines(capture: LineCapture): Record<string, unknown>[] {
  return capture.records().filter((record) => record.msg === 'request completed');
}

const REQUEST_LINE_KEYS = [
  'durationMs',
  'level',
  'method',
  'msg',
  'reqId',
  'route',
  'statusCode',
  'time',
].sort();

describe('[T15] request logs carry no headers, cookies, signatures, query strings, digits or numbers', () => {
  it('[T15] real requests with sensitive input leave only method, route, status and duration', async () => {
    const { app, capture } = await start(fixedClock());
    const { origin } = await app.listen({ port: 0 });

    const health = await fetch(
      `${origin}/healthz?code=${code}&From=${encodeURIComponent(phone)}&token=quietmarker`,
      { headers: sensitiveHeaders },
    );
    expect(await health.text()).toBe('{"ok":true}');

    const unknown = await fetch(`${origin}/unknown/path?token=quietmarker&Digits=${code}`, {
      headers: sensitiveHeaders,
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe('{"error":"Not Found"}');

    const webhookQuery = `CallSid=${'CA' + 'a1b2c3d4'.repeat(4)}`;
    const webhookInit = {
      method: 'POST',
      headers: { ...sensitiveHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: `From=${encodeURIComponent(phone)}&Digits=${code}&To=${encodeURIComponent(phone)}`,
    };
    const unmatchedWebhook = await fetch(`${origin}/voice/nowhere?${webhookQuery}`, webhookInit);
    expect(unmatchedWebhook.status).toBe(404);
    expect(await unmatchedWebhook.text()).toBe('{"error":"Not Found"}');

    // The signed webhook route refuses it: no signing secret is configured.
    const webhook = await fetch(`${origin}/voice/incoming?${webhookQuery}`, webhookInit);
    expect(webhook.status).toBe(403);
    expect(await webhook.text()).toBe('');
    expect(webhook.headers.get('content-type')).toBe('text/plain; charset=utf-8');

    const digitsInPath = await fetch(`${origin}/lanes/${code}`, { headers: sensitiveHeaders });
    expect(digitsInPath.status).toBe(404);
    await digitsInPath.text();

    expectClean(capture);

    const requests = requestLines(capture);
    expect(requests).toHaveLength(5);
    for (const record of requests) {
      expect(Object.keys(record).sort()).toEqual(REQUEST_LINE_KEYS);
      expect(record.durationMs).toBe(0);
    }
    expect(requests.map((record) => record.reqId)).toEqual([
      'reqa',
      'reqb',
      'reqc',
      'reqd',
      'reqe',
    ]);
    expect(requests.map((record) => [record.method, record.route, record.statusCode])).toEqual([
      ['GET', '/healthz', 200],
      ['GET', UNMATCHED_ROUTE, 404],
      ['POST', UNMATCHED_ROUTE, 404],
      ['POST', '/voice/incoming', 403],
      ['GET', UNMATCHED_ROUTE, 404],
    ]);

    const refusals = capture.records().filter((record) => record.msg === 'voice webhook refused');
    expect(refusals).toHaveLength(1);
    expect(Object.keys(refusals[0] ?? {}).sort()).toEqual(
      ['level', 'msg', 'outcome', 'reason', 'time'].sort(),
    );
    expect(refusals[0]).toMatchObject({ outcome: 'refused', reason: 'not-configured' });
  });

  it('[T15] the listening line carries no address or port', async () => {
    const { app, capture } = await start(fixedClock());
    await app.listen({ port: 0 });
    const listening = capture.records().filter((record) => record.msg === 'server listening');
    expect(listening.length).toBeGreaterThan(0);
    expectClean(capture);
    expect(capture.textWithoutTime()).not.toMatch(/http:\/\//);
  });

  it('[T15] injected requests with sensitive input are logged the same way', async () => {
    const { app, capture } = await start(steppedClock(7));
    await app.fastify.inject({
      method: 'GET',
      url: `/nowhere?token=quietmarker&code=${code}`,
      headers: sensitiveHeaders,
    });
    await app.fastify.inject({
      method: 'GET',
      url: `/healthz?From=${encodeURIComponent(phone)}`,
      headers: sensitiveHeaders,
    });
    expectClean(capture);
    const requests = requestLines(capture);
    expect(requests.map((record) => record.route)).toEqual([UNMATCHED_ROUTE, '/healthz']);
    expect(requests.map((record) => record.durationMs)).toEqual([7, 7]);
  });
});

describe('[T15] malformed URLs', () => {
  it('[T15] an injected malformed URL gets the status text only and one unmatched request line', async () => {
    const { app, capture } = await start(steppedClock(5));
    const response = await app.fastify.inject({
      method: 'GET',
      url: '/%zz?token=quietmarker',
      headers: sensitiveHeaders,
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toBe('{"error":"Bad Request"}');
    expectClean(capture);
    const requests = requestLines(capture);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      route: UNMATCHED_ROUTE,
      statusCode: 400,
      durationMs: 5,
    });
    expect(Object.keys(requests[0] ?? {}).sort()).toEqual(REQUEST_LINE_KEYS);
  });

  it('[T15] a real malformed URL gets the status text only and one unmatched request line', async () => {
    const { app, capture } = await start(fixedClock());
    const { origin } = await app.listen({ port: 0 });
    const response = await fetch(`${origin}/%zz?token=quietmarker&code=${code}`, {
      headers: sensitiveHeaders,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('{"error":"Bad Request"}');
    expectClean(capture);
    const requests = requestLines(capture);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      route: UNMATCHED_ROUTE,
      statusCode: 400,
      durationMs: 0,
    });
  });
});

describe('[T15] error replies', () => {
  async function standalone(): Promise<{
    capture: LineCapture;
    inject: (url: string) => Promise<{ statusCode: number; body: string }>;
    close: () => Promise<void>;
  }> {
    const capture = createLineCapture();
    const loggerInstance: FastifyBaseLogger = createLogger({
      level: 'trace',
      destination: capture.destination,
    });
    const clock = steppedClock(3);
    const fastify = Fastify({
      loggerInstance,
      logController: new LogController({ disableRequestLogging: true }),
      frameworkErrors: createFrameworkErrorHandler(clock),
    });
    installRequestHandling(fastify, clock);
    fastify.get('/fails', () => {
      throw new Error(`lane ${code} failed for ${phone} at /x?token=quietmarker`);
    });
    fastify.get('/refuses', () => {
      throw Object.assign(new Error(`bad code ${code}`), { statusCode: 400 });
    });
    const thrown: Record<string, unknown> = {
      null: null,
      undefined: undefined,
      string: `failed at /x?token=quietmarker for ${code}`,
      number: Number(code),
      object: { statusCode: 'not a number', detail: code, token: 'quietmarker' },
    };
    for (const [name, value] of Object.entries(thrown)) {
      fastify.get(`/throws/${name}`, () => {
        throw value;
      });
      fastify.get(`/rejects/${name}`, () => Promise.reject(value as Error));
    }
    await fastify.ready();
    return {
      capture,
      inject: async (url) => {
        const response = await fastify.inject({ method: 'GET', url, headers: sensitiveHeaders });
        return { statusCode: response.statusCode, body: response.body };
      },
      close: () => fastify.close(),
    };
  }

  it('[T15] a server error replies with the status text only and logs the error scrubbed', async () => {
    const server = await standalone();
    const response = await server.inject('/fails');
    expect(response).toEqual({ statusCode: 500, body: '{"error":"Internal Server Error"}' });
    const failure = server.capture.records().find((record) => record.msg === 'request failed');
    expect(failure?.err).toMatchObject({ type: 'Error' });
    expectClean(server.capture);
    const [line] = requestLines(server.capture);
    expect(line).toMatchObject({ route: '/fails', statusCode: 500, durationMs: 3 });
    await server.close();
  });

  it('[T15] a client error replies with the status text only and echoes nothing', async () => {
    const server = await standalone();
    const response = await server.inject('/refuses');
    expect(response).toEqual({ statusCode: 400, body: '{"error":"Bad Request"}' });
    expect(response.body).not.toContain(code);
    expectClean(server.capture);
    expect(requestLines(server.capture)[0]).toMatchObject({ statusCode: 400, durationMs: 3 });
    await server.close();
  });

  it('[T15] a thrown or rejected null, undefined, primitive or plain object is a plain server error', async () => {
    const server = await standalone();
    for (const name of ['null', 'undefined', 'string', 'number', 'object']) {
      for (const kind of ['throws', 'rejects']) {
        const response = await server.inject(`/${kind}/${name}`);
        expect(response, `${kind} ${name}`).toEqual({
          statusCode: 500,
          body: '{"error":"Internal Server Error"}',
        });
      }
    }
    expectClean(server.capture);
    const lines = requestLines(server.capture);
    expect(lines).toHaveLength(10);
    for (const line of lines) expect(line).toMatchObject({ statusCode: 500, durationMs: 3 });
    await server.close();
  });
});
