import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEMO_LANES_PATH, REGISTER_EVENTS_PATH, type EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import type { InjectOptions } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { buildApp, type App } from '../../app.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import { START_MS, configFrom, productionSource } from '../session/test-support.js';
import { securityHeadersFor, type SecurityHeaders } from './index.js';

/*
 * The security headers (docs/TRD.md section 14; docs/TEST_PLAN.md, T15): what they say, and that
 * every kind of answer the server gives carries all of them, those given before routing included.
 */

const PAGE = '<!doctype html><title>Register test page</title>';
const PUBLIC_ORIGIN = 'https://example.com';
const LOCAL_ORIGIN = 'http://localhost:3000';
const FORM_TYPE = 'application/x-www-form-urlencoded';

/** The policy of the page without a public origin, one directive each. */
const LOCAL_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
];

let base = '';
let webRoot = '';
const open: App[] = [];

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'security-headers-'));
  webRoot = join(base, 'web');
  await mkdir(join(webRoot, 'assets'), { recursive: true });
  await writeFile(join(webRoot, 'index.html'), PAGE);
  await writeFile(join(webRoot, 'assets', 'app.js'), 'globalThis.registerAsset = true;');
  await writeFile(join(webRoot, 'assets', 'app.css'), 'body { margin: 0; }');
});

