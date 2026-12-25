import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../../support/harness.js';
import { signWebhook } from '../../support/mock-relay-caller/index.js';
import { LOCAL_VALUES, localVoiceEnv } from '../voice/voice-call.js';
import {
  UPGRADE_HEADERS,
  blockedOfThePage,
  converse,
  exchange,
  headerProblems,
  written,
  type Conversation,
  type RawAnswer,
  type RawRequest,
} from './t15-support.js';

/*
 * The protective headers of every answer of the server (docs/TRD.md section 14), read from the
 * bytes on the wire. Each case names the status it must have, so an answer that is not the one meant
 * fails for that and is never taken for a protected one.
 */

/** A page as the web build makes it: one module script and one style sheet of its own. */
const PAGE =
  '<!doctype html><html lang="en"><head><title>Register</title>' +
  '<script type="module" crossorigin src="/assets/app.js"></script>' +
  '<link rel="stylesheet" crossorigin href="/assets/app.css"></head><body></body></html>';

const SCRIPT = 'globalThis.started = true;';
/** A file beside the web folder, which the server must never serve. */
const OUTSIDE = 'a file outside the web folder';

let base = '';
let webRoot = '';

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'protected-page-'));
  webRoot = join(base, 'web');
  await mkdir(join(webRoot, 'assets'), { recursive: true });
  await writeFile(join(webRoot, 'index.html'), PAGE);
  await writeFile(join(webRoot, 'assets', 'app.js'), SCRIPT);
  await writeFile(join(webRoot, 'assets', 'app.css'), 'body { margin: 0; }');
  await writeFile(join(base, 'outside.txt'), OUTSIDE);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

afterEach(closeAllTestApps);

interface Site {
  readonly server: TestApp;
  /** The origin and host of the page, as a browser would name them. */
  readonly origin: string;
  readonly host: string;
  readonly secure: boolean;
  readonly accountSid: string;
  readonly signingSecret: string;
}

/** One lane for each address, so that the second request for one is refused. */
const ONE_LANE = { LANES_PER_IP_PER_WINDOW: '1' };

const SITES = {
  async local(): Promise<Site> {
    const env = { ...localVoiceEnv('full'), ...ONE_LANE };
    const server = await createTestApp({ env, webRoot });
    const host = `127.0.0.1:${String(server.port)}`;
    return { server, origin: `http://${host}`, host, secure: false, ...LOCAL_VALUES };
  },
  async production(): Promise<Site> {
    const env = { ...productionSource(), ...ONE_LANE };
    const server = await createTestApp({ env, webRoot });
    const { accountSid, authToken } = PRODUCTION_VALUES;
    const page = { origin: 'https://example.com', host: 'example.com', secure: true };
    return { server, ...page, accountSid, signingSecret: authToken };
  },
};
const MODES = ['local', 'production'] as const;

/** A request with the host of the page, on a connection of its own. */
function send(site: Site, request: Partial<RawRequest> & { target: string }): Promise<RawAnswer> {
  const { headers = [], ...rest } = request;
  const own = [['Host', site.host] as const, ...headers];
  const closing = own.some(([name]) => name === 'Connection')
    ? own
    : [...own, ['Connection', 'close'] as const];
  return exchange(site.server.port, written({ ...rest, headers: closing }));
}

/** A header value no answer may repeat. */
const MARKER = 'zebra-crossing';

type Answer = Conversation['answers'][number];

/**
 * As `send`, but reads the whole answer, its body included. The server must give exactly one, close
 * the connection, and repeat nothing the request brought: neither its marker, nor a method the
 * server does not serve, nor the name of a foreign host.
 */
