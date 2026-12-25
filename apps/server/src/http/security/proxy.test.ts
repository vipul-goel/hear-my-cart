import { createHmac } from 'node:crypto';

import { DEMO_LANES_PATH, REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import {
  ADDRESS_A,
  ADDRESS_B,
  LOCAL_HOST,
  LOCAL_ORIGIN,
  PUBLIC_HOST,
  PUBLIC_ORIGIN,
  closeAll,
  startApp,
  type StartedApp,
} from '../../register/http/test-support.js';
import { productionSource } from '../session/test-support.js';

/*
 * The server behind its host's proxy (docs/TRD.md section 14; docs/TEST_PLAN.md, T15): whose
 * address the lane limit counts by, and that no check reads the host or the protocol from a header
 * a client can write. The addresses are from the documentation range.
 */

/** The proxy that connects to the server, and one more in front of it. */
const PROXY = '2001:db8::ff';
const OUTER_PROXY = '2001:db8::fe';
const FORGED = '2001:db8::bad';

const PROXIED_ENVIRONMENTS = ['0', '1'] as const;

afterEach(closeAll);

/** Asks for a lane as the page does, from `peer`, with `X-Forwarded-For` when one is given. */
async function askFrom(
  server: StartedApp,
  peer: string,
  forwardedFor?: string,
  more: Record<string, string> = {},
): Promise<number> {
  const response = await server.fastify.inject({
    method: 'POST',
    url: DEMO_LANES_PATH,
    remoteAddress: peer,
    headers: {
      origin: LOCAL_ORIGIN,
      host: LOCAL_HOST,
      'content-type': 'application/json',
      ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }),
      ...more,
    },
    payload: '{}',
  });
  return response.statusCode;
}

/** The app with a limit of two lanes for each address. */
const limited = (proxies?: string): Promise<StartedApp> =>
  startApp({
    env: {
      LANES_PER_IP_PER_WINDOW: '2',
      ...(proxies === undefined ? {} : { TRUSTED_PROXY_COUNT: proxies }),
    },
  });

describe('[T15] the address the lane limit counts by', () => {
  it.each([undefined, '0'])(
    '[T15] with no trusted proxy (%s) it is the connection’s, whatever a forwarded header says',
    async (proxies) => {
      const server = await limited(proxies);
      expect(await askFrom(server, ADDRESS_A, FORGED)).toBe(201);
      expect(await askFrom(server, ADDRESS_A, ADDRESS_B)).toBe(201);
      // A new forged address each time gives no new allowance.
      expect(await askFrom(server, ADDRESS_A, '2001:db8::1')).toBe(429);
      expect(await askFrom(server, ADDRESS_A, '2001:db8::2, 2001:db8::3')).toBe(429);
      expect(await askFrom(server, ADDRESS_A, undefined, { 'x-real-ip': ADDRESS_B })).toBe(429);
      expect(
        await askFrom(server, ADDRESS_A, undefined, { forwarded: `for="[${ADDRESS_B}]"` }),
      ).toBe(429);
      // Another connection's allowance was not used up by those that named its address.
      expect(await askFrom(server, ADDRESS_B)).toBe(201);
      expect(await askFrom(server, ADDRESS_B)).toBe(201);
    },
  );

  it('[T15] behind one trusted proxy it is the address that proxy saw: two visitors have an allowance each', async () => {
    const server = await limited('1');
    expect(await askFrom(server, PROXY, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, PROXY, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, PROXY, ADDRESS_A)).toBe(429);
    expect(await askFrom(server, PROXY, ADDRESS_B)).toBe(201);
    expect(await askFrom(server, PROXY, ADDRESS_B)).toBe(201);
    expect(await askFrom(server, PROXY, ADDRESS_B)).toBe(429);
  });

  it('[T15] behind one trusted proxy an address the visitor put in front of the chain is not taken', async () => {
    const server = await limited('1');
    // The proxy adds what it saw after whatever the visitor sent.
    expect(await askFrom(server, PROXY, `${FORGED}, ${ADDRESS_A}`)).toBe(201);
    expect(await askFrom(server, PROXY, `2001:db8::1, 2001:db8::2, ${ADDRESS_A}`)).toBe(201);
    expect(await askFrom(server, PROXY, `2001:db8::3, ${ADDRESS_A}`)).toBe(429);
    expect(await askFrom(server, PROXY, `${ADDRESS_B}, ${ADDRESS_A}`)).toBe(429);
    // Nor did the visitor use up the allowance of the addresses it named.
    expect(await askFrom(server, PROXY, ADDRESS_B)).toBe(201);
    expect(await askFrom(server, PROXY, FORGED)).toBe(201);
  });

  it('[T15] behind two trusted proxies it is the address the outer one saw, and still none the visitor wrote', async () => {
    const server = await limited('2');
    expect(await askFrom(server, PROXY, `${ADDRESS_A}, ${OUTER_PROXY}`)).toBe(201);
    expect(await askFrom(server, PROXY, `${FORGED}, ${ADDRESS_A}, ${OUTER_PROXY}`)).toBe(201);
    expect(await askFrom(server, PROXY, `2001:db8::1, ${ADDRESS_A}, ${OUTER_PROXY}`)).toBe(429);
    expect(await askFrom(server, PROXY, `${ADDRESS_B}, ${OUTER_PROXY}`)).toBe(201);
  });

  it('[T15] with one trusted proxy, a request that did not come through it and has no forwarded header is counted by its connection', async () => {
    const server = await limited('1');
    expect(await askFrom(server, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, ADDRESS_A)).toBe(429);
  });

  /*
   * The limit of a setting that is a number: the server cannot tell the proxy from anybody else who
   * connects to it. That is why the port must be reachable through the proxies alone.
   */
  it('[T15] with one trusted proxy, a request that did not come through it but has a forwarded header is counted by the address it wrote', async () => {
    const server = await limited('1');
    expect(await askFrom(server, ADDRESS_A, FORGED)).toBe(201);
    expect(await askFrom(server, ADDRESS_A, FORGED)).toBe(201);
    expect(await askFrom(server, ADDRESS_A, FORGED)).toBe(429);
    // Another address in the header is another allowance, and the connection's own is untouched.
    expect(await askFrom(server, ADDRESS_A, '2001:db8::1')).toBe(201);
    expect(await askFrom(server, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, ADDRESS_A)).toBe(201);
    expect(await askFrom(server, ADDRESS_A)).toBe(429);
  });
});

