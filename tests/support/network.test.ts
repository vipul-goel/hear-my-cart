import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps, createTestApp } from './harness.js';
import {
  NETWORK_BLOCKED_MESSAGE,
  installNetworkBlock,
  isLoopbackHost,
  isNetworkBlockInstalled,
} from './network.js';

/** A reserved name that never resolves. */
const BLOCKED_HOST = 'example.invalid';
/** A documentation address (TEST-NET-3) that is not loopback. */
const BLOCKED_ADDRESS = '203.0.113.1';

afterEach(async () => {
  await closeAllTestApps();
});

function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

/** Resolves with the first 'error' event of an emitter. */
function firstError(emitter: NodeJS.EventEmitter): Promise<Error> {
  return new Promise((resolve) => {
    emitter.once('error', (error: Error) => {
      resolve(error);
    });
  });
}

describe('[F10] the outbound network block', () => {
  it('[F10] the setup file installs the block before the test runs', () => {
    expect(isNetworkBlockInstalled()).toBe(true);
  });

  it('[F10] fetch to a host that is not loopback is refused with the authored message', async () => {
    const failure = await errorOf(fetch(`http://${BLOCKED_HOST}/path?query=value`));
    expect(failure).toBeInstanceOf(Error);
    const cause = (failure as Error).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe(NETWORK_BLOCKED_MESSAGE);
    expect((cause as Error).message).not.toContain(BLOCKED_HOST);
    expect((cause as Error).message).not.toContain('query');
  });

  it('[F10] fetch over TLS to a host that is not loopback is refused', async () => {
    const failure = await errorOf(fetch(`https://${BLOCKED_HOST}/`));
    expect(((failure as Error).cause as Error).message).toBe(NETWORK_BLOCKED_MESSAGE);
  });

  it('[F10] node:http to a host that is not loopback is refused', async () => {
    const request = http.get({ host: BLOCKED_HOST, port: 80, path: '/' });
    const error = await firstError(request);
    expect(error.message).toBe(NETWORK_BLOCKED_MESSAGE);
  });

  it('[F10] node:https to a host that is not loopback is refused', async () => {
    const request = https.get({ host: BLOCKED_HOST, port: 443, path: '/' });
    const error = await firstError(request);
    expect(error.message).toBe(NETWORK_BLOCKED_MESSAGE);
  });

  it('[F10] a raw node:net connection to a host that is not loopback is refused', async () => {
    const byName = net.connect({ host: BLOCKED_HOST, port: 80 });
    expect((await firstError(byName)).message).toBe(NETWORK_BLOCKED_MESSAGE);

    const byAddress = net.connect(80, BLOCKED_ADDRESS);
    expect((await firstError(byAddress)).message).toBe(NETWORK_BLOCKED_MESSAGE);
  });

  it('[F10] a fetch to a harness app on loopback still works with the block installed', async () => {
    const testApp = await createTestApp();
    const response = await fetch(`${testApp.origin}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');

    const byName = await fetch(`http://localhost:${String(testApp.port)}/healthz`).then(
      (reply) => reply.status,
      () => null,
    );
    // `localhost` may resolve to an address the app does not listen on; it is never refused.
    expect([200, null]).toContain(byName);
  });

  it('[F10] a connection over a path (local IPC) is not touched by the block', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'network-block-'));
    const socketPath = path.join(folder, 'ipc.sock');
    const server = net.createServer((connection) => {
      connection.end('ready');
    });
    try {
      await new Promise<void>((resolve) => {
        server.listen(socketPath, resolve);
      });
      const received = await new Promise<string>((resolve, reject) => {
        const client = net.connect(socketPath);
        let text = '';
        client.on('data', (chunk: Buffer) => {
          text += chunk.toString();
        });
        client.on('end', () => {
          resolve(text);
        });
        client.on('error', reject);
      });
      expect(received).toBe('ready');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  it('[F10] installing the block twice changes nothing', () => {
    const connect: unknown = Reflect.get(net.Socket.prototype, 'connect');
    installNetworkBlock();
    installNetworkBlock();
    expect(Reflect.get(net.Socket.prototype, 'connect')).toBe(connect);
    expect(isNetworkBlockInstalled()).toBe(true);
  });

  it('[F10] loopback means localhost, 127.0.0.0/8, ::1 and their IPv4-mapped forms', () => {
    for (const host of [
      'localhost',
      'LOCALHOST',
      '127.0.0.1',
      '127.255.255.254',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::FFFF:127.1.2.3',
    ]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of [
      BLOCKED_HOST,
      BLOCKED_ADDRESS,
      '128.0.0.1',
      '0.0.0.0',
      '::',
      '::2',
      '::ffff:203.0.113.1',
      '::ffff:cb00:7101',
      '2001:db8::1',
      'localhost.example.invalid',
      '',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});