async function talk(
  site: Site,
  request: Partial<RawRequest> & { target: string },
): Promise<Answer> {
  const { headers = [], ...rest } = request;
  const own = [['Host', site.host] as const, ['X-Marker', MARKER] as const, ...headers];
  const closing = own.some(([name]) => name === 'Connection')
    ? own
    : [...own, ['Connection', 'close'] as const];
  const { text, answers, closed } = await converse(
    site.server.port,
    written({ ...rest, headers: closing }),
  );
  expect(closed, 'the server closed the connection').toBe(true);
  for (const sent of [MARKER, 'TRACE', 'PROPFIND', 'BREW', 'example.org', 'evil.example']) {
    expect(text.toLowerCase()).not.toContain(sent.toLowerCase());
  }
  const [answer, ...more] = answers;
  if (answer === undefined || more.length > 0) throw new Error('expected exactly one answer');
  return answer;
}

const JSON_BODY = ['Content-Type', 'application/json'] as const;

/** A request for a lane, by default one that is taken. */
function lane(site: Site, origin = site.origin, body = '{}'): Promise<RawAnswer> {
  const headers = [['Origin', origin], JSON_BODY] as const;
  return send(site, { method: 'POST', target: '/api/demo/lanes', headers, body });
}

/** An incoming-call webhook, with a correct signature or none. */
function webhook(site: Site, signed: boolean): Promise<RawAnswer> {
  const fields = {
    AccountSid: site.accountSid,
    CallSid: 'CA' + 'a'.repeat(32),
    CallStatus: 'ringing',
    Direction: 'inbound',
    From: '+15005550006',
    To: '+15005550006',
  };
  const url = 'https://example.com/voice/incoming';
  const headers: [string, string][] = [['Content-Type', 'application/x-www-form-urlencoded']];
  if (signed) {
    headers.push(['X-Twilio-Signature', signWebhook(site.signingSecret, url, fields)]);
  }
  const body = new URLSearchParams(fields).toString();
  return send(site, { method: 'POST', target: '/voice/incoming', headers, body });
}

/** Every answer by name, with its status, in the order asked. */
type Answers = Record<string, { readonly status: number; readonly answer: RawAnswer }>;

/** Fails on an answer that is not the one meant, then on one that is not protected. */
function expectProtected(site: Site, answers: Answers): void {
  const got = Object.entries(answers);
  expect(got.map(([name, { answer }]) => `${name}: ${String(answer.status)}`)).toEqual(
    got.map(([name, { status }]) => `${name}: ${String(status)}`),
  );
  // Both modes have a public origin here. A page of it is the server's own too (docs/TRD.md 14).
  const problems = got.map(([name, { answer }]) => [
    name,
    headerProblems(answer, site.host, 'example.com'),
  ]);
  expect(Object.fromEntries(problems)).toEqual(Object.fromEntries(got.map(([name]) => [name, []])));
}

