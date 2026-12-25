import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps, createTestApp } from '../support/harness.js';

const SCRIPT = fileURLToPath(new URL('../../scripts/probe-health.mjs', import.meta.url));
const OK_BODY = '{"ok":true}';
const OK_LINE = 'OK: the server answers its health check. This does not prove that calls work.\n';
const MARKER = 'zebra';
/** A local port that nothing listens on. */
const CLOSED = 'http://127.0.0.1:1';

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script; `variables` are added to its environment, each as NAME=value. */
function run(args: readonly string[], variables: readonly string[] = []): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/env',
      [...variables, process.execPath, SCRIPT, ...args],
      { timeout: 20_000 },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
        else reject(new Error(`The probe did not end by itself: ${error.message}`));
      },
    );
  });
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await closeAllTestApps();
});

/** Listens on a free local port and closes every connection after the test. */
async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return (server.address() as net.AddressInfo).port;
}

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
}

async function serve(
  handler: (response: http.ServerResponse) => void,
): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, headers: request.headers });
    handler(response);
  });
  return { origin: `http://127.0.0.1:${await listen(server)}`, seen };
}

function answering(status: number, body: string, headers: Record<string, string> = {}) {
  return serve((response) => {
    response.writeHead(status, { 'x-note': MARKER, ...headers });
    response.end(body);
  });
}

function expectFailure(result: RunResult, kind: string): void {
  expect(result).toEqual({ code: 1, stdout: '', stderr: `FAILED: ${kind}\n` });
}

describe('[F10] the health probe: answers', () => {
  it('[F10] status 200 with the exact body passes, and says what it does not prove', async () => {
    const { origin } = await answering(200, OK_BODY);
    expect(await run(['--url', origin])).toEqual({ code: 0, stdout: OK_LINE, stderr: '' });
    expect((await run(['--url', `${origin}/`, '--timeout', '5'])).code).toBe(0);
  });

  it('[F10] sends exactly one GET of /healthz, with no cookie, credential or name', async () => {
    const { origin, seen } = await answering(200, OK_BODY);
    await run(['--url', origin]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.url).toBe('/healthz');
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(['connection', 'host']);
  });

  it.each([201, 204, 206, 401, 404, 500, 503])(
    '[F10] status %i with the right body fails',
    async (status) => {
      const { origin, seen } = await answering(status, OK_BODY);
      expectFailure(await run(['--url', origin]), `status ${status}`);
      expect(seen).toHaveLength(1);
    },
  );

  it('[F10] a connection dropped after the request fails, and is not tried again', async () => {
    const { origin, seen } = await serve((response) => response.socket?.destroy());
    expectFailure(await run(['--url', origin]), 'no connection (ECONNRESET)');
    expect(seen).toHaveLength(1);
  });

  it.each([301, 302, 303, 307, 308])(
    '[F10] a %i redirect fails and its target is not asked',
    async (status) => {
      const target = await answering(200, OK_BODY);
      const { origin, seen } = await answering(status, OK_BODY, {
        location: `${target.origin}/healthz?${MARKER}`,
      });
      expectFailure(await run(['--url', origin]), `status ${status}`);
      expect(seen).toHaveLength(1);
      expect(target.seen).toHaveLength(0);
    },
  );

  it('[F10] a redirect to the same server is not followed', async () => {
    const { origin, seen } = await answering(302, '', { location: '/healthz' });
    expectFailure(await run(['--url', origin]), 'status 302');
    expect(seen).toHaveLength(1);
  });

  it.each([
    ['an extra space', '{"ok": true}'],
    ['a final newline', `${OK_BODY}\n`],
    ['an extra property', `{"ok":true,"${MARKER}":1}`],
    ['ok false', '{"ok":false}'],
    ['HTML', `<!doctype html><title>${MARKER}</title>`],
    ['nothing', ''],
    ['the right length and other bytes', '{"ok":tru3}'],
    ['a shorter body', '{"ok":true'],
  ])('[F10] a body with %s fails and is not printed', async (_name, body) => {
    const { origin } = await answering(200, body);
    expectFailure(await run(['--url', origin]), 'unexpected body');
  });

  it('[F10] a body that is cut off before its announced end fails', async () => {
    const { origin } = await serve((response) => {
      response.writeHead(200, { 'content-length': '50' });
      response.write(OK_BODY, () => response.socket?.end());
    });
    expectFailure(await run(['--url', origin]), 'unexpected body');
  });

  it('[F10] an endless body fails at once, long before the time limit', async () => {
    const { origin } = await serve((response) => {
      response.writeHead(200);
      const timer = setInterval(() => response.write(MARKER.repeat(1000)), 1);
      response.on('close', () => clearInterval(timer));
    });
    expectFailure(await run(['--url', origin, '--timeout', '60']), 'unexpected body');
  });

  it('[F10] a body that is already too long fails without waiting for its end', async () => {
    const { origin } = await serve((response) => {
      response.writeHead(200);
      response.write(`${OK_BODY} `);
    });
    expectFailure(await run(['--url', origin, '--timeout', '60']), 'unexpected body');
  });
});