afterAll(async () => {
  if (base !== '') await rm(base, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
});

interface Started {
  readonly app: App;
  readonly headers: SecurityHeaders;
  readonly capture: LineCapture;
}

/** The real app over a small built page. */
async function start(env: EnvSource, random?: RandomSource): Promise<Started> {
  const config = configFrom(env);
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const app = await buildApp({
    config,
    logger: createLogger({ level: 'trace', destination: capture.destination }),
    clock: scheduler,
    scheduler,
    random: random ?? createSeededRandom(7),
    webRoot,
  });
  open.push(app);
  return { app, headers: securityHeadersFor(config), capture };
}

/** The signature of a webhook: an HMAC over the URL and each field, computed apart from the app. */
function signed(url: string, fields: Readonly<Record<string, string>>): InjectOptions {
  let data = url;
  for (const key of Object.keys(fields).sort()) data += `${key}${fields[key] ?? ''}`;
  const signature = createHmac('sha1', productionSource().TWILIO_AUTH_TOKEN ?? '')
    .update(data, 'utf8')
    .digest('base64');
  return {
    method: 'POST',
    url: new URL(url).pathname,
    headers: { 'content-type': FORM_TYPE, 'x-twilio-signature': signature },
    payload: new URLSearchParams(Object.entries(fields)).toString(),
  };
}

const incomingCall = (): InjectOptions =>
  signed(`${PUBLIC_ORIGIN}/voice/incoming`, {
    AccountSid: 'AC' + 'f'.repeat(32),
    CallSid: 'CA' + 'a'.repeat(32),
    From: '+14155550100',
    To: '+15005550006',
    CallStatus: 'ringing',
  });

/** What came back on a plain TCP connection that carried `text`. */
interface RawAnswer {
  readonly status: number;
  /** Lower-case header names; a header that is there twice has both values. */
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

/** Reads one answer; anything the connection carried after it stays in `body`. */
function parseAnswer(text: string): RawAnswer {
  const [head = '', ...rest] = text.split('\r\n\r\n');
  const [statusLine = '', ...lines] = head.split('\r\n');
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name) ?? ''} & ${value}` : value);
  }
  const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(statusLine)?.[1] ?? 0);
  return { status, headers, body: rest.join('\r\n\r\n') };
}

/**
 * Sends `text` on a connection of its own, and `rest()` after it when that is given, and reads the
 * answer once the server has closed the connection.
 */
function rawExchange(port: number, text: string, rest?: () => string): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    const limit = setTimeout(() => {
      socket.destroy();
      reject(new Error('the server still holds the connection'));
    }, 5_000);
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    // A reset ends the connection too; the close event follows it.
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(limit);
      resolve(parseAnswer(Buffer.concat(chunks).toString('latin1')));
    });
    socket.write(text);
    // Long enough after the first part for the server to have read that alone.
    if (rest !== undefined) setTimeout(() => socket.write(rest()), 100);
  });
}

const request = (...lines: string[]): string => [...lines, '', ''].join('\r\n');

function expectAll(headers: SecurityHeaders, valueOf: (name: string) => unknown, of: string): void {
  expect(Object.keys(headers).length).toBeGreaterThan(6);
  for (const [name, value] of Object.entries(headers)) {
    expect(valueOf(name), `${of}: ${name}`).toBe(value);
  }
}

describe('[T15] what the security headers say', () => {
  it('[T15] the policy allows this server’s own script, stylesheet and connections, and nothing else', () => {
    const local = securityHeadersFor(configFrom({}));
    expect(local['content-security-policy']?.split('; ')).toEqual(LOCAL_POLICY);
    const production = securityHeadersFor(configFrom(productionSource()));
    expect(production['content-security-policy']?.split('; ')).toEqual(
      LOCAL_POLICY.map((directive) =>
        directive === "connect-src 'self'" ? "connect-src 'self' wss://example.com" : directive,
      ),
    );
    const tunnel = securityHeadersFor(configFrom({ PUBLIC_BASE_URL: 'http://localhost:3000/' }));
    expect(tunnel['content-security-policy']).toContain("connect-src 'self' ws://localhost:3000;");
    for (const headers of [local, production, tunnel]) {
      expect(headers['content-security-policy']).not.toMatch(/unsafe|\*|https?:|data:|blob:/);
    }
  });

  it('[T15] the page is never framed, sniffed, or given a device, and its address stays on this server', () => {
    for (const env of [{}, productionSource()]) {
      expect(securityHeadersFor(configFrom(env))).toMatchObject({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        // `no-referrer` would turn the origin of the page's own lane request into `null`.
        'referrer-policy': 'same-origin',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-resource-policy': 'same-origin',
      });
      const features = securityHeadersFor(configFrom(env))['permissions-policy'] ?? '';
      for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) {
        expect(features.split(', ')).toContain(`${feature}=()`);
      }
      // The page plays a chime.
      expect(features).not.toContain('autoplay');
    }
  });

  it('[T15] only production, whose public URL is https, tells a browser to stay on https', () => {
    expect(securityHeadersFor(configFrom({}))).not.toHaveProperty('strict-transport-security');
    expect(securityHeadersFor(configFrom({ PUBLIC_BASE_URL: PUBLIC_ORIGIN }))).not.toHaveProperty(
      'strict-transport-security',
    );
    expect(securityHeadersFor(configFrom(productionSource()))).toMatchObject({
      'strict-transport-security': 'max-age=31536000',
    });
  });

  it('[T15] no header holds a secret of the configuration', () => {
    const source = productionSource();
    const text = JSON.stringify(securityHeadersFor(configFrom(source)));
    for (const [key, value] of Object.entries(source)) {
      if (key !== 'APP_MODE' && key !== 'PUBLIC_BASE_URL') expect(text, key).not.toContain(value);
    }
  });
});

describe('[T15] every answer carries the security headers', () => {
  const lane = (headers: Record<string, string>, payload = '{}'): InjectOptions => ({
    method: 'POST',
    url: DEMO_LANES_PATH,
    headers: { 'content-type': 'application/json', ...headers },
    payload,
  });

  /** One request for each kind of answer: what it is, the request, and the status it gets. */
  const routed = (origin: string): readonly [string, InjectOptions, number][] => {
    const own = { origin, host: new URL(origin).host };
    return [
      ['the page', { url: '/' }, 200],
      ['the page, HEAD', { method: 'HEAD', url: '/' }, 200],
      ['the script', { url: '/assets/app.js' }, 200],
      ['the stylesheet', { url: '/assets/app.css' }, 200],
      ['the health check', { url: '/healthz' }, 200],
      ['a path with no route', { url: '/nothing-here' }, 404],
      ['a method with no route', { method: 'DELETE', url: '/healthz' }, 404],
      ['a malformed address, which is refused before routing', { url: '/%E0%A4%A' }, 400],
      ['a new lane', lane(own), 201],
      ['a lane for another origin', lane({ ...own, origin: 'https://example.org' }), 403],
      ['a lane from a form', lane({ ...own, 'content-type': FORM_TYPE }, 'a=b'), 415],
      ['a lane with a field', lane(own, '{"lane":"Lane 1000"}'), 400],
      ['a lane from text that is not JSON', lane(own, '{'), 400],
      ['the register socket without an upgrade', { url: REGISTER_EVENTS_PATH }, 404],
      [
        'an unsigned call webhook',
        { method: 'POST', url: '/voice/incoming', headers: { 'content-type': FORM_TYPE } },
        403,
      ],
      ['the relay without an upgrade', { url: '/voice/relay' }, 404],
    ];
  };

  it.each([
    ['local', {}, LOCAL_ORIGIN],
    ['production', productionSource(), PUBLIC_ORIGIN],
  ] as const)(
    '[T15] in %s mode: the page, its files, refusals, not-found and error answers',
    async (_mode, env, origin) => {
      const { app, headers } = await start(env);
      for (const [name, options, status] of routed(origin)) {
        const response = await app.fastify.inject(options);
        expect(response.statusCode, name).toBe(status);
        expectAll(headers, (header) => response.headers[header], name);
      }
    },
  );

  it('[T15] voice markup keeps its type and body, with the headers', async () => {
    const { app, headers } = await start(productionSource());
    const response = await app.fastify.inject(incomingCall());
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/xml; charset=utf-8');
    expect(response.body).toContain('wss://example.com/voice/relay');
    expectAll(headers, (name) => response.headers[name], 'voice markup');
  });

  it('[T15] an answer without content because nothing changed, a refusal by the lane limit and a failure inside a route', async () => {
    const { app, headers } = await start({ LANES_PER_IP_PER_WINDOW: '1' });
    const page = await app.fastify.inject({ url: '/' });
    const unchanged = await app.fastify.inject({
      url: '/',
      headers: { 'if-none-match': String(page.headers.etag) },
    });
    expect(unchanged.statusCode).toBe(304);
    expectAll(headers, (name) => unchanged.headers[name], '304');

    const asked = lane({ origin: LOCAL_ORIGIN, host: 'localhost:3000' });
    expect((await app.fastify.inject(asked)).statusCode).toBe(201);
    const limited = await app.fastify.inject(asked);
    expect(limited.statusCode).toBe(429);
    expectAll(headers, (name) => limited.headers[name], '429');

    const broken: RandomSource = {
      nextUint32: () => {
        throw new Error('no random value');
      },
      nextInt: () => {
        throw new Error('no random value');
      },
    };
    const failing = await start({}, broken);
    const failed = await failing.app.fastify.inject(asked);
    expect(failed.statusCode).toBe(500);
    expect(failed.body).toBe('{"error":"Internal Server Error"}');
    expectAll(headers, (name) => failed.headers[name], '500');
  });

  it('[T15] on the wire: each header is there once, and an answer the HTTP server gives by itself has them too', async () => {
    const { app, headers } = await start(productionSource());
    const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
    const close = 'Connection: close';
    const cases: readonly [string, string, number][] = [
      ['the page', request('GET / HTTP/1.1', 'Host: example.com', close), 200],
      ['a malformed address', request('GET /%E0%A4%A HTTP/1.1', 'Host: example.com', close), 400],
      ['a request without a host', request('GET / HTTP/1.1'), 400],
      [
        'an unknown expectation',
        request('GET / HTTP/1.1', 'Host: example.com', 'Expect: something', close),
        417,
      ],
      ['bytes that are no request', request('NOT A REQUEST'), 400],
      [
        'headers over the limit',
        request('GET / HTTP/1.1', 'Host: example.com', `X-Long: ${'x'.repeat(64 * 1024)}`),
        431,
      ],
    ];
    for (const [name, text, status] of cases) {
      const answer = await rawExchange(port, text);
      expect(answer.status, name).toBe(status);
      expectAll(headers, (header) => answer.headers.get(header), name);
      expect(answer.body, name).not.toMatch(/something|NOT A|xxx|%E0/);
    }
  });

  it('[T15] a request that arrives on an open connection while the app closes is answered with them', async () => {
    const { app, headers } = await start({});
    const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
    // A request that is not yet whole keeps its connection open while the app starts to close.
    const first = [
      `POST ${DEMO_LANES_PATH} HTTP/1.1`,
      'Host: example.com',
      'Content-Type: application/json',
      'Content-Length: 2',
      '',
      '{',
    ].join('\r\n');
    let closing: Promise<void> = Promise.resolve();
    const answers = await rawExchange(port, first, () => {
      closing = app.close();
      return `}${request('GET /healthz HTTP/1.1', 'Host: example.com')}`;
    });
    const last = parseAnswer(answers.body.slice(answers.body.lastIndexOf('HTTP/1.1 ')));
    expect(last.status).toBe(503);
    expectAll(headers, (name) => last.headers.get(name), '503');
    await closing;
  });

  it('[T15] a refused upgrade carries them: by a path, by a route’s own check, before routing and by the socket library', async () => {
    const { app, headers } = await start({});
    const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
    const upgrade = (path: string, ...more: string[]): string =>
      request(
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        ...more,
      );
    const handshake = ['Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${'A'.repeat(22)}==`];
    const cases: readonly [string, string, number][] = [
      ['no route', upgrade('/nothing-here', ...handshake), 404],
      ['a route that serves no socket', upgrade('/healthz', ...handshake), 404],
      ['the register socket without an origin', upgrade(REGISTER_EVENTS_PATH, ...handshake), 403],
      ['the relay without a signature', upgrade('/voice/relay', ...handshake), 403],
      ['a malformed address', upgrade('/%E0%A4%A', ...handshake), 400],
    ];
    for (const [name, text, status] of cases) {
      const answer = await rawExchange(port, text);
      expect(answer.status, name).toBe(status);
      expectAll(headers, (header) => answer.headers.get(header), name);
    }

    // The library refuses only after the route's own check, so these come from the page's origin.
    const origin = `http://127.0.0.1:${port}`;
    for (const [name, lines] of [
      ['no key', ['Sec-WebSocket-Version: 13']],
      ['an unknown version', ['Sec-WebSocket-Version: 12', handshake[1] ?? '']],
    ] as const) {
      const text = upgrade(REGISTER_EVENTS_PATH, `Origin: ${origin}`, ...lines);
      const answer = await rawExchange(port, text);
      expect(answer.status, name).toBe(400);
      expect(answer.headers.get('sec-websocket-version'), name).toBe('13');
      expect(answer.body, name).toBe('{"error":"Bad Request"}');
      expectAll(headers, (header) => answer.headers.get(header), name);
    }

    // With the whole handshake the same origin gets its socket.
    const socket = new WebSocket(`ws://127.0.0.1:${port}${REGISTER_EVENTS_PATH}`, {
      headers: { origin },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.terminate();
  });

  it('[T15] an answer given before routing leaves no line that repeats what was sent', async () => {
    const { app, capture } = await start(productionSource());
    const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
    const marker = 'quietmarker';
    await rawExchange(port, request(`${marker} / HTTP/1.1`));
    await rawExchange(
      port,
      request(`GET /%E0%A4%A${marker} HTTP/1.1`, 'Host: example.com', 'Connection: close'),
    );
    expect(capture.lines.join('')).not.toContain(marker);
  });
});
