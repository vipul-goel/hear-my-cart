import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import {
  TYPED_CALL_CLOSES,
  TYPED_CALL_PATH,
  frameOf,
  readTerminalMessage,
  type ServerMessage,
  type TerminalMessage,
} from '../typed-call/protocol.js';
import { dialTypedCall, type DialFailure } from './connection.js';
import { bannerLines, dialFailureLine, runTypedCaller } from './run.js';
import {
  agentLine as agent,
  keyboard,
  labelled,
  productionEnv,
  textCapture,
} from './test-support.js';
import { createTerminalClock, createTerminalScheduler } from './time.js';

/*
 * The typed caller's real socket, against small servers on this computer, in real time.
 */

const closers: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Listens on a free port of this computer, and gives the port. */
async function listen(server: Server | TcpServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** A port of this computer that nothing listens on. */
async function freePort(): Promise<number> {
  const server = createTcpServer();
  const port = await listen(server);
  server.close();
  await once(server, 'close');
  return port;
}

interface SmallServer {
  readonly port: number;
  readonly handshakes: readonly IncomingMessage[];
  readonly received: readonly TerminalMessage[];
  /** The close codes the server saw. */
  readonly closes: readonly number[];
}

/** A server that takes a typed call and does what the test says with the socket. */
async function smallServer(
  onCall: (socket: WebSocket, say: (message: ServerMessage) => void) => void,
  onMessage: (
    message: TerminalMessage,
    say: (message: ServerMessage) => void,
    socket: WebSocket,
  ) => void = () => undefined,
): Promise<SmallServer> {
  const handshakes: IncomingMessage[] = [];
  const received: TerminalMessage[] = [];
  const closes: number[] = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on('connection', (socket, request) => {
    handshakes.push(request);
    const say = (message: ServerMessage): void => {
      socket.send(frameOf(message));
    };
    socket.on('close', (code) => closes.push(code));
    socket.on('message', (data) => {
      const message = Buffer.isBuffer(data) ? readTerminalMessage(data.toString('utf8')) : null;
      if (message === null) throw new Error('the terminal sent an unreadable frame');
      received.push(message);
      onMessage(message, say, socket);
    });
    onCall(socket, say);
  });
  const port = await listen(http);
  closers.push(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
  });
  return { port, handshakes, received, closes };
}

