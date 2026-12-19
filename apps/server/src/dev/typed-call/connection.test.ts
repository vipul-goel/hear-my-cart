import { EventEmitter } from 'node:events';

import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createLineCapture, createLogger } from '../../logging/index.js';
import type { PlaybackTracker } from '../../voice/session/index.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import { createPendingCallStore } from '../../voice/twilio/pending-calls.js';
import type {
  AcceptedCall,
  PendingCallStore,
  RelayCallHandler,
  RelayCallMessage,
  RelaySocketPort,
} from '../../voice/twilio/types.js';
import { openTypedConnection, type TypedConnection } from './connection.js';
import { TYPED_CALL_CLOSES, frameOf, type TerminalMessage } from './protocol.js';

/*
 * One typed call's socket, from the moment its handshake was taken, with a socket and a session
 * that are stand-ins: what reaches the session, and how the call ends once whatever ends it.
 */

/** The server's end of a socket: what it was asked to send and how it was closed. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly sent: unknown[] = [];
  readonly closes: { readonly code: number; readonly reason: string }[] = [];

  send(frame: string): void {
    this.sent.push(JSON.parse(frame));
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
    this.readyState = WebSocket.CLOSING;
  }

  /** The socket is gone: the terminal closed it, or answered the server's close. */
  gone(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  receive(message: TerminalMessage): void {
    this.emit('message', Buffer.from(frameOf(message)), false);
  }
}

interface Connected {
  readonly call: AcceptedCall;
  readonly port: RelaySocketPort;
  readonly tracker: PlaybackTracker;
}

interface Options {
  /** What the stand-in session does as it is connected. */
  readonly connecting?: (connected: Connected, socket: FakeSocket) => void;
  /** What it does with a message. */
  readonly onMessage?: (message: RelayCallMessage, connected: Connected) => void;
  readonly onClosed?: () => void;
  /** Changes the store of calls. */
  readonly calls?: (calls: PendingCallStore) => PendingCallStore;
}

function bench(options: Options = {}) {
  const scheduler = createFakeScheduler(1_000);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const random = createSeededRandom(5);
  const store = createPendingCallStore({
    clock: scheduler,
    scheduler,
    random,
    reportError: (error) => {
      throw error;
    },
  });
  const calls = options.calls?.(store) ?? store;
  const registry = new Set<TypedConnection>();
  const connected: Connected[] = [];
  const received: RelayCallMessage[] = [];
  const closed: string[] = [];

  const open = (): FakeSocket => {
    const socket = new FakeSocket();
    openTypedConnection(
      socket as unknown as WebSocket,
      {
        logger,
        scheduler,
        random,
        calls,
        messages: relayMessages,
        connect: (call, port, tracker): RelayCallHandler => {
          const made = { call, port, tracker };
          connected.push(made);
          options.connecting?.(made, socket);
          return {
            onMessage: (message) => {
              received.push(message);
              options.onMessage?.(message, made);
            },
            onClosed: (source) => {
              closed.push(source);
              options.onClosed?.();
            },
          };
        },
      },
      registry,
    );
    return socket;
  };
  const only = (): Connected => {
    const [first] = connected;
    if (first === undefined || connected.length !== 1) throw new Error('expected one call');
    return first;
  };
  const messagesLogged = (): unknown[] => capture.records().map((record) => record['msg']);
  return {
    scheduler,
    capture,
    store,
    registry,
    connected,
    received,
    closed,
    open,
    only,
    messagesLogged,
  };
}

const { outbound } = relayMessages;

