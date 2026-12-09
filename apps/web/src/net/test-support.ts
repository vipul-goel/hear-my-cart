import { T0 } from '../state/test-support.js';
import type { RegisterClientDependencies, RegisterSocket } from './dependencies.js';
import type { LaneResponse } from './lane-request.js';

/*
 * A fake browser for the register client's tests: a clock that runs timers only when told, sockets
 * the test drives from the server's side, and lane requests the test answers.
 */

/** The page origin the fake browser runs on. */
export const PAGE_ORIGIN = 'https://register.example.com';

interface Timer {
  readonly at: number;
  readonly callback: () => void;
}

/** A clock whose timers run only when `advance` passes their time. */
export class FakeClock {
  now = T0;
  private nextHandle = 1;
  private readonly timers = new Map<number, Timer>();

  readonly setTimeout = (callback: () => void, delayMs: number): number => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.timers.set(handle, { at: this.now + delayMs, callback });
    return handle;
  };

  readonly clearTimeout = (handle: number): void => {
    this.timers.delete(handle);
  };

  /** How many timers are waiting. */
  get pending(): number {
    return this.timers.size;
  }

  /** The delays from now of the waiting timers, soonest first. */
  pendingDelays(): number[] {
    return [...this.timers.values()].map((timer) => timer.at - this.now).sort((a, b) => a - b);
  }

  /** Moves the clock forward, running every timer that falls due, in time order. */
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let due: [number, Timer] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= end && (due === undefined || entry[1].at < due[1].at)) due = entry;
      }
      if (due === undefined) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = end;
  }
}

type MessageListener = (event: { readonly data: unknown }) => void;
type CloseListener = (event: { readonly code: number }) => void;

/** A socket the test drives from the server's side. */
export class FakeSocket implements RegisterSocket {
  readyState = 0;
  /** Each message the client sent, as text. */
  readonly sent: string[] = [];
  /** Whether the client closed this socket, and with which code. */
  closedByClient = false;
  clientCloseCode: number | undefined;
  private readonly messageListeners: MessageListener[] = [];
  private readonly closeListeners: CloseListener[] = [];

  constructor(readonly url: string) {}

  addEventListener(type: 'message', listener: MessageListener): void;
  addEventListener(type: 'close', listener: CloseListener): void;
  addEventListener(type: 'message' | 'close', listener: MessageListener | CloseListener): void {
    if (type === 'message') this.messageListeners.push(listener as MessageListener);
    else this.closeListeners.push(listener as CloseListener);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('send() on a socket that is not open');
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedByClient = true;
    this.clientCloseCode = code;
    if (this.readyState < 2) this.readyState = 2;
  }

  /** The server accepted the upgrade. */
  accept(): void {
    this.readyState = 1;
  }

  /** The server sent `message` as JSON text. */
  deliver(message: object): void {
    this.deliverRaw(JSON.stringify(message));
  }

  /** The server sent a frame whose data is `data`, as it is: text, or binary data. */
  deliverRaw(data: unknown): void {
    for (const listener of [...this.messageListeners]) listener({ data });
  }

  /** The connection closed with `code`, as the browser reports it. */
  finishClose(code: number): void {
    this.readyState = 3;
    for (const listener of [...this.closeListeners]) listener({ code });
  }

  /** The commands the client sent, parsed. */
  commands(): Record<string, unknown>[] {
    return this.sent.map((text) => JSON.parse(text) as Record<string, unknown>);
  }

  /** The commands of one type the client sent. */
  commandsOf(type: string): Record<string, unknown>[] {
    return this.commands().filter((command) => command.type === type);
  }
}

/** A lane request the client made, which the test answers. */
export interface LaneCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly answer: (response: LaneResponse) => void;
  /** The request failed without a response, as `fetch` does on a network error. */
  readonly reject: (error: Error) => void;
}

export function laneResponse(status: number, body: unknown): LaneResponse {
  return { status, json: () => Promise.resolve(body) };
}

/** A response whose body is not JSON. */
export function unreadableResponse(status: number): LaneResponse {
  return { status, json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')) };
}

export interface FakeBrowser {
  readonly deps: RegisterClientDependencies;
  readonly clock: FakeClock;
  /** Every socket the client opened, oldest first. */
  readonly sockets: readonly FakeSocket[];
  /** Every lane request the client made, oldest first. */
  readonly laneCalls: readonly LaneCall[];
  /** How many times the client drew random bytes. */
  readonly randomDraws: () => number;
  /** The socket the client opened at `index`; throws if there is none. */
  socket(index: number): FakeSocket;
  /** The lane request at `index`; throws if there is none. */
  laneCall(index: number): LaneCall;
}

export interface FakeBrowserOptions {
  readonly origin?: string;
  /** Bytes for each random draw; by default each draw differs from the last. */
  readonly randomBytes?: (length: number) => Uint8Array;
}

export function fakeBrowser(options: FakeBrowserOptions = {}): FakeBrowser {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const laneCalls: LaneCall[] = [];
  let draws = 0;
  const randomBytes =
    options.randomBytes ??
    ((length: number) =>
      Uint8Array.from({ length }, (_, index) => (draws * 37 + index * 11) % 256));
  const deps: RegisterClientDependencies = {
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    fetch: (url, init) =>
      new Promise<LaneResponse>((resolve, reject) => {
        laneCalls.push({ url, init, answer: resolve, reject });
      }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: () => clock.now,
    randomBytes: (length) => {
      draws += 1;
      return randomBytes(length);
    },
    pageOrigin: () => options.origin ?? PAGE_ORIGIN,
  };
  return {
    deps,
    clock,
    sockets,
    laneCalls,
    randomDraws: () => draws,
    socket(index) {
      const socket = sockets[index];
      if (socket === undefined) throw new Error(`no socket ${String(index)} was opened`);
      return socket;
    },
    laneCall(index) {
      const call = laneCalls[index];
      if (call === undefined) throw new Error(`no lane request ${String(index)} was made`);
      return call;
    },
  };
}

/** Lets every pending promise settle. */
export function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
