import { formatConfigIssues, loadConfig } from '@hear-my-cart/server/config';
import { startServer } from '@hear-my-cart/server/app';
import { createLineCapture } from '@hear-my-cart/server/logging';
import type { InjectOptions } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ADDRESS_A,
  ADDRESS_B,
  LOCAL_HOST,
  LOCAL_ORIGIN,
} from '../../../apps/server/src/register/http/test-support.js';
import {
  attemptUpgrade,
  finish,
  noteSecret,
  openLane,
  startWorld,
  type RegisterWorld,
} from '../../../apps/server/src/register/ws/test-support.js';
import { productionSource } from '../../support/environments.js';
import { signHandshake, signWebhook } from '../../support/mock-relay-caller/index.js';
import { LOCAL_VALUES, RELAY_URL, localVoiceEnv } from '../voice/voice-call.js';
import { postLane } from './t15-support.js';

/*
 * What the server believes of a request that says it came through a proxy. By default nothing. With
 * TRUSTED_PROXY_COUNT it takes the client address the trusted proxies wrote, and never the host or
 * the scheme. `finish` also checks after each test that no address used here reached the log.
 */

afterEach(finish);

/** Addresses of the documentation ranges, so that no real host is named. */
const CLIENT_A = '198.51.100.1';
const CLIENT_B = '198.51.100.2';
const NEAR_PROXY = '192.0.2.40';
/** An address the client itself wrote, another one for each attempt. */
const forged = (attempt: number): string => `203.0.113.${String(attempt + 1)}`;

/** The app with this many trusted proxies; null leaves the setting out. */
async function worldWith(
  proxies: number | null,
  env: Readonly<Record<string, string>> = {},
): Promise<RegisterWorld> {
  const setting = proxies === null ? {} : { TRUSTED_PROXY_COUNT: String(proxies) };
  const world = await startWorld({ env: { ...env, ...setting } });
  for (const address of [ADDRESS_A, ADDRESS_B, CLIENT_A, CLIENT_B, NEAR_PROXY, '203.0.113.']) {
    noteSecret(address);
  }
  return world;
}

type Headers = NonNullable<InjectOptions['headers']>;

/** Asks for a lane over a connection from this address, and gives the status. */
async function askFrom(
  world: RegisterWorld,
  remoteAddress: string,
  headers: Headers = {},
): Promise<number> {
  const page = { origin: LOCAL_ORIGIN, host: LOCAL_HOST };
  return (await postLane(world.fastify, { remoteAddress, ...page, headers })).statusCode;
}

/** Asks `times` times, one after the other, and gives every status. */
async function askTimes(
  times: number,
  ask: (attempt: number) => Promise<number>,
): Promise<number[]> {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < times; attempt += 1) statuses.push(await ask(attempt));
  return statuses;
}

/** `count` lanes, then refusals. */
const lanesThenRefusals = (count: number, refusals: number): number[] => [
  ...Array.from({ length: count }, () => 201),
  ...Array.from({ length: refusals }, () => 429),
];

describe('[T15] the lane limit with no trusted proxy', () => {
  it.each([
    ['left out', null],
    ['set to 0', 0],
  ])(
    '[T15] with the setting %s, the eleventh lane of a connection address is refused whatever a forwarded header says (EC-PAIR-27)',
    async (_how, proxies) => {
      const world = await worldWith(proxies);
      const headers: ((attempt: number) => Headers)[] = [
        (attempt) => ({ 'x-forwarded-for': forged(attempt) }),
        (attempt) => ({ 'x-forwarded-for': `${forged(attempt)}, ${forged(attempt + 50)}` }),
        (attempt) => ({ forwarded: `for=${forged(attempt)}` }),
        (attempt) => ({ 'x-real-ip': forged(attempt) }),
      ];
      const statuses = await askTimes(14, (attempt) =>
        askFrom(world, ADDRESS_A, headers[attempt % headers.length]?.(attempt)),
      );
      expect(statuses).toEqual(lanesThenRefusals(10, 4));
      // The control: another connection address has its own limit, even when it names the first.
      expect(await askFrom(world, ADDRESS_B, { 'x-forwarded-for': ADDRESS_A })).toBe(201);
    },
  );
});