describe.each(MODES)('[T15] protective headers, %s mode', (mode) => {
  it(`[T15] ${mode}: the page and its files carry a strict policy, no sniffing, no framing and a referrer policy`, async () => {
    const site = await SITES[mode]();
    const page = await send(site, { target: '/' });
    const etag = page.headers.find(([name]) => name === 'etag')?.[1] ?? 'none';
    const unchanged = await send(site, { target: '/', headers: [['If-None-Match', etag]] });
    expectProtected(site, {
      'the page': { status: 200, answer: page },
      'the page by its file name': {
        status: 200,
        answer: await send(site, { target: '/index.html' }),
      },
      'the head of the page': {
        status: 200,
        answer: await send(site, { method: 'HEAD', target: '/' }),
      },
      'the page, unchanged': { status: 304, answer: unchanged },
      'the script': { status: 200, answer: await send(site, { target: '/assets/app.js' }) },
      'the style sheet': { status: 200, answer: await send(site, { target: '/assets/app.css' }) },
    });
  });

  it(`[T15] ${mode}: the policy of the page lets it have its own script, style sheet and socket`, async () => {
    const site = await SITES[mode]();
    const page = await send(site, { target: '/' });
    expect(page.headers.map(([name]) => name)).toContain('content-security-policy');
    expect(blockedOfThePage(page, site.host, site.secure)).toEqual([]);
  });

  it(`[T15] ${mode}: a lane opened, each refusal of one, the health check and unknown paths are protected`, async () => {
    const site = await SITES[mode]();
    const other = 'https://evil.example';
    expectProtected(site, {
      'a lane': { status: 201, answer: await lane(site) },
      'a second lane': { status: 429, answer: await lane(site) },
      'a lane for another origin': { status: 403, answer: await lane(site, other) },
      'a lane with a body of its own': {
        status: 400,
        answer: await lane(site, site.origin, '{"lane":"Lane 1234"}'),
      },
      'a lane with a broken body': { status: 400, answer: await lane(site, site.origin, '{') },
      'the health check': { status: 200, answer: await send(site, { target: '/healthz' }) },
      'an unknown path': { status: 404, answer: await send(site, { target: '/nothing/here' }) },
      'an unknown method on a known path': {
        status: 404,
        answer: await send(site, { method: 'DELETE', target: '/healthz' }),
      },
      'the register socket asked for as a page': {
        status: 404,
        answer: await send(site, { target: '/register/events' }),
      },
    });
  });

  it(`[T15] ${mode}: a voice route's answer and its refusal are protected`, async () => {
    const site = await SITES[mode]();
    expectProtected(site, {
      'a signed webhook': { status: 200, answer: await webhook(site, true) },
      'an unsigned webhook': { status: 403, answer: await webhook(site, false) },
    });
  });

  it(`[T15] ${mode}: a URL the framework refuses before routing gets protected answers too`, async () => {
    const site = await SITES[mode]();
    expectProtected(site, {
      'a bad percent escape': { status: 400, answer: await send(site, { target: '/%zz' }) },
      'a bad UTF-8 sequence': { status: 400, answer: await send(site, { target: '/%c0%af' }) },
      'a bad percent escape under a known path': {
        status: 400,
        answer: await send(site, { method: 'POST', target: '/voice/%E0%A4%A', body: '' }),
      },
    });
  });

  it(`[T15] ${mode}: a request the HTTP parser refuses gets a protected answer too`, async () => {
    const site = await SITES[mode]();
    const { port } = site.server;
    const long = `/${'a'.repeat(20_000)}`;
    expectProtected(site, {
      'no request at all': { status: 400, answer: await exchange(port, 'nonsense\r\n\r\n') },
      'a request without a host': {
        status: 400,
        answer: await exchange(port, written({ target: '/', headers: [] })),
      },
      'a target too long to read': { status: 431, answer: await send(site, { target: long }) },
    });
  });

  it(`[T15] ${mode}: a refused socket handshake is protected`, async () => {
    const site = await SITES[mode]();
    const upgrade = (target: string, origin: string): Promise<RawAnswer> =>
      send(site, { target, headers: [...UPGRADE_HEADERS, ['Origin', origin]] });
    // The control: the same handshake from the page's own origin is taken.
    expect((await upgrade('/register/events', site.origin)).status).toBe(101);
    expectProtected(site, {
      'the register socket for another origin': {
        status: 403,
        answer: await upgrade('/register/events', 'https://evil.example'),
      },
      'the relay socket without a signature': {
        status: 403,
        answer: await upgrade('/voice/relay', site.origin),
      },
    });
  });

  it(`[T15] ${mode}: a preflight from another origin and OPTIONS * are refused, protected, and give no cross-origin permission`, async () => {
    const site = await SITES[mode]();
    const preflight = await talk(site, {
      method: 'OPTIONS',
      target: '/api/demo/lanes',
      headers: [
        ['Origin', 'https://evil.example'],
        ['Access-Control-Request-Method', 'POST'],
        ['Access-Control-Request-Headers', 'content-type'],
      ],
    });
    const everything = await talk(site, { method: 'OPTIONS', target: '*' });
    expectProtected(site, {
      'a preflight for a lane': { status: 404, answer: preflight },
      'OPTIONS *': { status: 404, answer: everything },
    });
    for (const { headers } of [preflight, everything]) {
      expect(headers.filter(([name]) => name.startsWith('access-control-'))).toEqual([]);
    }
    // The control: the page's own origin, which needs no permission, is given its lane.
    expect((await lane(site)).status).toBe(201);
  });

  it(`[T15] ${mode}: TRACE and methods nobody serves get protected answers that repeat nothing of the request`, async () => {
    const site = await SITES[mode]();
    const by = (method: string): Promise<Answer> => talk(site, { method, target: '/' });
    expectProtected(site, {
      TRACE: { status: 404, answer: await by('TRACE') },
      'a method the server has no route for': { status: 404, answer: await by('PROPFIND') },
      'a method the parser does not know': { status: 400, answer: await by('BREW') },
    });
  });

  it(`[T15] ${mode}: a part of a file, and a part beyond its end, are protected`, async () => {
    const site = await SITES[mode]();
    const part = (range: string): Promise<Answer> =>
      talk(site, { target: '/assets/app.js', headers: [['Range', range]] });
    const inside = await part('bytes=0-9');
    const beyond = await part('bytes=99999-');
    expectProtected(site, {
      'a part inside the file': { status: 206, answer: inside },
      'a part beyond its end': { status: 416, answer: beyond },
    });
    expect(inside.body).toBe(SCRIPT.slice(0, 10));
    expect(beyond.body).toBe('{"error":"Range Not Satisfiable"}');
  });

  it(`[T15] ${mode}: targets that name another host or climb out of the web folder are protected, and nothing outside the folder is served`, async () => {
    const site = await SITES[mode]();
    const foreign = await talk(site, { target: 'http://example.org/' });
    const climbing = [
      '/assets/%2e%2e/%2e%2e/outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '/assets/../../outside.txt',
      '/%2e%2e/outside.txt',
      '/..%5coutside.txt',
    ];
    const answers: Answers = {
      // The path of a whole URL is served by this server, whatever host the URL names.
      'a whole URL of its own': {
        status: 200,
        answer: await talk(site, { target: `${site.origin}/` }),
      },
      'a whole URL of another host': { status: 200, answer: foreign },
      'a path that begins like a host': {
        status: 404,
        answer: await talk(site, { target: '//example.org/' }),
      },
    };
    expect(foreign.body).toBe(PAGE);
    // The file the climbing paths are after is there to be found.
    expect(await readFile(join(webRoot, '..', 'outside.txt'), 'utf8')).toBe(OUTSIDE);
    for (const target of climbing) {
      const answer = await talk(site, { target });
      expect(answer.body, target).toBe('{"error":"Not Found"}');
      answers[target] = { status: 404, answer };
    }
    expectProtected(site, answers);
  });

  it(`[T15] ${mode}: HTTP/1.0 without a Host is served, protected`, async () => {
    const site = await SITES[mode]();
    const { answers, closed } = await converse(site.server.port, 'GET /healthz HTTP/1.0\r\n\r\n');
    expect(closed).toBe(true);
    expect(answers.map(({ body }) => body)).toEqual(['{"ok":true}']);
    const [answer] = answers;
    if (answer === undefined) throw new Error('expected an answer');
    expectProtected(site, { 'the health check': { status: 200, answer } });
  });

  it(`[T15] ${mode}: bytes that are no request, sent behind a valid one, are refused after its answer, and both answers are protected`, async () => {
    const site = await SITES[mode]();
    const valid = written({ target: '/healthz', headers: [['Host', site.host]] });
    const { text, answers, closed } = await converse(
      site.server.port,
      `${valid}${MARKER} nonsense\r\n\r\n`,
    );
    expect(closed).toBe(true);
    expect(text).not.toContain(MARKER);
    expect(answers.map(({ body }) => body)).toEqual(['{"ok":true}', '{"error":"Bad Request"}']);
    const [first, second] = answers;
    if (first === undefined || second === undefined) throw new Error('expected two answers');
    expectProtected(site, {
      'the valid request': { status: 200, answer: first },
      'the bytes behind it': { status: 400, answer: second },
    });
  });

  it(`[T15] ${mode}: an upgrade to something that is not a WebSocket is refused, protected`, async () => {
    const site = await SITES[mode]();
    const upgrade = (target: string): Promise<Answer> =>
      talk(site, {
        target,
        headers: [
          ['Origin', site.origin],
          ['Connection', 'Upgrade'],
          ['Upgrade', 'h2c'],
        ],
      });
    expectProtected(site, {
      'on the register socket': { status: 400, answer: await upgrade('/register/events') },
      'on the relay socket, unsigned': { status: 403, answer: await upgrade('/voice/relay') },
      'on the page': { status: 404, answer: await upgrade('/') },
    });
  });

  it(`[T15] ${mode}: CONNECT is given no answer at all: the server closes the connection and goes on serving`, async () => {
    const site = await SITES[mode]();
    const target = 'example.org:443';
    const asked = written({ method: 'CONNECT', target, headers: [['Host', target]] });
    expect(await converse(site.server.port, asked)).toEqual({
      text: '',
      answers: [],
      closed: true,
    });
    expect((await send(site, { target: '/healthz' })).status).toBe(200);
  });
});