/** A server that answers every handshake with this status. */
async function refusingServer(status: number): Promise<number> {
  const http = createServer();
  http.on('upgrade', (_request, socket) => {
    socket.end(`HTTP/1.1 ${String(status)} No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  const port = await listen(http);
  closers.push(() => {
    http.close();
  });
  return port;
}

/** Runs the typed caller at a keyboard, in real time, over a real socket. */
function run(port: number, env: Record<string, string> = {}) {
  const typing = keyboard();
  const out = textCapture();
  const err = textCapture();
  const code = runTypedCaller({
    env: { ...env, PORT: String(port) },
    lines: typing.lines,
    out: out.sink,
    err: err.sink,
    atKeyboard: true,
    services: { clock: createTerminalClock(), scheduler: createTerminalScheduler() },
  });
  return { typing, out, err, code, spoken: () => out.lines().slice(bannerLines(port).length) };
}

describe('the typed caller over a real socket', () => {
  it("[F10] opens the typed call's path with the five headers of a handshake and no other", async () => {
    const server = await smallServer((_socket, say) => {
      say({ type: 'end' });
    });
    const { code } = run(server.port);
    expect(await code).toBe(0);
    expect(server.handshakes).toHaveLength(1);
    const request = server.handshakes[0];
    expect(request?.url).toBe(TYPED_CALL_PATH);
    expect(request?.headers.host).toBe(`127.0.0.1:${String(server.port)}`);
    const names = (request?.rawHeaders ?? []).filter((_value, index) => index % 2 === 0);
    expect(names.map((name) => name.toLowerCase()).sort()).toEqual([
      'connection',
      'host',
      'sec-websocket-key',
      'sec-websocket-version',
      'upgrade',
    ]);
  });

  it('[F10] runs a full exchange: the banner, a line, its report, a typed answer and the end', async () => {
    const server = await smallServer(
      (_socket, say) => {
        // Sent together with the handshake's answer: nothing may be lost.
        say({ type: 'line', line: 1, text: 'Welcome. Go on.' });
      },
      (message, say, socket) => {
        if (message.type === 'shown' && message.line === 1) typing.type('what is the total');
        if (message.type === 'speech') say({ type: 'line', line: 2, text: 'It is ₹900.' });
        if (message.type === 'shown' && message.line === 2) typing.type('/1');
        if (message.type === 'keys') {
          say({ type: 'line', line: 3, text: 'Goodbye.' });
          say({ type: 'end' });
          socket.close(TYPED_CALL_CLOSES.ended.code, TYPED_CALL_CLOSES.ended.reason);
        }
      },
    );
    const { typing, out, err, code, spoken } = run(server.port);
    expect(await code).toBe(0);
    expect(server.received).toEqual([
      { type: 'shown', line: 1 },
      { type: 'speech', text: 'what is the total' },
      { type: 'shown', line: 2 },
      { type: 'keys', keys: ['1'] },
    ]);
    expect(out.lines().slice(0, bannerLines(server.port).length)).toEqual(
      bannerLines(server.port).map(labelled),
    );
    expect(spoken()).toEqual([
      agent('Welcome. (more)'),
      agent('Go on.'),
      labelled('You said: what is the total'),
      agent('It is ₹900.'),
      labelled('You pressed: 1'),
      agent('Goodbye.'),
      labelled('The agent ended the call.'),
    ]);
    expect(err.text()).toBe('');
  });

  it('[F10] hanging up closes the socket with code 1000', async () => {
    const server = await smallServer((_socket, say) => {
      say({ type: 'line', line: 1, text: 'Welcome.' });
    });
    const { typing, code, spoken } = run(server.port);
    typing.type('/hangup');
    expect(await code).toBe(0);
    await expect.poll(() => server.closes).toEqual([1000]);
    expect(spoken()).toEqual([labelled('You hung up.')]);
  });

  it('[F10] hanging up on a server that does not answer the close drops the socket', async () => {
    const server = await smallServer((socket) => {
      socket.pause();
    });
    const { typing, code } = run(server.port);
    typing.type('/hangup');
    expect(await code).toBe(0);
  });

  it('[F10] says in one sentence that the server stopped, the call failed or the connection was lost', async () => {
    const cases: readonly (readonly [(socket: WebSocket) => void, RegExp])[] = [
      [(socket) => socket.close(1001, 'server closing'), /server stopped, so the call is over/],
      [(socket) => socket.close(1011, 'call failed'), /call failed on the server/],
      [(socket) => socket.terminate(), /connection to the server was lost/],
    ];
    for (const [end, words] of cases) {
      const server = await smallServer(
        (_socket, say) => {
          say({ type: 'line', line: 1, text: 'Welcome.' });
        },
        (_message, say, socket) => {
          say({ type: 'line', line: 2, text: 'This is never shown.' });
          end(socket);
        },
      );
      const { code, spoken, err } = run(server.port);
      expect(await code).toBe(0);
      expect(spoken()).toHaveLength(2);
      expect(spoken()[0]).toBe(agent('Welcome.'));
      expect(spoken()[1]).toMatch(words);
      expect(err.text()).toBe('');
    }
  });

  it('[F10] says in one sentence why it could not connect, and exits 1', async () => {
    const cases: readonly (readonly [number, DialFailure])[] = [
      [await freePort(), 'noServer'],
      [await refusingServer(404), 'noTypedCall'],
      [await refusingServer(403), 'refused'],
      [await refusingServer(500), 'failed'],
    ];
    for (const [port, why] of cases) {
      const { code, out, err } = run(port);
      expect(await code).toBe(1);
      expect(err.lines()).toEqual([labelled(dialFailureLine(why, port))]);
      expect(out.text()).toBe('');
    }
  });

  it('[F10] gives up on a server that never answers the handshake', async () => {
    const silent = createTcpServer((socket) => {
      closers.push(() => {
        socket.destroy();
      });
    });
    const port = await listen(silent);
    closers.push(() => {
      silent.close();
    });
    const why = await new Promise<DialFailure>((resolve, reject) => {
      const unexpected = (): void => {
        reject(new Error('the dial was answered'));
      };
      const events = {
        opened: unexpected,
        failed: resolve,
        frame: unexpected,
        closed: unexpected,
      };
      dialTypedCall(port, events, 100);
    });
    expect(why).toBe('failed');
  });

  it('[T15] [F10] opens no connection in production mode', async () => {
    const server = await smallServer((_socket, say) => {
      say({ type: 'line', line: 1, text: 'Welcome.' });
    });
    const { code } = run(server.port, productionEnv());
    expect(await code).toBe(1);
    // A socket of the test's own, opened after the run: one of the run would have come before it.
    const own = new WebSocket(`ws://127.0.0.1:${String(server.port)}/own`);
    await once(own, 'message');
    own.terminate();
    expect(server.handshakes.map((request) => request.url)).toEqual(['/own']);
  });
});