describe('[F10] a typed call that connects', () => {
  it('[F10] is admitted and claimed at once, with an identifier drawn then and no caller’s number', () => {
    const { open, connected, store, capture } = bench();
    open();
    open();
    expect(store.counts()).toEqual({ pending: 0, connected: 2, ended: 0 });
    const ids = connected.map(({ call }) => call.callSid);
    for (const id of ids) expect(id).toMatch(/^CA[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(2);
    for (const { call } of connected) expect('callerNumber' in call).toBe(false);
    for (const id of ids) expect(capture.lines.join('')).not.toContain(id);
  });

  it('[F10] hands what is typed to the session in order, and a shown line to the tracker alone', () => {
    const { open, only, received } = bench();
    const socket = open();
    const { port, tracker } = only();
    const heard: string[] = [];
    tracker.onChange((id) => heard.push(id));
    port.send(outbound.text({ token: 'Welcome.', last: true }));
    tracker.utteranceSent({
      id: 'u-a' as never,
      priority: 'answer',
      text: 'Welcome.',
      sentAt: 0,
    });
    socket.receive({ type: 'speech', text: 'hello' });
    socket.receive({ type: 'shown', line: 1 });
    socket.receive({ type: 'keys', keys: ['1', '#'] });
    expect(received).toEqual([
      { type: 'prompt', text: 'hello', final: true, language: 'en-US' },
      { type: 'dtmf', digit: '1' },
      { type: 'dtmf', digit: '#' },
    ]);
    expect(heard).toEqual(['u-a']);
    expect(socket.sent).toEqual([{ type: 'line', line: 1, text: 'Welcome.' }]);
  });
});

describe('[F10] a typed call that is not taken', () => {
  it.each([
    ['full', TYPED_CALL_CLOSES.busy],
    ['connected', TYPED_CALL_CLOSES.failed],
  ] as const)(
    '[F10] when the store answers %s, the socket is closed and no call is made',
    (reason, close) => {
      const { open, connected, registry, scheduler, capture } = bench({
        calls: (calls) => ({ ...calls, admit: () => ({ ok: false, reason }) }),
      });
      const socket = open();
      expect(socket.closes).toEqual([close]);
      expect(socket.listenerCount('message')).toBe(0);
      expect([connected.length, registry.size, scheduler.pendingCount()]).toEqual([0, 0, 0]);
      expect(capture.records()).toMatchObject([{ msg: 'typed call refused', reason }]);
    },
  );
});

describe('[F10] a typed call that fails', () => {
  const secret = 'words nobody may read';

  it('[F10] as it is connected: the socket is closed as failed and the call ends, with nobody to tell', () => {
    const { open, store, registry, closed, scheduler, capture, messagesLogged } = bench({
      connecting: () => {
        throw new RangeError(secret);
      },
    });
    const socket = open();
    expect(socket.closes).toEqual([TYPED_CALL_CLOSES.failed]);
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 1 });
    expect([registry.size, closed.length, scheduler.pendingCount()]).toEqual([0, 0, 1]);
    socket.gone();
    expect(messagesLogged()).toEqual([
      'typed call connected',
      'typed call connect failed',
      'typed call ended',
    ]);
    expect(capture.lines.join('')).toContain('RangeError');
    expect(capture.lines.join('')).not.toContain(secret);
  });

  it('[F10] on a message: the socket is closed as failed and the session is told once', () => {
    const { open, received, closed, store, capture } = bench({
      onMessage: () => {
        throw new Error(secret);
      },
    });
    const socket = open();
    socket.receive({ type: 'keys', keys: ['1', '2'] });
    socket.receive({ type: 'speech', text: 'hello' });
    expect(received).toHaveLength(1);
    expect(socket.closes).toEqual([TYPED_CALL_CLOSES.failed]);
    socket.gone();
    expect(closed).toEqual(['socket']);
    expect(store.counts().connected).toBe(0);
    expect(capture.lines.join('')).not.toContain(secret);
  });

  it('[F10] on a shown line, when what listens to the tracker throws', () => {
    const { open, only, closed } = bench();
    const socket = open();
    const { port, tracker } = only();
    tracker.onChange(() => {
      throw new Error(secret);
    });
    port.send(outbound.text({ token: 'Welcome.', last: true }));
    tracker.utteranceSent({ id: 'u-a' as never, priority: 'answer', text: 'Welcome.', sentAt: 0 });
    socket.receive({ type: 'shown', line: 1 });
    expect(socket.closes).toEqual([TYPED_CALL_CLOSES.failed]);
    expect(closed).toEqual(['socket']);
  });

  it('[F10] in its own teardown: that is logged and the rest of the end is done', () => {
    const { open, closed, registry, store, messagesLogged, capture } = bench({
      onClosed: () => {
        throw new Error(secret);
      },
    });
    open().gone();
    expect(closed).toEqual(['socket']);
    expect([registry.size, store.counts().connected]).toEqual([0, 0]);
    expect(messagesLogged()).toContain('typed call teardown failed');
    expect(capture.lines.join('')).not.toContain(secret);
  });
});

