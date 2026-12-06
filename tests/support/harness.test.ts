import net from 'node:net';
import process from 'node:process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeAllTestApps, createTestApp } from './harness.js';

/** Lets the event loop finish one full turn, so closed handles are released. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

afterEach(async () => {
  await closeAllTestApps();
  await nextTurn();
  await nextTurn();
});

/** How many listening TCP servers this process holds. */
function listeningServers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
}

/** Opens one connection to the loopback port; resolves with the error, or null when it connected. */
function tryConnect(port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(null);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error);
    });
  });
}

describe('[F10] the test harness', () => {
  it('[F10] an app built by the harness answers GET /healthz over a real socket on an ephemeral port', async () => {
    const testApp = await createTestApp();
    expect(testApp.port).toBeGreaterThan(0);
    expect(testApp.origin).toBe(`http://127.0.0.1:${String(testApp.port)}`);
    expect(testApp.config.mode).toBe('local');
    expect(testApp.config.ai.provider).toBe('fake');

    const response = await fetch(`${testApp.origin}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
  });

  it('[F10] two harness apps in one process get different ports and separate log captures', async () => {
    const first = await createTestApp();
    const second = await createTestApp();
    expect(first.port).not.toBe(second.port);
    expect(first.capture).not.toBe(second.capture);
    expect(first.scheduler).not.toBe(second.scheduler);

    const before = second.capture.lines.length;
    await fetch(`${first.origin}/healthz`);
    await vi.waitFor(() => {
      expect(first.capture.lines.length).toBeGreaterThan(0);
    });
    expect(second.capture.lines.length).toBe(before);

    const secondBefore = second.capture.lines.length;
    const firstLines = first.capture.lines.length;
    await fetch(`${second.origin}/healthz`);
    await vi.waitFor(() => {
      expect(second.capture.lines.length).toBeGreaterThan(secondBefore);
    });
    expect(first.capture.lines.length).toBe(firstLines);
  });

  it('[F10] after close nothing is left open', async () => {
    const serversBefore = listeningServers();
    const testApp = await createTestApp();
    const { port } = testApp;
    expect(listeningServers()).toBe(serversBefore + 1);
    expect(await tryConnect(port)).toBeNull();

    const response = await fetch(`${testApp.origin}/healthz`);
    expect(response.status).toBe(200);
    await response.arrayBuffer();

    await testApp.close();
    const refused = await tryConnect(port);
    expect(refused?.code).toBe('ECONNREFUSED');
    expect(testApp.scheduler.pendingCount()).toBe(0);
    await vi.waitFor(() => {
      expect(listeningServers()).toBe(serversBefore);
    });
  });

  it('[F10] close twice and closeAllTestApps are safe', async () => {
    const first = await createTestApp();
    const second = await createTestApp();
    await first.close();
    await first.close();
    await Promise.all([first.close(), first.close()]);
    await closeAllTestApps();
    await closeAllTestApps();
    await second.close();
    expect((await tryConnect(second.port))?.code).toBe('ECONNREFUSED');
  });

  it('[F10] a refused environment makes createTestApp reject with the key and not the value', async () => {
    const rejectedValue = 'not-a-number-' + '9'.repeat(6);
    const failure = await createTestApp({ env: { PORT: rejectedValue } }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain('PORT');
    expect(message).not.toContain(rejectedValue);
  });
});
