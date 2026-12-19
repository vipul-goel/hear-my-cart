import { connect } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { handshakeRefusalOf, type HandshakeRequest } from './handshake.js';
import { TYPED_CALL_PATH } from './protocol.js';
import {
  DialRefused,
  WORDS,
  closeAll,
  dial,
  recordsOf,
  settle,
  startListening,
  type LiveWorld,
} from './test-support.js';

/*
 * The handshake of a typed call over the real app, with the request line and every header line
 * written by hand: what is refused, and the form that is taken. What the check cannot see is in the
 * comment of `handshakeRefusalOf`; a test below holds that it is so.
 */

afterEach(closeAll);

type HeaderLine = readonly [name: string, value: string];

/** The request line of the terminal's own client. */
const TERMINAL_REQUEST = `GET ${TYPED_CALL_PATH} HTTP/1.1`;

/** The header lines of the terminal's own client, in the order it sends them. */
function terminalHeaders(host: string): HeaderLine[] {
  return [
    ['Sec-WebSocket-Version', '13'],
    ['Sec-WebSocket-Key', Buffer.from('k'.repeat(16)).toString('base64')],
    ['Connection', 'Upgrade'],
    ['Upgrade', 'websocket'],
    ['Host', host],
  ];
}

interface Answer {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

/**
 * Sends one request with exactly this request line and these header lines. Resolves with the whole
 * answer once the server has closed the connection, or with its head as soon as the upgrade was
 * taken.
 */
function upgrade(
  port: number,
  headers: readonly HeaderLine[],
  requestLine = TERMINAL_REQUEST,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    let text = '';
    const socket = connect({ host: '127.0.0.1', port }, () => {
      const lines = headers.map(([name, value]) => `${name}: ${value}`);
      socket.write([requestLine, ...lines, '', ''].join('\r\n'));
    });
    const answer = (): Answer => {
      const [head = '', ...rest] = text.split('\r\n\r\n');
      const [first = '', ...fields] = head.split('\r\n');
      return {
        status: Number(first.split(' ')[1]),
        headers: new Map(
          fields.map((field) => {
            const colon = field.indexOf(':');
            return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()] as const;
          }),
        ),
        body: rest.join('\r\n\r\n'),
      };
    };
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      text += chunk;
      if (text.startsWith('HTTP/1.1 101') && text.includes('\r\n\r\n')) {
        resolve(answer());
        socket.destroy();
      }
    });
    socket.on('close', () => {
      resolve(answer());
    });
    socket.on('error', reject);
  });
}

/** What an accepted call leaves behind, and a refusal must not. */
function traces({ app, scheduler }: LiveWorld) {
  return { sockets: app.fastify.websocketServer.clients.size, timers: scheduler.pendingCount() };
}

/** Refused with the fixed answer: no socket, no call, and one log line that says the reason alone. */
async function expectRefused(
  world: LiveWorld,
  headers: readonly HeaderLine[],
  reason: string,
  requestLine = TERMINAL_REQUEST,
): Promise<void> {
  const before = traces(world);
  const answer = await upgrade(world.port, headers, requestLine);
  expect(answer.status).toBe(403);
  expect(answer.body).toBe('');
  expect(answer.headers.get('content-length')).toBe('0');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('connection')).toBe('close');
  expect(answer.headers.has('upgrade')).toBe(false);
  expect(answer.headers.has('sec-websocket-accept')).toBe(false);

  expect(traces(world)).toEqual(before);
  expect(recordsOf(world, 'typed call connected')).toEqual([]);
  const refusals = recordsOf(world, 'typed call handshake refused');
  expect(refusals).toHaveLength(1);
  const { time, ...line } = refusals[0] ?? {};
  expect(typeof time).toBe('number');
  expect(line).toEqual({
    level: 40,
    outcome: 'refused',
    reason,
    msg: 'typed call handshake refused',
  });
}