describe('[F10] the end of a typed call', () => {
  it('[F10] the agent’s end: the end is sent, and the call ends on the next turn, outside that send', () => {
    const { open, only, closed, scheduler, registry } = bench();
    const socket = open();
    const { port } = only();
    expect(port.send(outbound.end())).toBe(true);
    expect(socket.sent).toEqual([{ type: 'end' }]);
    expect([socket.closes.length, closed.length, registry.size]).toEqual([0, 0, 1]);
    expect(port.open).toBe(false);
    expect(port.send(outbound.text({ token: 'Late.', last: true }))).toBe(false);

    scheduler.advanceBy(0);
    expect(socket.closes).toEqual([TYPED_CALL_CLOSES.ended]);
    expect(closed).toEqual(['socket']);
    socket.gone();
    expect(closed).toEqual(['socket']);
    expect(registry.size).toBe(0);
    expect(scheduler.pendingCount()).toBe(1);
  });

  it('[F10] an end that came as the call was connected ends it too, once', () => {
    const { open, closed, scheduler } = bench({
      connecting: ({ port }) => port.send(outbound.end()),
    });
    const socket = open();
    expect(closed).toEqual([]);
    scheduler.advanceBy(0);
    expect(closed).toEqual(['socket']);
    expect(socket.closes).toEqual([TYPED_CALL_CLOSES.ended]);
  });

  it('[F10] a socket lost as the call was connected: the session is told once it is there', () => {
    const { open, closed, registry, scheduler } = bench({
      connecting: (_, socket) => {
        socket.gone();
      },
    });
    const socket = open();
    expect(closed).toEqual(['socket']);
    socket.receive({ type: 'keys', keys: ['1'] });
    expect([registry.size, scheduler.pendingCount()]).toEqual([0, 1]);
  });

  it('[F10] a key that brings the agent’s end drops the keys typed after it', () => {
    const { open, received, scheduler, closed } = bench({
      onMessage: (_, { port }) => port.send(outbound.end()),
    });
    const socket = open();
    socket.receive({ type: 'keys', keys: ['4', '1', '1'] });
    socket.receive({ type: 'keys', keys: ['1'] });
    expect(received).toEqual([{ type: 'dtmf', digit: '4' }]);
    scheduler.advanceBy(0);
    expect(closed).toEqual(['socket']);
  });

  it('[F10] every order of two ends gives one teardown, one line and no timer of the call', () => {
    const ends: Record<
      string,
      (socket: FakeSocket, made: Connected, shutdown: () => void) => void
    > = {
      gone: (socket) => {
        socket.gone();
      },
      unreadable: (socket) => socket.emit('message', Buffer.from('{}'), false),
      agent: (_, { port }) => port.send(outbound.end()),
      closedPort: (_, { port }) => {
        port.close();
      },
      shutdown: (_socket, _made, shutdown) => {
        shutdown();
      },
    };
    const { unreadable, ended, goingAway } = TYPED_CALL_CLOSES;
    /** How the server closes a socket that is still there. The first end decides, and stays so. */
    const closeOf: Record<string, (typeof TYPED_CALL_CLOSES)[keyof typeof TYPED_CALL_CLOSES]> = {
      unreadable,
      agent: ended,
      closedPort: ended,
      shutdown: goingAway,
    };
    /** The ends whose close waits for the next turn, so a socket may be gone before it. */
    const onNextTurn = ['agent', 'closedPort'];
    for (const [first, one] of Object.entries(ends)) {
      for (const [second, two] of Object.entries(ends)) {
        const { open, only, closed, registry, scheduler, store, messagesLogged } = bench();
        const socket = open();
        const [connection] = registry;
        const shutdown = (): void => connection?.shutdown();
        const stopped = vi.fn();
        store.onEnded(stopped);
        one(socket, only(), shutdown);
        two(socket, only(), shutdown);
        const name = `${first}, then ${second}`;
        // Once the call is over, the timer of the agent's end is gone too, not only harmless.
        if (closed.length > 0) expect(scheduler.pendingCount(), name).toBe(1);
        scheduler.advanceBy(0);
        if (socket.readyState !== WebSocket.CLOSED) socket.gone();
        expect(closed, name).toEqual(['socket']);
        expect(stopped, name).toHaveBeenCalledTimes(1);
        const goneBefore = first === 'gone' || (onNextTurn.includes(first) && second === 'gone');
        expect(socket.closes, name).toEqual(goneBefore ? [] : [closeOf[first]]);
        expect(registry.size, name).toBe(0);
        // The store's memory that the call is over, and nothing of the call.
        expect(scheduler.pendingCount(), name).toBe(1);
        expect(
          messagesLogged().filter((message) => message === 'typed call ended'),
          name,
        ).toHaveLength(1);
      }
    }
  });

  it('[F10] the server stopping right after the agent’s end closes the socket as ended, at once and once', () => {
    const { open, only, registry, closed, scheduler, capture } = bench();
    const socket = open();
    only().port.send(outbound.end());
    expect(socket.closes).toEqual([]);
    for (const connection of [...registry]) connection.shutdown();
    expect(socket.closes).toEqual([{ code: 1000, reason: 'call ended' }]);
    expect(closed).toEqual(['socket']);
    scheduler.advanceBy(0);
    expect(socket.closes).toHaveLength(1);
    expect(capture.records().at(-1)).toMatchObject({ msg: 'typed call ended', reason: 'ended' });
  });

  it('[F10] a call listens to the store while it lives, and no longer', () => {
    let listening = 0;
    const { open } = bench({
      calls: (calls) => ({
        ...calls,
        onEnded: (listener) => {
          const stop = calls.onEnded(listener);
          listening += 1;
          return () => {
            listening -= 1;
            stop();
          };
        },
      }),
    });
    const sockets = [open(), open()];
    expect(listening).toBe(2);
    sockets[0]?.gone();
    expect(listening).toBe(1);
    sockets[1]?.emit('message', Buffer.from('{}'), false);
    expect(listening).toBe(0);
  });

  it('[F10] the server stopping closes each call’s socket as going away', () => {
    const { open, registry, closed } = bench();
    const sockets = [open(), open()];
    for (const connection of [...registry]) connection.shutdown();
    expect(sockets.map(({ closes }) => closes)).toEqual([
      [TYPED_CALL_CLOSES.goingAway],
      [TYPED_CALL_CLOSES.goingAway],
    ]);
    expect(closed).toEqual(['socket', 'socket']);
    expect(registry.size).toBe(0);
  });

  it('[F10] the end of one call is not the end of another', () => {
    const { open, connected, closed, registry } = bench();
    const one = open();
    const two = open();
    one.gone();
    expect(closed).toHaveLength(1);
    expect(registry.size).toBe(1);
    expect(connected[1]?.port.open).toBe(true);
    expect(connected[1]?.port.send(outbound.text({ token: 'Still here.', last: true }))).toBe(true);
    expect(two.sent).toEqual([{ type: 'line', line: 1, text: 'Still here.' }]);
  });
});