/** What a client writes to make the server believe it is reached under another name. */
const forgedName = (host: string, protocol: string): Record<string, string> => ({
  'x-forwarded-host': host,
  'x-forwarded-proto': protocol,
  forwarded: `host=${host};proto=${protocol}`,
});

describe('[T15] a forged forwarded host or protocol changes no check', () => {
  const EVIL_HOST = 'other.example.org';
  const EVIL_ORIGIN = `https://${EVIL_HOST}`;

  it.each(PROXIED_ENVIRONMENTS)(
    '[T15] the lane route’s origin rule, with %s trusted proxies',
    async (proxies) => {
      for (const [env, origin, host] of [
        [{}, LOCAL_ORIGIN, LOCAL_HOST],
        [productionSource(), PUBLIC_ORIGIN, PUBLIC_HOST],
      ] as const) {
        const server = await startApp({ env: { ...env, TRUSTED_PROXY_COUNT: proxies } });
        const ask = async (from: string, forged: Record<string, string>): Promise<number> =>
          askFrom(server, PROXY, ADDRESS_A, { origin: from, host, ...forged });
        // Another site's page is refused, also when a header says the server has that site's name.
        expect(await ask(EVIL_ORIGIN, {})).toBe(403);
        expect(await ask(EVIL_ORIGIN, forgedName(EVIL_HOST, 'https'))).toBe(403);
        // The page's own request is served, whatever a header says.
        expect(await ask(origin, forgedName(EVIL_HOST, 'http'))).toBe(201);
        expect(await ask(origin, forgedName(EVIL_HOST, 'https'))).toBe(201);
      }
    },
  );

  it.each(PROXIED_ENVIRONMENTS)(
    '[T15] the register socket’s origin rule, with %s trusted proxies',
    async (proxies) => {
      const server = await startApp({ env: { TRUSTED_PROXY_COUNT: proxies } });
      const { port } = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const own = `http://127.0.0.1:${port}`;
      /** 101 when the upgrade is accepted, otherwise the status of the refusal. */
      const upgradeFrom = (origin: string, forged: Record<string, string>): Promise<number> =>
        new Promise((resolve, reject) => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}${REGISTER_EVENTS_PATH}`, {
            headers: { origin, 'x-forwarded-for': ADDRESS_A, ...forged },
          });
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
      expect(await upgradeFrom(EVIL_ORIGIN, {})).toBe(403);
      expect(await upgradeFrom(EVIL_ORIGIN, forgedName(EVIL_HOST, 'https'))).toBe(403);
      expect(await upgradeFrom(own, forgedName(EVIL_HOST, 'https'))).toBe(101);
    },
  );

  it.each(PROXIED_ENVIRONMENTS)(
    '[T15] the signature of a call webhook, with %s trusted proxies',
    async (proxies) => {
      const source = productionSource();
      const server = await startApp({ env: { ...source, TRUSTED_PROXY_COUNT: proxies } });
      const fields: Readonly<Record<string, string>> = {
        AccountSid: source.TWILIO_ACCOUNT_SID ?? '',
        CallSid: 'CA' + 'a'.repeat(32),
        From: '+14155550100',
        To: source.TWILIO_PHONE_NUMBER ?? '',
        CallStatus: 'ringing',
      };
      /** The webhook, signed as if the server were at `origin`. */
      const call = async (origin: string, forged: Record<string, string>): Promise<number> => {
        let data = `${origin}/voice/incoming`;
        for (const key of Object.keys(fields).sort()) data += `${key}${fields[key] ?? ''}`;
        const signature = createHmac('sha1', source.TWILIO_AUTH_TOKEN ?? '')
          .update(data, 'utf8')
          .digest('base64');
        const response = await server.fastify.inject({
          method: 'POST',
          url: '/voice/incoming',
          remoteAddress: PROXY,
          headers: {
            host: PUBLIC_HOST,
            'content-type': 'application/x-www-form-urlencoded',
            'x-twilio-signature': signature,
            'x-forwarded-for': ADDRESS_A,
            ...forged,
          },
          payload: new URLSearchParams(Object.entries(fields)).toString(),
        });
        return response.statusCode;
      };
      // Signed for the public URL: accepted, whatever a header says.
      expect(await call(PUBLIC_ORIGIN, {})).toBe(200);
      expect(await call(PUBLIC_ORIGIN, forgedName(EVIL_HOST, 'http'))).toBe(200);
      // Signed for another address: refused, also when the headers name that address.
      expect(await call(EVIL_ORIGIN, forgedName(EVIL_HOST, 'https'))).toBe(403);
      expect(await call(`http://${PUBLIC_HOST}`, forgedName(PUBLIC_HOST, 'http'))).toBe(403);
    },
  );
});