describe('[T15] the header check of these tests', () => {
  const HOST = 'example.com';
  const GOOD = "default-src 'self'; object-src 'none'; frame-ancestors 'none'";
  const answer = (policy: string | null, more: Record<string, string> = {}): RawAnswer => ({
    status: 200,
    headers: Object.entries({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...(policy === null ? {} : { 'content-security-policy': policy }),
      ...more,
    }),
  });

  it('[T15] passes a strict policy that lets the page have its own parts', () => {
    expect(headerProblems(answer(GOOD), HOST)).toEqual([]);
    expect(blockedOfThePage(answer(GOOD), HOST, true)).toEqual([]);
  });

  it.each([
    ['no policy', null, '0 content security policies'],
    ['inline scripts', `${GOOD}; script-src 'self' 'unsafe-inline'`, 'scripts allowed from'],
    ['eval', `${GOOD}; script-src 'self' 'unsafe-eval'`, 'scripts allowed from'],
    ['inline handlers', `${GOOD}; script-src-attr 'unsafe-inline'`, 'scripts allowed from'],
    ['a foreign script', `${GOOD}; script-src https://cdn.example`, 'scripts allowed from'],
    ['any https script', `${GOOD}; script-src https:`, 'scripts allowed from'],
    ['no word on scripts', "object-src 'none'; frame-ancestors 'none'", 'any scripts allowed'],
    ['any socket', `${GOOD}; connect-src 'self' wss:`, 'connections allowed from wss:'],
    [
      'a foreign socket',
      `${GOOD}; connect-src wss://evil.example`,
      'connections allowed from wss://evil.example',
    ],
    ['plugins', "default-src 'self'; frame-ancestors 'none'", 'plugin content allowed'],
    ['framing', "default-src 'self'; object-src 'none'", 'framing allowed'],
  ])('[T15] fails a policy with %s', (_what, policy, problem) => {
    expect(headerProblems(answer(policy), HOST).join('; ')).toContain(problem);
  });

  it('[T15] fails an answer without the other headers, and a policy that blocks the page', () => {
    const loose = { 'x-content-type-options': 'none', 'referrer-policy': 'unsafe-url' };
    expect(headerProblems(answer(GOOD, loose), HOST)).toEqual([
      'sniffing allowed',
      'no strict referrer policy',
    ]);
    expect(blockedOfThePage(answer("default-src 'none'"), HOST, true)).toEqual([
      'its script',
      'its style sheet',
      'its socket',
    ]);
  });
});