describe('the typed caller as a process', () => {
  /** Runs index.ts with this standard input: a pipe that stays open, or an open file. */
  function runProcess(port: number, stdin: 'pipe' | number = 'pipe') {
    const script = fileURLToPath(new URL('./index.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      env: { PORT: String(port) },
      stdio: [stdin, 'pipe', 'pipe'],
    });
    closers.push(() => {
      child.kill('SIGKILL');
    });
    const out = textCapture();
    const err = textCapture();
    child.stdout?.setEncoding('utf8').on('data', (text: string) => out.sink.write(text));
    child.stderr?.setEncoding('utf8').on('data', (text: string) => err.sink.write(text));
    const exit = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
    return { child, out, err, exit, spoken: () => out.lines().slice(bannerLines(port).length) };
  }

  it('[F10] exits by itself when the agent ends the call, with its input still open, and prints no control sequence', async () => {
    const server = await smallServer((socket, say) => {
      say({ type: 'line', line: 1, text: 'Goodbye.' });
      say({ type: 'end' });
      socket.close(TYPED_CALL_CLOSES.ended.code, TYPED_CALL_CLOSES.ended.reason);
    });
    const { out, err, exit } = runProcess(server.port);
    expect(await exit).toEqual([0, null]);
    expect(err.text()).toBe('');
    expect(out.lines()).toEqual(
      [...bannerLines(server.port), 'Agent: Goodbye.', 'The agent ended the call.'].map(labelled),
    );
    expect(out.text()).not.toContain('\u001b');
  }, 20_000);

  it('[F10] Ctrl-C with piped input hangs up with code 1000 and exits 0, also when one press comes twice', async () => {
    const server = await smallServer((_socket, say) => {
      // The second sentence takes far longer than the test needs to press Ctrl-C.
      say({ type: 'line', line: 1, text: `One moment. ${'more '.repeat(60)}words.` });
    });
    const { child, out, err, exit, spoken } = runProcess(server.port);
    // A line that waits for the call to be quiet.
    child.stdin?.write('/1\n');
    await expect.poll(() => spoken().length, { timeout: 15_000, interval: 5 }).toBe(1);
    child.kill('SIGINT');
    // As `npm run` may pass it on: while the call is closing.
    await expect.poll(() => spoken().length, { interval: 1 }).toBe(2);
    child.kill('SIGINT');
    expect(await exit).toEqual([0, null]);
    expect(spoken()).toEqual([agent('One moment. (more)'), labelled('You hung up.')]);
    expect(err.text()).toBe('');
    expect(out.text()).not.toContain('\u001b');
    await expect.poll(() => server.closes).toEqual([1000]);
    expect(server.received).toEqual([]);
  }, 20_000);

  it('[F10] Ctrl-C that keeps coming until the process is gone still exits 0', async () => {
    const server = await smallServer((_socket, say) => {
      say({ type: 'line', line: 1, text: `One moment. ${'more '.repeat(60)}words.` });
    });
    const { child, err, exit, spoken } = runProcess(server.port);
    await expect.poll(() => spoken().length, { timeout: 15_000, interval: 5 }).toBe(1);
    let gone = false;
    void exit.then(() => {
      gone = true;
    });
    // The first one hangs up. Some of the others arrive while the process takes itself down.
    while (!gone) {
      child.kill('SIGINT');
      await nextTurn();
    }
    expect(await exit).toEqual([0, null]);
    expect(spoken()).toEqual([agent('One moment. (more)'), labelled('You hung up.')]);
    expect(err.text()).toBe('');
    await expect.poll(() => server.closes).toEqual([1000]);
  }, 20_000);

  it('[F10] prints everything when its output is read only after the call has ended', async () => {
    // Far more than a pipe holds.
    const count = 5_000;
    const server = await smallServer((socket, say) => {
      for (let nth = 1; nth <= count; nth += 1) {
        say({ type: 'setting', name: 'pace', value: String(nth) });
      }
      say({ type: 'end' });
      socket.close(TYPED_CALL_CLOSES.ended.code, TYPED_CALL_CLOSES.ended.reason);
    });
    const { child, exit, spoken } = runProcess(server.port);
    child.stdout?.pause();
    await expect.poll(() => server.closes.length, { timeout: 15_000 }).toBe(1);
    child.stdout?.resume();
    expect(await exit).toEqual([0, null]);
    const printed = spoken();
    expect(printed).toHaveLength(count + 1);
    expect(printed.at(-2)).toBe(labelled(`(Setting: pace is now ${String(count)}.)`));
    expect(printed.at(-1)).toBe(labelled('The agent ended the call.'));
  }, 20_000);

  it('[F10] says in one sentence that it stopped when its input cannot be read, hangs up and exits 1', async () => {
    const server = await smallServer((_socket, say) => {
      say({ type: 'line', line: 1, text: 'Welcome.' });
    });
    // A file that is open for writing only: every read of it fails.
    const folder = await mkdtemp(join(tmpdir(), 'typed-caller-'));
    const unreadable = await open(join(folder, 'input'), 'w');
    closers.push(async () => {
      await unreadable.close();
      await rm(folder, { recursive: true });
    });
    const { err, exit } = runProcess(server.port, unreadable.fd);
    expect(await exit).toEqual([1, null]);
    expect(err.lines()).toEqual([labelled('The mocked call stopped on an unexpected error.')]);
    await expect.poll(() => server.closes).toEqual([1000]);
  }, 20_000);
});