describe('[T15] the lane limit behind trusted proxies', () => {
  const TWO_LANES = { LANES_PER_IP_PER_WINDOW: '2' };

  it('[T15] behind one, two forwarded clients have a limit each', async () => {
    const world = await worldWith(1, TWO_LANES);
    const ask = (client: string): Promise<number[]> =>
      askTimes(3, () => askFrom(world, ADDRESS_A, { 'x-forwarded-for': client }));
    expect(await ask(CLIENT_A)).toEqual(lanesThenRefusals(2, 1));
    expect(await ask(CLIENT_B)).toEqual(lanesThenRefusals(2, 1));
  });

  it.each([
    ['in the same header line', (from: string, client: string) => `${from}, ${client}`],
    ['in a header line of its own', (from: string, client: string) => [from, client]],
    [
      'as a chain that ends in a loopback address',
      (from: string, client: string) => `${from}, 127.0.0.1, ${client}`,
    ],
  ])(
    '[T15] behind one, an address the client put in front %s wins no more lanes',
    async (_where, chain) => {
      const world = await worldWith(1, TWO_LANES);
      const ask = (client: string): Promise<number[]> =>
        askTimes(4, (attempt) =>
          askFrom(world, ADDRESS_A, { 'x-forwarded-for': chain(forged(attempt), client) }),
        );
      expect(await ask(CLIENT_A)).toEqual(lanesThenRefusals(2, 2));
      // The control: with the same words in front, another client still has its lanes.
      expect(await ask(CLIENT_B)).toEqual(lanesThenRefusals(2, 2));
    },
  );

  it('[T15] behind two, the client is the address before the last one, and what stands in front of it is not taken', async () => {
    const world = await worldWith(2, TWO_LANES);
    const ask = (client: string): Promise<number[]> =>
      askTimes(4, (attempt) =>
        askFrom(world, ADDRESS_A, {
          'x-forwarded-for': `${forged(attempt)}, ${client}, ${NEAR_PROXY}`,
        }),
      );
    expect(await ask(CLIENT_A)).toEqual(lanesThenRefusals(2, 2));
    expect(await ask(CLIENT_B)).toEqual(lanesThenRefusals(2, 2));
  });

  it('[T15] behind one, no other header names the client: the connection address counts', async () => {
    const world = await worldWith(1, TWO_LANES);
    const statuses = await askTimes(4, (attempt) =>
      askFrom(world, ADDRESS_A, {
        forwarded: `for=${forged(attempt)}`,
        'x-real-ip': forged(attempt),
      }),
    );
    expect(statuses).toEqual(lanesThenRefusals(2, 2));
    expect(await askFrom(world, ADDRESS_B)).toBe(201);
  });
});

/** What a request through a proxy may claim about the page it is for. */
const claims = (host: string, scheme: string): Record<string, string> => ({
  'x-forwarded-for': CLIENT_A,
  'x-forwarded-host': host,
  'x-forwarded-proto': scheme,
  forwarded: `for=${CLIENT_A};host=${host};proto=${scheme}`,
});

