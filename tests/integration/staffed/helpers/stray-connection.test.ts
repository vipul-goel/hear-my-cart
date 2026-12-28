import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';

import { openShop } from '../../solo/helpers/index.js';
import { expectCleanServerLog } from './checks.js';
import { NUMBER_A, openWorld, type World } from './index.js';

/*
 * A test server listens on a port of this machine, and any other process can connect to it. What such
 * a visitor sends is no part of the test. Bytes that are no HTTP request leave no line in the log, as
 * in the app the server runs, so they cannot fail a log check. A private value in the log still does.
 */

/** Sends the bytes to a server and waits until the connection is over. */
function visit(origin: string, bytes: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = connect(Number(new URL(origin).port), '127.0.0.1', () => {
      socket.end(bytes, 'latin1');
    });
    socket.on('error', () => undefined);
    socket.on('data', () => undefined);
    socket.on('close', () => {
      resolve();
    });
  });
}

const HALF_A_REQUEST = 'GET / HTTP/1.1\r\nHost: x';
const NOT_HTTP = '\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03';

const SERVERS: readonly { readonly server: string; readonly open: () => Promise<World> }[] = [
  { server: 'the scripted app', open: () => openWorld() },
  { server: 'the app the server runs', open: () => openWorld({ app: 'failClosed' }) },
  { server: 'the app with tapped events', open: () => openWorld({ app: 'tappedEvents' }) },
  { server: 'the solo shop', open: async () => (await openShop()).world },
];

describe('[T15] a connection that is no part of the test', () => {
  it.each(SERVERS)(
    '[T15] bytes that are no HTTP request leave no line in the log of $server, and a private value in it still fails the check',
    async ({ open }) => {
      const world = await open();
      const caller = await world.dial(NUMBER_A);
      const before = [...world.capture.lines];
      for (const origin of new Set([world.origin, world.registerOrigin])) {
        await visit(origin, HALF_A_REQUEST);
        await visit(origin, NOT_HTTP);
      }
      await world.settle();
      expect(world.capture.lines).toEqual(before);
      expectCleanServerLog(world);

      for (const value of [caller.number, caller.callSid, caller.relayToken, '7']) {
        const line = { level: 10, time: 1, err: { message: value }, msg: 'client error' };
        world.capture.destination.write(`${JSON.stringify(line)}\n`);
        expect(() => {
          expectCleanServerLog(world);
        }).toThrow(/^log line \d+ \(event none, fields level, time, err, msg\): expected /);
        (world.capture.lines as string[]).length = before.length;
      }
    },
  );
});