describe('[T15] the handshake that is taken', () => {
  it.each([
    ['localhost', 'localhost'],
    ['localhost in capital letters', 'LOCALHOST'],
    ['127.0.0.1', '127.0.0.1'],
    ['[::1]', '[::1]'],
  ])('[T15] the five headers of the terminal’s client, for %s and the port', async (_, name) => {
    const world = await startListening();
    const answer = await upgrade(world.port, terminalHeaders(`${name}:${String(world.port)}`));
    expect(answer.status).toBe(101);
    expect(recordsOf(world, 'typed call connected')).toHaveLength(1);
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  });

  // `Connection` is a list, and the upgrade is in it: the same handshake in another spelling. The
  // line names no other host and adds no header, so nothing that the check is there for is in it.
  it('[T15] the same five with `Connection: keep-alive, Upgrade`', async () => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`).map(
      ([name, value]): HeaderLine => [name, name === 'Connection' ? 'keep-alive, Upgrade' : value],
    );
    const answer = await upgrade(world.port, headers);
    expect(answer.status).toBe(101);
    expect(recordsOf(world, 'typed call connected')).toHaveLength(1);
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  });

  it.each(['localhost', '127.0.0.1'])(
    '[T15] the terminal’s client itself, with compression off, at %s',
    async (host) => {
      const world = await startListening();
      const terminal = await dial(world, { host });
      await settle(world, terminal);
      expect(terminal.fresh()).toEqual([WORDS.welcome]);
    },
  );
});

describe('[T15] a handshake that is refused', () => {
  it.each([
    ['a foreign name', (port: number) => `example.com:${String(port)}`],
    ['a name that begins like this computer', (port) => `localhost.example.com:${String(port)}`],
    ['an address inside a foreign name', (port) => `127.0.0.1.example.com:${String(port)}`],
    ['another loopback address', (port) => `127.0.0.2:${String(port)}`],
    ['the address of every interface', (port) => `0.0.0.0:${String(port)}`],
    [
      'this computer behind a name and a sign',
      (port) => ['user', `localhost:${String(port)}`].join('@'),
    ],
    ['another port', (port) => `localhost:${String(port === 65_535 ? port - 1 : port + 1)}`],
    ['the port written another way', (port) => `localhost:0${String(port)}`],
    ['no port', () => 'localhost'],
    ['an address with no port', () => '127.0.0.1'],
    ['an empty port', () => 'localhost:'],
    ['nothing', () => ''],
  ] satisfies readonly (readonly [string, (port: number) => string])[])(
    '[T15] a Host that names %s',
    async (_, hostFor) => {
      const world = await startListening();
      await expectRefused(world, terminalHeaders(hostFor(world.port)), 'host');
    },
  );

  it.each([
    ['of a web page', () => 'https://example.com'],
    ['of the register page’s own server', (port: number) => `http://127.0.0.1:${String(port)}`],
    ['of a local page on another port', () => 'http://localhost:5173'],
    ['null, as a sandboxed page or a file has', () => 'null'],
  ] satisfies readonly (readonly [string, (port: number) => string])[])(
    '[T15] an Origin %s',
    async (_, originFor) => {
      const world = await startListening();
      const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
      headers.push(['Origin', originFor(world.port)]);
      await expectRefused(world, headers, 'unlisted-header');
    },
  );

  it.each([
    ['X-Forwarded-For', '203.0.113.7'],
    ['X-Forwarded-Host', 'example.com'],
    ['X-Forwarded-Proto', 'https'],
    ['Forwarded', 'for=203.0.113.7;host=example.com'],
    ['X-Real-IP', '203.0.113.7'],
    ['Via', '1.1 example.com'],
    ['CF-Connecting-IP', '203.0.113.7'],
    ['X-Client-IP', '127.0.0.1'],
  ])('[T15] the forwarding header %s', async (name, value) => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
    headers.push([name, value]);
    await expectRefused(world, headers, 'unlisted-header');
  });

  it.each([
    ['X-Anything', 'yes'],
    ['User-Agent', 'a browser'],
    ['Cookie', 'a=b'],
    ['Authorization', 'none'],
    ['Content-Length', '0'],
    ['Sec-WebSocket-Protocol', 'typed'],
    ['Sec-WebSocket-Extensions', 'permessage-deflate'],
    ['Sec-Fetch-Site', 'same-origin'],
  ])('[T15] a header the terminal does not send: %s', async (name, value) => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
    headers.splice(2, 0, [name, value]);
    await expectRefused(world, headers, 'unlisted-header');
  });

  it.each([
    ['Host', 'the same again'],
    ['host', 'example.com'],
    ['Sec-WebSocket-Version', '13'],
    ['Upgrade', 'websocket'],
    ['CONNECTION', 'Upgrade'],
  ])('[T15] the header %s twice', async (name, value) => {
    const world = await startListening();
    const host = `127.0.0.1:${String(world.port)}`;
    const headers = terminalHeaders(host);
    headers.push([name, value === 'the same again' ? host : value]);
    await expectRefused(world, headers, 'repeated-header');
  });

  // A header's name is the same in any case, so a second spelling is a second value, and it would
  // be left open which of the two counts.
  it.each([
    ['Host', 'hOST'],
    ['Sec-WebSocket-Key', 'SEC-WEBSOCKET-KEY'],
    ['Upgrade', 'upgrade'],
  ])('[T15] the header %s again as %s, with the same value', async (name, again) => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
    const value = headers.find(([known]) => known === name)?.[1] ?? '';
    expect(value).not.toBe('');
    headers.push([again, value]);
    await expectRefused(world, headers, 'repeated-header');
  });

  // The target of a request may be a whole URL. Its host is then the one the request is made for,
  // and the router drops it, so a `Host` that names this computer would hide a foreign name. The
  // terminal sends the path alone, so no whole URL is taken, one that names this computer included.
  it.each([
    ['a foreign host', () => `http://example.com${TYPED_CALL_PATH}`],
    [
      'a foreign host with this port',
      (port: number) => `http://example.com:${String(port)}${TYPED_CALL_PATH}`,
    ],
    ['a foreign host over TLS', () => `https://example.com${TYPED_CALL_PATH}`],
    ['this host', (port) => `http://127.0.0.1:${String(port)}${TYPED_CALL_PATH}`],
    ['this host by name', (port) => `http://localhost:${String(port)}${TYPED_CALL_PATH}`],
  ] satisfies readonly (readonly [string, (port: number) => string])[])(
    '[T15] a target that is a whole URL and names %s',
    async (_, targetFor) => {
      const world = await startListening();
      const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
      const requestLine = `GET ${targetFor(world.port)} HTTP/1.1`;
      await expectRefused(world, headers, 'request-line', requestLine);
    },
  );

  // The router finds the route for each of these too. The terminal sends the path and no more.
  it.each([
    ['a query string', `${TYPED_CALL_PATH}?a=b`],
    ['an empty query string', `${TYPED_CALL_PATH}?`],
    ['a letter of the path written as its code', TYPED_CALL_PATH.replace('c', '%63')],
  ])('[T15] a target with %s', async (_, target) => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
    await expectRefused(world, headers, 'request-line', `GET ${target} HTTP/1.1`);
  });

  // A WebSocket handshake needs HTTP/1.1 or later, and the terminal sends 1.1.
  it('[T15] one made in HTTP/1.0', async () => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
    await expectRefused(world, headers, 'request-line', `GET ${TYPED_CALL_PATH} HTTP/1.0`);
  });

  it.each(['Sec-WebSocket-Version', 'Sec-WebSocket-Key'])(
    '[T15] one without the header %s',
    async (missing) => {
      const world = await startListening();
      const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
      const rest = headers.filter(([name]) => name !== missing);
      await expectRefused(world, rest, 'missing-header');
    },
  );

  it('[T15] a client of the same kind that offers compression, or names an origin', async () => {
    const world = await startListening();
    for (const client of [{ perMessageDeflate: true }, { origin: 'http://localhost' }]) {
      const refused: unknown = await dial(world, { client }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(DialRefused);
      expect((refused as DialRefused).status).toBe(403);
    }
    expect(recordsOf(world, 'typed call connected')).toEqual([]);
  });

  it('[T15] and the next good one is taken', async () => {
    const world = await startListening();
    const host = `127.0.0.1:${String(world.port)}`;
    await expectRefused(world, [...terminalHeaders(host), ['Via', '1.1 a']], 'unlisted-header');
    const terminal = await dial(world);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.welcome]);
  });
});