describe('[F10] the health probe: the time limit', () => {
  it('[F10] headers that never come end as timed out', async () => {
    const { origin } = await serve(() => {});
    expectFailure(await run(['--url', origin, '--timeout', '0.5']), 'timed out');
  });

  it('[F10] a TLS handshake that never answers ends as timed out', async () => {
    const port = await listen(net.createServer(() => {}));
    expectFailure(
      await run(['--url', `https://127.0.0.1:${port}`, '--timeout', '0.5']),
      'timed out',
    );
  });

  it('[F10] without --timeout the limit is 10 seconds', async () => {
    // Loaded before the script: reports the delay of each timer it sets and makes it short.
    const preload = `
      const real = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...rest) => {
        process.stderr.write('timer ' + delay + '\\n');
        return real(callback, 50, ...rest);
      };`;
    const { origin } = await serve(() => {});
    const result = await run(
      ['--url', origin],
      [`NODE_OPTIONS=--import=data:text/javascript,${encodeURIComponent(preload)}`],
    );
    expect(result).toEqual({ code: 1, stdout: '', stderr: 'timer 10000\nFAILED: timed out\n' });
  });

  it('[F10] headers that never finish end as timed out', async () => {
    const port = await listen(
      net.createServer((socket) => socket.write('HTTP/1.1 200 OK\r\nx-note: ')),
    );
    expectFailure(
      await run(['--url', `http://127.0.0.1:${port}`, '--timeout', '0.5']),
      'timed out',
    );
  });

  it('[F10] a body that stalls ends as timed out', async () => {
    const { origin } = await serve((response) => {
      response.writeHead(200);
      response.write('{"ok":');
    });
    expectFailure(await run(['--url', origin, '--timeout', '0.5']), 'timed out');
  });

  it('[F10] bytes that drip do not extend the time limit', async () => {
    const { origin } = await serve((response) => {
      response.writeHead(200);
      let sent = 0;
      const timer = setInterval(() => {
        response.write(OK_BODY.charAt(sent));
        sent += 1;
      }, 400);
      response.on('close', () => clearInterval(timer));
    });
    expectFailure(await run(['--url', origin, '--timeout', '1']), 'timed out');
  });
});

describe('[F10] the health probe: no connection', () => {
  it('[F10] nothing listening is no connection, with the known code', async () => {
    expectFailure(await run(['--url', CLOSED]), 'no connection (ECONNREFUSED)');
  });

  it('[F10] an answer that is not HTTP is no connection, and is not printed', async () => {
    const port = await listen(net.createServer((socket) => socket.end(`${MARKER}\r\n\r\n`)));
    expectFailure(await run(['--url', `http://127.0.0.1:${port}`]), 'no connection');
  });

  it('[F10] https to a server without TLS is no connection', async () => {
    const port = await listen(
      net.createServer((socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')),
    );
    const result = await run(['--url', `https://127.0.0.1:${port}`]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^FAILED: no connection( \([A-Z_]+\))?\n$/);
  });

  it('[F10] an untrusted certificate fails, even where the environment would allow it', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-health-'));
    closers.push(() => fs.rm(folder, { recursive: true, force: true }));
    const key = path.join(folder, 'key.pem');
    const cert = path.join(folder, 'cert.pem');
    await promisify(execFile)('openssl', [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
      ...['-subj', '/CN=localhost', '-keyout', key, '-out', cert],
    ]);
    const server = https.createServer(
      { key: await fs.readFile(key), cert: await fs.readFile(cert) },
      (_request, response) => response.end(OK_BODY),
    );
    const origin = `https://localhost:${await listen(server)}`;
    for (const variables of [[], ['NODE_TLS_REJECT_UNAUTHORIZED=0']]) {
      const result = await run(['--url', origin], variables);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('FAILED: no connection (certificate problem)\n');
    }
  });
});

describe('[F10] the health probe: wrong starts', () => {
  const at = '@';
  const local = CLOSED;

  it.each([
    ['a user name', `http://${MARKER}${at}127.0.0.1:1`],
    ['a user name and password', `http://${MARKER}:${MARKER}${at}127.0.0.1:1`],
    ['an empty user name', `http://${at}127.0.0.1:1`],
    ['a path', `${local}/${MARKER}`],
    ['the health path', `${local}/healthz`],
    ['a path that folds away', `${local}/${MARKER}/..`],
    ['a query', `${local}/?${MARKER}`],
    ['an empty query', `${local}?`],
    ['a fragment', `${local}/#${MARKER}`],
    ['another scheme', `ftp://${MARKER}.invalid`],
    ['no scheme', `${MARKER}.invalid`],
    ['no host', 'http://'],
    ['a bad port', `http://127.0.0.1:${MARKER}`],
    ['a space', `${local} ${MARKER}`],
  ])('[F10] an address with %s exits 2 and is not printed', async (_name, address) => {
    const result = await run(['--url', address]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Usage:');
    expect(result.stderr).not.toContain(MARKER);
    expect(result.stderr).not.toContain('127.0.0.1');
  });

  it.each([
    ['no argument', []],
    ['no address', ['--timeout', '5']],
    ['--url without a value', ['--url']],
    ['--timeout without a value', ['--url', local, '--timeout']],
    ['an unknown option', ['--url', local, `--${MARKER}`, '1']],
    ['a stray word', ['--url', local, MARKER]],
    ['the address joined to its name', [`--url=${local}`]],
    ['the address twice', ['--url', local, '--url', local]],
    ['the time limit twice', ['--url', local, '--timeout', '1', '--timeout', '1']],
    ...['0', '-1', '0.01', '61', '1000000', '', ' 5', '5s', '1e1', 'Infinity', 'NaN', MARKER].map(
      (value): [string, string[]] => [
        `the time limit "${value}"`,
        ['--url', local, '--timeout', value],
      ],
    ),
  ])('[F10] %s exits 2 with the usage', async (_name, args) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Usage:');
    expect(result.stderr).not.toContain(MARKER);
  });
});

describe('[F10] the health probe: the application', () => {
  it('[F10] the real health route passes', async () => {
    const testApp = await createTestApp();
    expect(await run(['--url', testApp.origin])).toEqual({ code: 0, stdout: OK_LINE, stderr: '' });
  });
});