describe.each([0, 1])('[T15] a forged forwarded host or scheme, %i trusted proxies', (proxies) => {
  it(`[T15] ${String(proxies)}: a page of another origin opens no lane by naming its own host, and the server's own page is not refused for one`, async () => {
    const local = await worldWith(proxies);
    const evil = claims('localhost:4999', 'http');
    const ask = async (
      world: RegisterWorld,
      origin: string,
      host: string,
      headers: Record<string, string>,
    ): Promise<number> =>
      (await postLane(world.fastify, { remoteAddress: ADDRESS_A, origin, host, headers }))
        .statusCode;
    expect(await ask(local, 'http://localhost:4999', LOCAL_HOST, evil)).toBe(403);
    expect(await ask(local, LOCAL_ORIGIN, LOCAL_HOST, evil)).toBe(201);

    const production = await worldWith(proxies, productionSource());
    const foreign = claims('evil.example', 'https');
    expect(await ask(production, 'https://evil.example', 'example.com', foreign)).toBe(403);
    expect(await ask(production, 'https://example.com', 'example.com', foreign)).toBe(201);
    // The public origin over plain http is another origin, whatever the header says of the scheme.
    const plain = claims('example.com', 'http');
    expect(await ask(production, 'http://example.com', 'example.com', plain)).toBe(403);
  });

  it(`[T15] ${String(proxies)}: a page of another origin opens no register socket by naming its own host, and the server's own page is not refused for one`, async () => {
    for (const env of [{}, productionSource()]) {
      const world = await worldWith(proxies, env);
      const { cookie } = await openLane(world);
      const forgedHeaders = claims('evil.example', 'https');
      const other = { host: world.host, cookie, origin: 'https://evil.example', ...forgedHeaders };
      expect(await attemptUpgrade(world, other)).toMatchObject({ upgraded: false, status: 403 });
      const own = { ...other, origin: world.origin };
      expect(await attemptUpgrade(world, own)).toMatchObject({ upgraded: true, status: 101 });
    }
  });

  it(`[T15] ${String(proxies)}: a webhook is judged by the public URL: signed over it is taken, signed over the forwarded one is refused (EC-SEC-05)`, async () => {
    const world = await worldWith(proxies, localVoiceEnv('full'));
    const paths = [
      ['/voice/incoming', { CallStatus: 'ringing', Direction: 'inbound' }],
      ['/voice/status', { CallStatus: 'completed' }],
    ] as const;
    for (const [path, extra] of paths) {
      const fields: Record<string, string> = {
        AccountSid: LOCAL_VALUES.accountSid,
        CallSid: 'CA' + 'a'.repeat(32),
        From: '+15005550006',
        To: '+15005550006',
        ...extra,
      };
      const post = async (signedUrl: string): Promise<number> => {
        const response = await world.fastify.inject({
          method: 'POST',
          url: path,
          remoteAddress: ADDRESS_A,
          headers: {
            host: 'evil.example',
            ...claims('evil.example', 'http'),
            'content-type': 'application/x-www-form-urlencoded',
            'x-twilio-signature': signWebhook(LOCAL_VALUES.signingSecret, signedUrl, fields),
          },
          payload: new URLSearchParams(fields).toString(),
        });
        return response.statusCode;
      };
      expect(await post(`http://evil.example${path}`), path).toBe(403);
      expect(await post(`https://evil.example${path}`), path).toBe(403);
      expect(await post(`https://example.com${path}`), path).toBe(200);
    }
  });

  it(`[T15] ${String(proxies)}: the relay handshake is judged by the public URL too`, async () => {
    const world = await worldWith(proxies, localVoiceEnv('full'));
    const shake = async (signedUrl: string): Promise<number> => {
      const headers = {
        host: 'evil.example',
        ...claims('evil.example', 'https'),
        'x-twilio-signature': signHandshake(LOCAL_VALUES.signingSecret, signedUrl),
      };
      return (await attemptUpgrade(world, headers, '/voice/relay')).status;
    };
    expect(await shake('wss://evil.example/voice/relay')).toBe(403);
    expect(await shake('https://evil.example/voice/relay')).toBe(403);
    expect(await shake(RELAY_URL)).toBe(101);
  });
});

describe('[T15] the value of the proxy setting', () => {
  const KEY = 'TRUSTED_PROXY_COUNT';
  const REFUSED = ['-1', '-0', '11', '100', '1.5', '1e1', '0x2', '+3', '02', 'many', 'true'];

  it.each(REFUSED)(
    '[T15] %s is refused, and the message names the key and not the value',
    (value) => {
      const loaded = loadConfig({ [KEY]: value });
      if (loaded.ok) throw new Error('the value was taken');
      const lines = formatConfigIssues(loaded.issues);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.startsWith(`${KEY}: `)).toBe(true);
      expect(lines[0]?.slice(KEY.length + 2)).not.toContain(value);
    },
  );

  it('[T15] a server given a refused value does not start, in either mode; 10 and 0 are taken', async () => {
    const start = async (value: string, env: Record<string, string>): Promise<[number, string]> => {
      const written: string[] = [];
      const server = await startServer({
        env: { ...env, [KEY]: value },
        stderr: { write: (text: string) => void written.push(text) },
        destination: createLineCapture().destination,
        listen: { port: 0, host: '127.0.0.1' },
        webRoot: null,
      });
      await server.stop();
      return [server.exitCode, written.join('')];
    };
    for (const env of [{}, productionSource()]) {
      const [code, words] = await start('77', env);
      expect(code).toBe(1);
      expect(words).toContain(KEY);
      expect(words).not.toContain('77');
      expect(await start('10', env)).toEqual([0, '']);
      expect(await start('0', env)).toEqual([0, '']);
    }
  });
});