/*
 * These never reach the check, so they have no line of its own: the route is for GET alone, and
 * Node's parser takes no header that goes on in a second line. What must hold is the same: no call.
 */
describe('[T15] an upgrade that ends before the check', () => {
  async function expectNoCall(
    world: LiveWorld,
    headers: readonly HeaderLine[],
    status: number,
    requestLine = TERMINAL_REQUEST,
  ): Promise<void> {
    const before = traces(world);
    const answer = await upgrade(world.port, headers, requestLine);
    expect(answer.status).toBe(status);
    expect(answer.headers.has('sec-websocket-accept')).toBe(false);
    expect(traces(world)).toEqual(before);
    expect(recordsOf(world, 'typed call connected')).toEqual([]);
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  }

  // A handshake is a GET, so the terminal's five headers under another method are none.
  it.each(['HEAD', 'POST', 'OPTIONS'])(
    '[T15] one made with %s finds no route: 404, and no call',
    async (method) => {
      const world = await startListening();
      const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`);
      await expectNoCall(world, headers, 404, `${method} ${TYPED_CALL_PATH} HTTP/1.1`);
    },
  );

  // A folded line can be read as part of the value before it or as a header of its own. A reader
  // that chose the first would hide a header from the check, so it matters that neither is taken.
  it.each([
    ['a header the terminal does not send', 'X-Forwarded-For', '203.0.113.7,\r\n 203.0.113.8'],
    ['`Connection`', 'Connection', '\r\n Upgrade'],
    ['`Upgrade`, hiding another header', 'Upgrade', 'websocket\r\n X-Forwarded-For: 203.0.113.7'],
  ])('[T15] one that folds %s is not read: 400, and no call', async (_, name, value) => {
    const world = await startListening();
    const headers = terminalHeaders(`127.0.0.1:${String(world.port)}`).filter(
      ([known]) => known !== name,
    );
    await expectNoCall(world, [...headers, [name, value]], 400);
  });
});

describe('[T15] a request that asks for no socket', () => {
  // The check is for an upgrade alone, so its rule for the request line changes nothing here.
  it.each([
    ['in HTTP/1.0', `GET ${TYPED_CALL_PATH} HTTP/1.0`],
    ['with a query string', `GET ${TYPED_CALL_PATH}?a=b HTTP/1.1`],
    ['for a whole URL', `GET http://example.com${TYPED_CALL_PATH} HTTP/1.1`],
  ])('[T15] one %s is answered with the same 404, and no refusal', async (_, requestLine) => {
    const world = await startListening();
    const host = `127.0.0.1:${String(world.port)}`;
    const plain: readonly HeaderLine[] = [
      ['Host', host],
      ['Connection', 'close'],
    ];
    const answer = await upgrade(world.port, plain, requestLine);
    expect(answer.status).toBe(404);
    expect(recordsOf(world, 'typed call connected')).toEqual([]);
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  });

  it('[T15] is answered as a path with no route is: 404, and no call', async () => {
    const world = await startListening();
    const before = traces(world);
    const origin = `http://127.0.0.1:${String(world.port)}`;
    for (const method of ['GET', 'HEAD', 'POST']) {
      const response = await fetch(`${origin}${TYPED_CALL_PATH}`, { method });
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
    expect(traces(world)).toEqual(before);
    expect(recordsOf(world, 'typed call connected')).toEqual([]);
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  });
});

describe('[T15] the check by itself', () => {
  const request = (
    remoteAddress: string | undefined,
    host = 'localhost:3000',
    localPort: number | undefined = 3000,
  ): HandshakeRequest => ({
    httpVersion: '1.1',
    url: TYPED_CALL_PATH,
    rawHeaders: terminalHeaders(host).flat(),
    socket: { remoteAddress, localPort },
  });

  it.each(['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1'])(
    '[T15] a connection from %s may go on to the rest of the check',
    (address) => {
      expect(handshakeRefusalOf(request(address))).toBeNull();
      expect(handshakeRefusalOf(request(address, 'example.com:3000'))).toBe('host');
    },
  );

  it.each([
    '192.168.1.20',
    '10.0.0.5',
    '203.0.113.7',
    '::ffff:192.168.1.20',
    '::ffff:203.0.113.7',
    'fe80::1',
    '2001:db8::1',
    '::',
    '127.0.0.1.example.com',
    '1127.0.0.1',
    '',
    undefined,
  ])('[T15] a connection from %s is refused, whatever else the request says', (address) => {
    expect(handshakeRefusalOf(request(address))).toBe('peer');
  });

  it('[T15] a connection whose port is not known is refused', () => {
    for (const host of ['localhost:3000', 'localhost:undefined', 'localhost']) {
      const asked = { ...request('127.0.0.1', host), socket: { remoteAddress: '127.0.0.1' } };
      expect(handshakeRefusalOf(asked)).toBe('host');
    }
  });

  it('[T15] a request with no headers is refused', () => {
    expect(handshakeRefusalOf({ ...request('127.0.0.1'), rawHeaders: [] })).toBe('missing-header');
  });

  it('[T15] a version other than 1.1, and a target other than the path or none, are refused', () => {
    const good = request('127.0.0.1');
    expect(handshakeRefusalOf(good)).toBeNull();
    for (const httpVersion of ['0.9', '1.0', '1.2', '2.0', '']) {
      expect(handshakeRefusalOf({ ...good, httpVersion }), httpVersion).toBe('request-line');
    }
    const other = [`${TYPED_CALL_PATH}/`, `/${TYPED_CALL_PATH}`, `${TYPED_CALL_PATH}#a`, '*', ''];
    for (const url of [...other, TYPED_CALL_PATH.toUpperCase(), undefined]) {
      expect(handshakeRefusalOf({ ...good, url }), url).toBe('request-line');
    }
  });

  it('[T15] the request line is checked after the peer and before the headers', () => {
    const wrongLine = { httpVersion: '1.0', rawHeaders: [] };
    expect(handshakeRefusalOf({ ...request('192.168.1.20'), ...wrongLine })).toBe('peer');
    expect(handshakeRefusalOf({ ...request('127.0.0.1'), ...wrongLine })).toBe('request-line');
  });

  it('[T15] its known limit: the same request is taken from whoever sends it', () => {
    // A raw TCP forward that runs on this computer and passes on a forged Host looks like this.
    expect(handshakeRefusalOf(request('127.0.0.1', '127.0.0.1:3000'))).toBeNull();
  });
});