describe('[T15] what cannot be read', () => {
  it.each([
    ['a binary frame', Buffer.from(frameOf({ type: 'keys', keys: ['1'] })), true],
    ['text that is not JSON', Buffer.from('1'), false],
    ['a message of the server', Buffer.from('{"type":"end"}'), false],
    ['a message with a field too many', Buffer.from('{"type":"shown","line":1,"a":1}'), false],
  ])(
    '[T15] %s closes the socket as unreadable, and nothing of it reaches the session',
    (...given) => {
      const [, data, isBinary] = given;
      const { open, received, closed, capture } = bench();
      const socket = open();
      socket.emit('message', data, isBinary);
      expect(socket.closes).toEqual([TYPED_CALL_CLOSES.unreadable]);
      expect(closed).toEqual(['socket']);
      socket.receive({ type: 'keys', keys: ['1'] });
      expect(received).toEqual([]);
      expect(capture.records().map(({ msg }) => msg)).toEqual([
        'typed call connected',
        'typed call frame unreadable',
        'typed call ended',
      ]);
    },
  );

  it('[T15] a frame that comes in pieces is read as one', () => {
    const { open, received } = bench();
    const frame = Buffer.from(frameOf({ type: 'speech', text: 'two rupees' }));
    const socket = open();
    socket.emit('message', [frame.subarray(0, 9), frame.subarray(9)], false);
    socket.emit('message', new Uint8Array(frame).buffer, false);
    expect(received.map((message) => message.type === 'prompt' && message.text)).toEqual([
      'two rupees',
      'two rupees',
    ]);
  });
});
